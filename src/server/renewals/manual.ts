import "server-only";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import {
  license,
  licenseRequest,
  renewalPlan,
  renewalReservation,
  video,
} from "@/db/schema";
import { isOneOf, RENEWABLE_TERM_KEYS } from "@/lib/domain/values";
import { heldByChain } from "@/lib/licensing/availability";
import { RENEWAL_TERMS_VERSION } from "@/lib/renewals/constants";
import {
  type BuyerRenewal,
  buyerRenewalOf,
  estimateRenewalDate,
  renewalCheckoutWindow,
} from "@/lib/renewals/reservation";
import { renewalSchedule } from "@/lib/renewals/schedule";
import { writeAudit } from "../audit";
import type { BuyerUserActor } from "../auth/actor";
import {
  getLicenseAvailability,
  lockVideoForLicensing,
} from "../licensing/availability";
import { applyTransition } from "../licensing/state-machine";
import type { RequestContext } from "../request-context";
import { generateBuyerToken } from "../tokens/buyer-token";
import { recordRenewalConsent } from "./consent";
import { retireStoredSession } from "./paid";
import { closeEndedTerms } from "./reservation";
import {
  amountsOf,
  manualRenewalValues,
  planAmounts,
  type RenewalAmounts,
} from "./rows";

// The buyer's own renewal row (03 T20; 07 D121, D122, D133; docs/08 §5, §7): Renew now while auto-renewal is off (from
// the lock date, the term's start for 30 days, until 30 minutes before the end, at the plan's price) and Renew for during
// the 30-day reservation (its locked price; the new term starts at payment). No creator approval. Lock order: the video,
// the plan, the reservation, the row (07 D110, D131).

/** Why a renewal Checkout doesn't start; `not_renewable`: a reason that ends the chain, or an ended chain. */
export type RenewalCheckoutRefusal =
  | "renewal_closed"
  | "already_paid"
  | "retry"
  | "not_renewable"
  /** The page showed another total than the renewal costs now (owner answer Q-250). */
  | "price_changed";

export type ManualRowResult =
  | { ok: true; rowId: string }
  | { ok: false; reason: RenewalCheckoutRefusal };

const refuse = (reason: RenewalCheckoutRefusal): ManualRowResult => ({
  ok: false,
  reason,
});

/** The chain as a buyer's renewal reads it: the plan, its current term and request, the video, an active reservation. */
async function chainFacts(planId: string) {
  const [row] = await db
    .select({
      plan: renewalPlan,
      termId: license.id,
      startsAt: license.startsAt,
      endsAt: license.endsAt,
      revokedAt: license.revokedAt,
      termRequestId: license.licenseRequestId,
      termKey: licenseRequest.termKey,
      videoStatus: video.status,
      ended: sql<boolean>`${license.endsAt} <= now()`,
      now: sql<Date>`now()`.mapWith(license.startsAt),
    })
    .from(renewalPlan)
    .innerJoin(license, eq(license.id, renewalPlan.currentLicenseId))
    .innerJoin(licenseRequest, eq(licenseRequest.id, license.licenseRequestId))
    .innerJoin(video, eq(video.id, renewalPlan.videoId))
    .where(eq(renewalPlan.id, planId));
  if (!row?.endsAt || !isOneOf(RENEWABLE_TERM_KEYS, row.termKey)) return null;
  const [reservation] =
    row.plan.status === "reserved"
      ? await db
          .select()
          .from(renewalReservation)
          .where(
            and(
              eq(renewalReservation.renewalPlanId, planId),
              eq(renewalReservation.status, "active"),
            ),
          )
      : [];
  return {
    ...row,
    endsAt: row.endsAt,
    termKey: row.termKey,
    reservation: reservation ?? null,
  };
}

type ChainFacts = NonNullable<Awaited<ReturnType<typeof chainFacts>>>;

/** What the buyer's renewal pays and when (buyerRenewalOf): its window, the new term's start, the reservation, the price. */
type Target = BuyerRenewal & {
  reservationId: string | null;
  price: RenewalAmounts;
};

