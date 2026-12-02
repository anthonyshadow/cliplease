import "server-only";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db, type Tx } from "@/db/client";
import { licenseTermDates } from "@/db/license-term";
import {
  license,
  licenseRequest,
  renewalPlan,
  renewalPriceProposal,
  video,
} from "@/db/schema";
import {
  type Currency,
  isOneOf,
  RENEWABLE_TERM_KEYS,
  type RenewalPriceDirection,
} from "@/lib/domain/values";
import { formatMoney, formatPostDate } from "@/lib/format";
import { PLATFORM_FEE_MIN_CENTS } from "@/lib/pricing/presets";
import { PRICE_DECLINE_NOTICE_VERSION } from "@/lib/renewals/constants";
import {
  decideRenewalPriceChange,
  isUnclaimedRenewalRow,
  OPEN_PROPOSAL_STATUSES,
  planRenewalPrice,
  proposalNewPrice,
  type RenewalPrice,
  type RenewalPriceInvalid,
  validateRenewalPrice,
} from "@/lib/renewals/price";
import { normalizeEmail } from "@/lib/validation/email";
import { isUuid } from "@/lib/validation/uuid";
import { writeAudit } from "../audit";
import {
  type Actor,
  type BuyerUserActor,
  requireCreatorActor,
} from "../auth/actor";
import { queueEmail } from "../email/send";
import {
  renewalPriceDecreasedSubject,
  renewalPriceProposedSubject,
  renewalPriceResponseSubject,
} from "../email/subjects";
import { env } from "../env";
import { lockVideoForLicensing } from "../licensing/availability";
import { afterResponse, runEffects } from "../licensing/effects";
import { applyTransition } from "../licensing/state-machine";
import type { RequestContext } from "../request-context";
import { detachSavedCard } from "./auto-renew";
import { RENEWAL_ROW_BUSY } from "./claim";
import { recordRenewalConsent } from "./consent";
import { openRenewalRow } from "./lock";
import { turnAutoRenewOff } from "./plan";

// Renewal price changes (02 §5.13; 03 §5.7; 07 D119, D137 as changed by owner answers Q-239 and Q-240): a new price is
// told to the buyer at once and, doing nothing, they renew at it on a renewal at least 45 days away; a closer renewal is
// moved out by extending the term for free. The buyer may decline (auto-renewal off). Every write to
// renewal_price_proposal is in this file; markRenewalPaid, the deadline and the plan's endings call its helpers.

/** Why a new renewal price wasn't saved. */
export type ProposeRefusal =
  | { reason: "not_found" }
  | {
      reason: "invalid_price";
      invalid: RenewalPriceInvalid;
      currency: Currency;
    }
  | { reason: "same_price" | "plan_reserved" | "plan_ended" }
  /** The upcoming renewal is being charged (owner answer Q-236): try again after it renews. */
  | { reason: "renewal_in_progress"; renewalDate: Date }
  /** The renewal is under 45 days away: the creator must confirm the free extension to `extendTo` (Q-240). */
  | {
      reason: "confirm_extension";
      extendTo: Date;
      renewalDate: Date;
      price: RenewalPrice;
    };

export type ProposeResult =
  | {
      ok: true;
      proposalId: string;
      status: "applied" | "pending" | "scheduled";
      direction: RenewalPriceDirection;
      autoRenew: boolean;
      /** The term's new end when it was extended for free; else null. */
      extendedTo: Date | null;
      /** The new price, as saved. */
      price: RenewalPrice;
      /** The renewal it reaches first: the term's end, moved by a free extension. */
      renewalDate: Date;
      /** The plan's price before the save: what the locked renewal keeps when the change is `scheduled`. */
      previousPrice: RenewalPrice;
    }
  | ({ ok: false } & ProposeRefusal);

/** The plan's five renewal_* columns for `price` (its fee snapshot: env's bps, the currency's floor at this moment). */
const planPrice = (
  price: RenewalPrice,
  feeBps: number,
  feeMinCents: number,
) => ({
  renewalLicensePriceCents: price.licensePriceCents,
  renewalPlatformFeeCents: price.platformFeeCents,
  renewalAmountTotalCents: price.totalCents,
  renewalPlatformFeeBps: feeBps,
  renewalPlatformFeeMinCents: feeMinCents,
});