/**
 * The renewal a chain offers its buyer now (buyerRenewalOf), or `not_renewable`: during an active reservation, at its
 * locked price; with auto-renewal off on a running term of a licensable video, at the plan's price.
 */
function targetOf(f: ChainFacts): Target | "not_renewable" {
  const { plan } = f;
  if (plan.status === "reserved") {
    const r = f.reservation;
    if (!r) return "not_renewable";
    const renewal = buyerRenewalOf(
      { kind: "reservation", startsAt: r.startsAt, endsAt: r.endsAt },
      f.now,
    );
    return renewal
      ? { ...renewal, reservationId: r.id, price: amountsOf(r) }
      : "not_renewable";
  }
  if (
    plan.status !== "active" ||
    plan.autoRenew ||
    f.revokedAt !== null ||
    f.ended ||
    f.videoStatus === "disabled"
  ) {
    return "not_renewable";
  }
  const renewal = buyerRenewalOf(
    {
      kind: "manual",
      lockAt: renewalSchedule({
        startsAt: f.startsAt,
        endsAt: f.endsAt,
        termKey: f.termKey,
      }).lockAt,
      endsAt: f.endsAt,
      offReason: plan.autoRenewOffReason,
    },
    f.now,
  );
  return renewal
    ? { ...renewal, reservationId: null, price: planAmounts(plan) }
    : "not_renewable";
}

/** Whether an open manual row already is this renewal: the same term, reservation, amounts and box. */
const sameRow = (
  row: {
    renewsLicenseId: string | null;
    renewalReservationId: string | null;
    licensePriceCents: number;
    amountTotalCents: number;
    autoRenewOptIn: boolean;
  },
  f: ChainFacts,
  t: Target,
  box: boolean,
) =>
  row.renewsLicenseId === f.termId &&
  row.renewalReservationId === t.reservationId &&
  row.licensePriceCents === t.price.licensePriceCents &&
  row.amountTotalCents === t.price.amountTotalCents &&
  row.autoRenewOptIn === box;

const openManualRow = (planId: string) =>
  and(
    eq(licenseRequest.renewalPlanId, planId),
    eq(licenseRequest.origin, "manual_renewal"),
    eq(licenseRequest.status, "renewal_pending"),
  );

/**
 * The open `manual_renewal` row a buyer's Checkout pays, for plan `planId`, as buyer `a` with the box `box`. An active
 * plan whose term has ended is closed first (its reservation starts, or it ends). Outside the window → `renewal_closed`;
 * a chain that can't renew → `not_renewable`; a page that showed `expectedTotalCents` other than the renewal's total now
 * → `price_changed` (owner answer Q-250). A stored session on a row this one replaces is retired first, outside any
 * transaction (a complete one → `already_paid`). Then one transaction: the video locked and its availability read (the
 * chain's own running term, or its reservation), the plan and the reservation locked, the plan's price checked again (a
 * change that committed meanwhile → `price_changed`); the open row reused when it is this renewal, else superseded
 * (T19) and a new one inserted with its `manual_renewal` consent and, with the box, an `auto_renew_on` consent (the shown
 * amounts and the new term's renewal date).
 */