/**
 * The creator's new renewal price for license `licenseId`'s chain (any term of it), as creator `a` (02 §6.1; 07 D119
 * rules 1, 3, 4; Q-239, Q-240). Refused with nothing written: another creator's license or one with no chain
 * (`not_found`), an invalid price, the same price, a reserved or ended chain, an increase while the upcoming renewal is
 * being charged, and an increase that needs the free extension the creator hasn't confirmed (`confirmExtension`). Else
 * one transaction, the video then the plan locked (07 D110), on Postgres's now(): every open proposal superseded, the
 * proposal inserted, the plan's price changed unless the change is `scheduled` (an increase applies to the next renewal
 * at once: the buyer is told now and renews at it unless they decline); a short notice extends the current term to now +
 * 45 days, supersedes its open renewal row and reopens it at the new price; the buyer's email and the audits. The fee
 * comes from env, never from the browser.
 */
export async function proposeRenewalPrice(
  a: Actor,
  i: {
    licenseId: string;
    licensePriceCents: number;
    confirmExtension?: boolean;
  },
): Promise<ProposeResult> {
  const creator = requireCreatorActor(a);
  if (!isUuid(i.licenseId)) return { ok: false, reason: "not_found" };
  const [target] = await db
    .select({
      planId: renewalPlan.id,
      videoId: renewalPlan.videoId,
      currency: renewalPlan.currency,
    })
    .from(license)
    .innerJoin(renewalPlan, eq(renewalPlan.id, license.renewalPlanId))
    .where(
      and(
        eq(license.id, i.licenseId),
        eq(license.creatorId, creator.creatorId),
      ),
    );
  if (!target) return { ok: false, reason: "not_found" };
  const feeBps = env.PLATFORM_FEE_BPS;
  const valid = validateRenewalPrice(
    i.licensePriceCents,
    target.currency,
    feeBps,
  );
  if (!valid.ok) {
    return {
      ok: false,
      reason: "invalid_price",
      invalid: valid.reason,
      currency: target.currency,
    };
  }
  const done = await db.transaction(async (tx) => {
    await lockVideoForLicensing(tx, target.videoId);
    const [plan] = await tx
      .select()
      .from(renewalPlan)
      .where(eq(renewalPlan.id, target.planId))
      .for("update");
    if (!plan) throw new Error("proposeRenewalPrice: the plan is gone");
    const [term] = await tx
      .select({
        id: license.id,
        startsAt: license.startsAt,
        endsAt: license.endsAt,
        termKey: licenseRequest.termKey,
        title: video.title,
        now: sql<Date>`now()`.mapWith(license.startsAt),
      })
      .from(license)
      .innerJoin(
        licenseRequest,
        eq(licenseRequest.id, license.licenseRequestId),
      )
      .innerJoin(video, eq(video.id, license.videoId))
      .where(eq(license.id, plan.currentLicenseId));
    if (!term?.endsAt || !isOneOf(RENEWABLE_TERM_KEYS, term.termKey)) {
      throw new Error("proposeRenewalPrice: a chain's term always renews");
    }
    const decision = decideRenewalPriceChange({
      planStatus: plan.status,
      autoRenew: plan.autoRenew,
      agreedLicensePriceCents: plan.renewalLicensePriceCents,
      nextLicensePriceCents: valid.price.licensePriceCents,
      currentTerm: {
        startsAt: term.startsAt,
        endsAt: term.endsAt,
        termKey: term.termKey,
      },
      now: term.now,
    });
    if (!decision.ok) return { ok: false as const, reason: decision.reason };
    const [openRow] = decision.extendTo
      ? await tx
          .select({
            id: licenseRequest.id,
            stripeAttempt: licenseRequest.stripeAttempt,
            paymentAction: licenseRequest.paymentAction,
            stripeCheckoutSessionId: licenseRequest.stripeCheckoutSessionId,
          })
          .from(licenseRequest)
          .where(
            and(
              eq(licenseRequest.renewsLicenseId, term.id),
              eq(licenseRequest.status, "renewal_pending"),
            ),
          )
          .for("update")
      : [];
    if (decision.extendTo) {
      if (!isUnclaimedRenewalRow(openRow ?? null)) {
        return {
          ok: false as const,
          reason: "renewal_in_progress" as const,
          renewalDate: term.endsAt,
        };
      }
      if (!i.confirmExtension) {
        return {
          ok: false as const,
          reason: "confirm_extension" as const,
          extendTo: decision.extendTo,
          renewalDate: term.endsAt,
          price: valid.price,
        };
      }
    }
    await supersedeOpenProposals(tx, plan.id);
    const feeMinCents = PLATFORM_FEE_MIN_CENTS[plan.currency];
    const [proposal] = await tx
      .insert(renewalPriceProposal)
      .values({
        renewalPlanId: plan.id,
        creatorId: plan.creatorId,
        licenseId: term.id,
        currency: plan.currency,
        direction: decision.direction,
        oldLicensePriceCents: plan.renewalLicensePriceCents,
        newLicensePriceCents: valid.price.licensePriceCents,
        newPlatformFeeCents: valid.price.platformFeeCents,
        newAmountTotalCents: valid.price.totalCents,
        platformFeeBps: feeBps,
        platformFeeMinCents: feeMinCents,
        status: decision.status,
        insideLock: decision.insideLock,
        proposedAt: term.now,
        windowStartsAt: decision.windowStartsAt,
        respondBy: decision.respondBy,
        appliedAt: decision.status === "applied" ? term.now : null,
      })
      .returning({ id: renewalPriceProposal.id });
    if (!proposal) throw new Error("proposeRenewalPrice: nothing inserted");
    if (decision.status !== "scheduled") {
      await tx
        .update(renewalPlan)
        .set(planPrice(valid.price, feeBps, feeMinCents))
        .where(eq(renewalPlan.id, plan.id));
    }
    if (decision.extendTo) {
      await extendCurrentTerm(tx, {
        planId: plan.id,
        termId: term.id,
        from: term.endsAt,
        to: decision.extendTo,
        openRowId: openRow?.id ?? null,
        proposalId: proposal.id,
        a,
      });
    }
    const total = formatMoney(valid.price.totalCents, plan.currency);
    const emailLogId = await queueEmail(tx, {
      template: decision.email,
      entityType: "renewal_price_proposal",
      entityId: proposal.id,
      idempotencyKey: `${decision.email}/${proposal.id}`,
      to: plan.buyerEmail,
      subject:
        decision.email === "renewal-price-decreased"
          ? renewalPriceDecreasedSubject(total)
          : plan.autoRenew
            ? renewalPriceProposedSubject({
                variant: "notice",
                title: term.title,
                renewalDay: formatPostDate(decision.respondBy ?? term.endsAt),
              })
            : renewalPriceProposedSubject({
                variant: "informational",
                title: term.title,
                total,
              }),
    });
    const data = {
      proposalId: proposal.id,
      status: decision.status,
      direction: decision.direction,
      insideLock: decision.insideLock,
      oldLicensePriceCents: plan.renewalLicensePriceCents,
      newLicensePriceCents: valid.price.licensePriceCents,
      extendedTo: decision.extendTo?.toISOString() ?? null,
    };
    await writeAudit(tx, a, {
      action: "renewal_price.proposed",
      entityType: "renewal_plan",
      entityId: plan.id,
      data,
    });
    if (decision.status === "applied") {
      await writeAudit(tx, a, {
        action: "renewal_price.applied",
        entityType: "renewal_plan",
        entityId: plan.id,
        data: { proposalId: proposal.id },
      });
    }
    return {
      ok: true as const,
      proposalId: proposal.id,
      status: decision.status,
      direction: decision.direction,
      autoRenew: plan.autoRenew,
      extendedTo: decision.extendTo,
      price: valid.price,
      renewalDate: decision.extendTo ?? term.endsAt,
      previousPrice: planRenewalPrice(plan),
      emailLogId,
    };
  });
  if (!done.ok) return done;
  const { emailLogId, ...result } = done;
  if (emailLogId) runEffects([{ kind: "email", emailLogId }]);
  return result;
}

/**
 * The free extension (owner answer Q-240), in the proposal's transaction after the plan took the new price: the current
 * term ends at `to` (its column and its snapshot's endsAt, so /l, the PDF and /verify agree); its open renewal row, never
 * claimed (the caller checked), is superseded (T19) and reopened at once at the new price (the lock is open: `to` − 45
 * days is now), without renewal-locked (the price email says it); audit `license.extended` with the old end.
 */
async function extendCurrentTerm(
  tx: Tx,
  i: {
    planId: string;
    termId: string;
    from: Date;
    to: Date;
    openRowId: string | null;
    proposalId: string;
    a: Actor;
  },
): Promise<void> {
  await tx
    .update(license)
    .set(licenseTermDates({ endsAt: i.to }))
    .where(eq(license.id, i.termId));
  if (i.openRowId) {
    await applyTransition(
      tx,
      i.openRowId,
      "renewal_canceled",
      { renewalClosedAt: new Date(), statusReason: "superseded" },
      i.a,
    );
  }
  await openRenewalRow(tx, i.planId);
  await writeAudit(tx, i.a, {
    action: "license.extended",
    entityType: "license",
    entityId: i.termId,
    data: {
      from: i.from.toISOString(),
      to: i.to.toISOString(),
      reason: "price_notice",
      proposalId: i.proposalId,
      renewalPlanId: i.planId,
    },
  });
}