export async function buyerRenewalRow(
  a: BuyerUserActor,
  planId: string,
  i: { box: boolean; expectedTotalCents?: number },
  ctx: RequestContext,
): Promise<ManualRowResult> {
  const { box } = i;
  let facts = await chainFacts(planId);
  if (facts?.plan.status === "active" && facts.ended) {
    await closeEndedTerms({ limit: 1, planId, detachAfterResponse: true });
    facts = await chainFacts(planId);
  }
  if (!facts) return refuse("not_renewable");
  const f = facts;
  const target = targetOf(f);
  if (target === "not_renewable") return refuse(target);
  if (renewalCheckoutWindow(target, f.now) !== "open") {
    return refuse("renewal_closed");
  }
  if (
    i.expectedTotalCents !== undefined &&
    i.expectedTotalCents !== target.price.amountTotalCents
  ) {
    return refuse("price_changed");
  }
  const [stale] = await db
    .select()
    .from(licenseRequest)
    .where(openManualRow(planId));
  if (stale?.stripeCheckoutSessionId && !sameRow(stale, f, target, box)) {
    const retired = await retireStoredSession(
      stale,
      stale.stripeCheckoutSessionId,
      a,
    );
    if (retired.kind === "failed") return refuse("retry");
    if (retired.kind === "paid") return refuse("already_paid");
  }
  return db.transaction(async (tx): Promise<ManualRowResult> => {
    await lockVideoForLicensing(tx, f.plan.videoId);
    const availability = await getLicenseAvailability(tx, f.plan.videoId);
    if (!heldByChain(availability, { planId, termEndsAt: f.endsAt })) {
      return refuse(target.reservationId ? "renewal_closed" : "not_renewable");
    }
    const [plan] = await tx
      .select()
      .from(renewalPlan)
      .where(eq(renewalPlan.id, planId))
      .for("update");
    if (!plan || plan.status !== f.plan.status || plan.autoRenew) {
      return refuse("retry");
    }
    // A price change committed since the read: the creator's price wins (Q-250); a reservation's price is its own.
    if (
      !target.reservationId &&
      plan.renewalAmountTotalCents !== target.price.amountTotalCents
    ) {
      return refuse("price_changed");
    }
    if (target.reservationId) {
      const [r] = await tx
        .select({ status: renewalReservation.status })
        .from(renewalReservation)
        .where(eq(renewalReservation.id, target.reservationId))
        .for("update");
      if (r?.status !== "active") return refuse("renewal_closed");
    }
    const [open] = await tx
      .select()
      .from(licenseRequest)
      .where(openManualRow(planId))
      .for("update");
    if (open && sameRow(open, f, target, box)) {
      return { ok: true, rowId: open.id };
    }
    if (open) {
      await applyTransition(
        tx,
        open.id,
        "renewal_canceled",
        { renewalClosedAt: new Date(), statusReason: "superseded" },
        a,
      );
    }
    const [previousRequest] = await tx
      .select()
      .from(licenseRequest)
      .where(eq(licenseRequest.id, f.termRequestId));
    if (!previousRequest) throw new Error("buyerRenewalRow: no term request");
    const id = randomUUID();
    const accepted = { at: new Date(), ip: ctx.ip, userAgent: ctx.userAgent };
    await tx.insert(licenseRequest).values(
      manualRenewalValues({
        id,
        token: generateBuyerToken(id),
        previousRequest,
        plan,
        term: { id: f.termId, endsAt: f.endsAt },
        price: target.price,
        deadline: target.deadline,
        reservationId: target.reservationId,
        autoRenewOptIn: box,
        accepted,
      }),
    );
    const consent = {
      textVersion: RENEWAL_TERMS_VERSION,
      renewalPlanId: plan.id,
      licenseRequestId: id,
      renewalPriceProposalId: null,
      currency: plan.currency,
      shownLicensePriceCents: target.price.licensePriceCents,
      shownPlatformFeeCents: target.price.platformFeeCents,
      shownAmountTotalCents: target.price.amountTotalCents,
      shownRenewalDate: estimateRenewalDate(target.termStartsAt, f.termKey),
      userId: a.userId,
      ip: ctx.ip,
      userAgent: ctx.userAgent,
      stripeCheckoutSessionId: null,
      cardLast4: null,
    };
    await recordRenewalConsent(tx, { kind: "manual_renewal", ...consent });
    if (box) {
      await recordRenewalConsent(tx, { kind: "auto_renew_on", ...consent });
    }
    await writeAudit(tx, a, {
      action: "renewal.manual_started",
      entityType: "license_request",
      entityId: id,
      data: { reservationId: target.reservationId, autoRenew: box },
    });
    return { ok: true, rowId: id };
  });
}