/**
 * Supersedes plan `planId`'s open proposals (OPEN_PROPOSAL_STATUSES; one at most) in the caller's transaction: a newer
 * price, a renewal that failed, a plan that ended or is reserved. No email.
 */
export async function supersedeOpenProposals(
  tx: Tx,
  planId: string,
): Promise<void> {
  await tx
    .update(renewalPriceProposal)
    .set({ status: "superseded" })
    .where(
      and(
        eq(renewalPriceProposal.renewalPlanId, planId),
        inArray(renewalPriceProposal.status, [...OPEN_PROPOSAL_STATUSES]),
      ),
    );
}

/**
 * Applies the plan's open proposals (Q-239; 07 D138), in the caller's transaction: when a renewal is paid (T16: a pending
 * increase was charged, its notice ran; a scheduled decrease applies from the term after the one just paid) and when the
 * buyer turns auto-renewal off (a new price then prices Renew now at once, D119 rule 1). A pending increase is already
 * the plan's price; a decrease sets it. Audits `renewal_price.applied`.
 */
export async function applyOpenProposals(
  tx: Tx,
  planId: string,
  a: Actor,
): Promise<void> {
  const rows = await tx
    .update(renewalPriceProposal)
    .set({ status: "applied", appliedAt: sql`now()` })
    .where(
      and(
        eq(renewalPriceProposal.renewalPlanId, planId),
        inArray(renewalPriceProposal.status, ["pending", "scheduled"]),
      ),
    )
    .returning();
  for (const p of rows) {
    if (p.direction === "decrease") {
      await tx
        .update(renewalPlan)
        .set(
          planPrice(
            proposalNewPrice(p),
            p.platformFeeBps,
            p.platformFeeMinCents,
          ),
        )
        .where(eq(renewalPlan.id, planId));
    }
    await writeAudit(tx, a, {
      action: "renewal_price.applied",
      entityType: "renewal_plan",
      entityId: planId,
      data: { proposalId: p.id },
    });
  }
}

export type DeclineResult =
  | { ok: true }
  | {
      ok: false;
      reason: "not_found" | "not_actionable" | "acknowledgement_required";
    };

/**
 * The buyer declines an increase (07 D137; OQ-53), as signed-in buyer `a` whose email is the plan's (else `not_found`,
 * as an unknown id): only with the decline notice acknowledged (`acknowledgedAutoRenewOff: true`, else
 * `acknowledgement_required` and nothing written). Actionable while the plan is active, auto-renewal on, its term not
 * ended, the increase `pending`, and the upcoming renewal row neither under a live claim nor with a Checkout open. One
 * transaction (plan → proposal → row): the proposal `declined`; a `price_declined` consent (`price-decline-v2`, the
 * declined amounts, the renewal date); auto-renewal off (`price_increase_declined`); the open row `renewal_canceled` /
 * `price_increase_not_accepted`; one `renewal-price-response`. The plan keeps its price; no reservation follows (owner
 * answer Q-242), so the saved card is detached after the response.
 */
export async function declineRenewalPrice(
  a: BuyerUserActor,
  i: { proposalId: string; acknowledgedAutoRenewOff: unknown },
  ctx: RequestContext,
): Promise<DeclineResult> {
  if (i.acknowledgedAutoRenewOff !== true) {
    return { ok: false, reason: "acknowledgement_required" };
  }
  if (!isUuid(i.proposalId)) return { ok: false, reason: "not_found" };
  const [target] = await db
    .select({ planId: renewalPriceProposal.renewalPlanId })
    .from(renewalPriceProposal)
    .innerJoin(
      renewalPlan,
      eq(renewalPlan.id, renewalPriceProposal.renewalPlanId),
    )
    .where(
      and(
        eq(renewalPriceProposal.id, i.proposalId),
        eq(renewalPlan.buyerEmail, normalizeEmail(a.email)),
      ),
    );
  if (!target) return { ok: false, reason: "not_found" };
  const done = await db.transaction(async (tx) => {
    const [plan] = await tx
      .select()
      .from(renewalPlan)
      .where(eq(renewalPlan.id, target.planId))
      .for("update");
    const [proposal] = await tx
      .select()
      .from(renewalPriceProposal)
      .where(eq(renewalPriceProposal.id, i.proposalId))
      .for("update");
    if (!plan || !proposal) return null;
    const [term] = await tx
      .select({
        endsAt: license.endsAt,
        ended: sql<boolean>`${license.endsAt} <= now()`,
      })
      .from(license)
      .where(eq(license.id, plan.currentLicenseId));
    const actionable =
      plan.status === "active" &&
      plan.autoRenew &&
      term?.endsAt &&
      !term.ended &&
      proposal.status === "pending" &&
      proposal.direction === "increase";
    if (!actionable || !term?.endsAt) return null;
    // The current term's open row (license_request_open_renewal_uidx).
    const [openRow] = await tx
      .select({ id: licenseRequest.id, busy: RENEWAL_ROW_BUSY })
      .from(licenseRequest)
      .where(
        and(
          eq(licenseRequest.renewsLicenseId, plan.currentLicenseId),
          eq(licenseRequest.status, "renewal_pending"),
        ),
      )
      .for("update");
    if (openRow?.busy) return null;
    await tx
      .update(renewalPriceProposal)
      .set({ status: "declined", respondedAt: sql`now()` })
      .where(eq(renewalPriceProposal.id, proposal.id));
    await recordRenewalConsent(tx, {
      kind: "price_declined",
      textVersion: PRICE_DECLINE_NOTICE_VERSION,
      renewalPlanId: plan.id,
      licenseRequestId: openRow?.id ?? null,
      renewalPriceProposalId: proposal.id,
      currency: proposal.currency,
      shownLicensePriceCents: proposal.newLicensePriceCents,
      shownPlatformFeeCents: proposal.newPlatformFeeCents,
      shownAmountTotalCents: proposal.newAmountTotalCents,
      shownRenewalDate: term.endsAt,
      userId: a.userId,
      ip: ctx.ip,
      userAgent: ctx.userAgent,
      stripeCheckoutSessionId: null,
      cardLast4: plan.cardLast4,
    });
    await turnAutoRenewOff(tx, plan.id, "price_increase_declined", a);
    if (openRow) {
      await applyTransition(
        tx,
        openRow.id,
        "renewal_canceled",
        {
          renewalClosedAt: new Date(),
          statusReason: "price_increase_not_accepted",
        },
        a,
      );
    }
    const emailLogId = await queueEmail(tx, {
      template: "renewal-price-response",
      entityType: "renewal_price_proposal",
      entityId: proposal.id,
      idempotencyKey: `renewal-price-response/${proposal.id}`,
      to: plan.buyerEmail,
      subject: renewalPriceResponseSubject(),
    });
    await writeAudit(tx, a, {
      action: "renewal_price.declined",
      entityType: "renewal_plan",
      entityId: plan.id,
      data: { proposalId: proposal.id, variant: "declined" },
    });
    return { emailLogId };
  });
  if (!done) return { ok: false, reason: "not_actionable" };
  if (done.emailLogId)
    runEffects([{ kind: "email", emailLogId: done.emailLogId }]);
  // As a turn-off (Q-242): no renewal needs the saved card any more.
  afterResponse(() => detachSavedCard({ planId: target.planId }));
  return { ok: true };
}
