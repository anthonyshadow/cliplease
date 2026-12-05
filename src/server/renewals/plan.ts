import "server-only";
import { and, eq, isNull, sql } from "drizzle-orm";
import { db, type Tx } from "@/db/client";
import { license, licenseRequest, renewalPlan } from "@/db/schema";
import {
  type AutoRenewOffReason,
  isOneOf,
  RENEWABLE_TERM_KEYS,
  type RenewalPlanStatus,
} from "@/lib/domain/values";
import {
  nextPlanStatus,
  type RenewalPlanEvent,
} from "@/lib/renewals/plan-transitions";
import { writeAudit } from "../audit";
import { type Actor, RENEWALS } from "../auth/actor";
import type { Authorization } from "../payments/driver";
import { completeRenewalConsent } from "./consent";
import { supersedeOpenProposals } from "./proposals";

// The renewal plan (02 §5.13; 03 §3.7b, §5.6, T5; 07 D116, D117, D133): created at T5 for every first exclusive term,
// then moved only by applyPlanTransition, the only code that writes renewal_plan.status, ended_at and
// current_license_id after the insert. Both run inside the caller's transaction and never call a payments driver.

/** A plan's auto-renewal change: on with no reason, or off with one, so CHECK renewal_plan_off_reason holds by construction. */
type AutoRenewPatch =
  | {
      autoRenew?: undefined;
      autoRenewOffReason?: undefined;
      autoRenewChangedAt?: undefined;
    }
  | { autoRenew: true; autoRenewOffReason?: null; autoRenewChangedAt: Date }
  | {
      autoRenew: false;
      autoRenewOffReason: AutoRenewOffReason;
      autoRenewChangedAt: Date;
    };

/** What a plan transition may set beside the status: the new current term (term_renewed, reservation_converted). */
export type RenewalPlanPatch = { currentLicenseId?: string } & AutoRenewPatch;

export type PlanTransitionResult = {
  changed: boolean;
  from: RenewalPlanStatus;
  to: RenewalPlanStatus;
};

/** The events that move a chain to a new current term. */
const NEEDS_CURRENT_LICENSE: readonly RenewalPlanEvent[] = [
  "term_renewed",
  "reservation_converted",
];

/**
 * Moves plan `planId` by `event` (02 §5.13, 03 §5.6): the row locked FOR UPDATE, then an update guarded on its status.
 * An event its status doesn't take writes nothing (changed: false). term_renewed and reservation_converted need
 * `patch.currentLicenseId`; a term_renewed to the term that is already current is a no-op. Reaching `ended` sets
 * ended_at. Audits only `renewal_plan.ended` and `renewal_plan.auto_renew_off` / `.auto_renew_on` (07 §9.2), never an
 * email or a card field. An unknown id throws.
 */
export async function applyPlanTransition(
  tx: Tx,
  planId: string,
  event: RenewalPlanEvent,
  patch: RenewalPlanPatch,
  actor: Actor,
): Promise<PlanTransitionResult> {
  if (NEEDS_CURRENT_LICENSE.includes(event) && !patch.currentLicenseId) {
    throw new Error(`applyPlanTransition ${event}: needs currentLicenseId`);
  }
  const [locked] = await tx
    .select({
      status: renewalPlan.status,
      autoRenew: renewalPlan.autoRenew,
      currentLicenseId: renewalPlan.currentLicenseId,
    })
    .from(renewalPlan)
    .where(eq(renewalPlan.id, planId))
    .for("update");
  if (!locked) throw new Error("applyPlanTransition: unknown plan");
  const from = locked.status;
  const unchanged = { changed: false, from, to: from };
  const to = nextPlanStatus(from, event);
  if (!to) return unchanged;
  if (
    event === "term_renewed" &&
    patch.currentLicenseId === locked.currentLicenseId
  ) {
    return unchanged;
  }
  const flips =
    patch.autoRenew !== undefined && patch.autoRenew !== locked.autoRenew;
  const [row] = await tx
    .update(renewalPlan)
    .set({
      status: to,
      endedAt: to === "ended" ? sql`now()` : undefined,
      currentLicenseId: patch.currentLicenseId,
      autoRenew: patch.autoRenew,
      autoRenewOffReason:
        patch.autoRenew === undefined
          ? undefined
          : (patch.autoRenewOffReason ?? null),
      autoRenewChangedAt: patch.autoRenewChangedAt,
    })
    .where(and(eq(renewalPlan.id, planId), eq(renewalPlan.status, from)))
    .returning({ id: renewalPlan.id });
  if (!row) return unchanged;
  // A chain that ends or is reserved has no renewal left to price (03 §5.7): every open proposal is superseded.
  if (to === "ended" || to === "reserved")
    await supersedeOpenProposals(tx, planId);
  if (to === "ended") {
    await writeAudit(tx, actor, {
      action: "renewal_plan.ended",
      entityType: "renewal_plan",
      entityId: planId,
      data: { from, event },
    });
  }
  if (flips) {
    await writeAudit(tx, actor, {
      action: patch.autoRenew
        ? "renewal_plan.auto_renew_on"
        : "renewal_plan.auto_renew_off",
      entityType: "renewal_plan",
      entityId: planId,
      data: patch.autoRenew ? {} : { reason: patch.autoRenewOffReason },
    });
  }
  return { changed: true, from, to };
}

/** The opt-in's saved card as T5 receives it, read from the authorization outside the transaction (07 D114, D115). */
export type SavedCardForPlan = Pick<
  Authorization,
  "customerId" | "paymentMethodId" | "card"
>;

/**
 * T5's renewal plan for license `licenseId` (07 D114–D116, D133): every first exclusive term (a checkout row, d30, m6 or
 * y1) starts a chain; anything else returns null. The agreed renewal price is the first term's price and fee snapshot
 * (what an opt-in's consent showed). Auto-renewal is off unless the request opted in; then it is on with the card
 * `opts.saved` (whose Customer T2 stored on the request), and the consent is completed and linked. A card for a row that
 * didn't opt in is ignored. An opted-in request without its card throws: never a plan with auto-renewal on and no card
 * (I36), and the transaction rolls back with the claim kept for reconcile. Idempotent: a replayed T5 finds the plan its
 * first run made (ON CONFLICT on the first request), and the license is linked only while unlinked. Audits
 * renewal_plan.created, then renewal_plan.auto_renew_on { consentId } for an opt-in, as `opts.actor`, only when it
 * inserts.
 */
export async function createRenewalPlan(
  tx: Tx,
  licenseId: string,
  opts: { actor: Actor; saved?: SavedCardForPlan | null },
): Promise<{ planId: string } | null> {
  const [facts] = await tx
    .select({
      requestId: licenseRequest.id,
      origin: licenseRequest.origin,
      exclusive: licenseRequest.exclusive,
      termKey: licenseRequest.termKey,
      autoRenewOptIn: licenseRequest.autoRenewOptIn,
      stripeCustomerId: licenseRequest.stripeCustomerId,
      stripeCheckoutSessionId: licenseRequest.stripeCheckoutSessionId,
      creatorId: licenseRequest.creatorId,
      videoId: licenseRequest.videoId,
      currency: licenseRequest.currency,
      buyerEmail: licenseRequest.buyerEmail,
      licensePriceCents: licenseRequest.licensePriceCents,
      platformFeeCents: licenseRequest.platformFeeCents,
      amountTotalCents: licenseRequest.amountTotalCents,
      platformFeeBps: licenseRequest.platformFeeBps,
      platformFeeMinCents: licenseRequest.platformFeeMinCents,
    })
    .from(license)
    .innerJoin(licenseRequest, eq(licenseRequest.id, license.licenseRequestId))
    .where(eq(license.id, licenseId));
  if (!facts) throw new Error("createRenewalPlan: unknown license");
  if (
    facts.origin !== "checkout" ||
    !facts.exclusive ||
    !isOneOf(RENEWABLE_TERM_KEYS, facts.termKey)
  ) {
    return null;
  }
  const card = facts.autoRenewOptIn ? optedInCard(facts, opts.saved) : null;
  const [inserted] = await tx
    .insert(renewalPlan)
    .values({
      creatorId: facts.creatorId,
      videoId: facts.videoId,
      firstLicenseRequestId: facts.requestId,
      currentLicenseId: licenseId,
      currency: facts.currency,
      buyerEmail: facts.buyerEmail,
      status: "active",
      autoRenew: card !== null,
      autoRenewChangedAt: card ? new Date() : null,
      renewalLicensePriceCents: facts.licensePriceCents,
      renewalPlatformFeeCents: facts.platformFeeCents,
      renewalAmountTotalCents: facts.amountTotalCents,
      renewalPlatformFeeBps: facts.platformFeeBps,
      renewalPlatformFeeMinCents: facts.platformFeeMinCents,
      stripeCustomerId: card?.customerId ?? null,
      stripePaymentMethodId: card?.paymentMethodId ?? null,
      cardBrand: card?.card?.brand ?? null,
      cardLast4: card?.card?.last4 ?? null,
      cardExpMonth: card?.card?.expMonth ?? null,
      cardExpYear: card?.card?.expYear ?? null,
    })
    .onConflictDoNothing({ target: renewalPlan.firstLicenseRequestId })
    .returning({ planId: renewalPlan.id });
  const planId = inserted?.planId ?? (await planOf(tx, facts.requestId));
  await tx
    .update(license)
    .set({ renewalPlanId: planId })
    .where(and(eq(license.id, licenseId), isNull(license.renewalPlanId)));
  if (!inserted) return { planId };
  await writeAudit(tx, opts.actor, {
    action: "renewal_plan.created",
    entityType: "renewal_plan",
    entityId: planId,
    data: {
      licenseId,
      autoRenew: card !== null,
      renewalAmountTotalCents: facts.amountTotalCents,
    },
  });
  if (card) {
    const { consentId } = await completeRenewalConsent(tx, {
      licenseRequestId: facts.requestId,
      renewalPlanId: planId,
      stripeCheckoutSessionId: facts.stripeCheckoutSessionId,
      cardLast4: card.card?.last4 ?? null,
    });
    await writeAudit(tx, opts.actor, {
      action: "renewal_plan.auto_renew_on",
      entityType: "renewal_plan",
      entityId: planId,
      data: { consentId },
    });
  }
  return { planId };
}

/**
 * An opted-in request's card (07 D114, D115): its Customer must be the one T2 stored on the request, with a payment
 * method. T2 asserted both, so a miss is a bug: it throws.
 */
function optedInCard(
  request: { stripeCustomerId: string | null },
  saved: SavedCardForPlan | null | undefined,
): SavedCardForPlan {
  if (
    !saved?.customerId ||
    !saved.paymentMethodId ||
    saved.customerId !== request.stripeCustomerId
  ) {
    throw new Error(
      "createRenewalPlan: an opted-in request's saved card is missing or not its Customer's",
    );
  }
  return saved;
}

/** The plan that request `requestId` started (an ON CONFLICT replay). */
async function planOf(tx: Tx, requestId: string): Promise<string> {
  const [row] = await tx
    .select({ planId: renewalPlan.id })
    .from(renewalPlan)
    .where(eq(renewalPlan.firstLicenseRequestId, requestId));
  if (!row) throw new Error("createRenewalPlan: the conflicting plan is gone");
  return row.planId;
}

/** A plan with no saved card: the payment method and its display facts. */
const NO_SAVED_CARD = {
  stripePaymentMethodId: null,
  cardBrand: null,
  cardLast4: null,
  cardExpMonth: null,
  cardExpYear: null,
};

/**
 * Forgets plan `planId`'s card once it was detached at Stripe (07 D115; 02 §5.13 detachSavedCard): the payment method
 * and display facts go, the Customer stays. Only while the plan still holds `paymentMethodId` and auto-renewal is off,
 * so a card saved since (a recovery or Renew now Checkout, P22e–P22g) is never cleared.
 */
export async function clearPlanCard(
  executor: Pick<Tx, "update">,
  planId: string,
  paymentMethodId: string,
): Promise<void> {
  await executor
    .update(renewalPlan)
    .set(NO_SAVED_CARD)
    .where(
      and(
        eq(renewalPlan.id, planId),
        eq(renewalPlan.stripePaymentMethodId, paymentMethodId),
        eq(renewalPlan.autoRenew, false),
      ),
    );
}

/**
 * The plan's card as a payment or the network changed it (07 D115, D120), in the caller's transaction under the plan
 * lock: a new saved card's id and display facts (`card`, a recovery or manual Checkout that saved one; or the network's
 * update of the same card), and `reconfirmRequiredAt` (now, when the brand changed; null once the buyer paid present).
 * A plan with no Customer (a chain that was never on, renewed with the box; or one Stripe lost, forgetMissingCustomer)
 * takes the payment's; one it has never changes.
 */
export async function updatePlanCard(
  tx: Tx,
  planId: string,
  i: {
    card?: {
      paymentMethodId: string;
      brand: string;
      last4: string;
      expMonth: number;
      expYear: number;
    };
    reconfirmRequiredAt?: Date | null;
    customerId?: string | null;
  },
): Promise<void> {
  await tx
    .update(renewalPlan)
    .set({
      ...(i.customerId && {
        stripeCustomerId: sql`coalesce(${renewalPlan.stripeCustomerId}, ${i.customerId})`,
      }),
      ...(i.card && {
        stripePaymentMethodId: i.card.paymentMethodId,
        cardBrand: i.card.brand,
        cardLast4: i.card.last4,
        cardExpMonth: i.card.expMonth,
        cardExpYear: i.card.expYear,
      }),
      cardReconfirmRequiredAt: i.reconfirmRequiredAt,
    })
    .where(eq(renewalPlan.id, planId));
}

/**
 * Stripe no longer has plan `planId`'s Customer `customerId` (owner answer Q-284): the Customer and the card saved on it
 * are cleared in their own transaction, only while the plan still names that one, so the next Checkout collects a card
 * under a new Customer (saved while auto-renewal is on). Audited `renewal_plan.customer_missing` by the renewals engine
 * (Stripe lost it, not the buyer who tapped), with the `step` that found it.
 */
export function forgetMissingCustomer(i: {
  planId: string;
  customerId: string;
  step: "reconcile" | "charge" | "checkout";
}): Promise<void> {
  return db.transaction(async (tx) => {
    const [cleared] = await tx
      .update(renewalPlan)
      .set({
        ...NO_SAVED_CARD,
        stripeCustomerId: null,
        cardReconfirmRequiredAt: null,
      })
      .where(
        and(
          eq(renewalPlan.id, i.planId),
          eq(renewalPlan.stripeCustomerId, i.customerId),
        ),
      )
      .returning({ id: renewalPlan.id });
    if (!cleared) return;
    await writeAudit(tx, RENEWALS, {
      action: "renewal_plan.customer_missing",
      entityType: "renewal_plan",
      entityId: i.planId,
      data: { step: i.step },
    });
  });
}

/**
 * Turns the plan's auto-renewal off for `reason` as the system's or the buyer's `actor` (03 T18's payment_failed /
 * creator_unavailable; P22g's turning off and its system reasons), in the caller's transaction: only while it is on, the
 * status untouched; audits `renewal_plan.auto_renew_off` with the reason. Returns whether it changed.
 */
export async function turnAutoRenewOff(
  tx: Tx,
  planId: string,
  reason: AutoRenewOffReason,
  actor: Actor,
): Promise<boolean> {
  const [row] = await tx
    .update(renewalPlan)
    .set({
      autoRenew: false,
      autoRenewOffReason: reason,
      autoRenewChangedAt: sql`now()`,
    })
    .where(and(eq(renewalPlan.id, planId), eq(renewalPlan.autoRenew, true)))
    .returning({ id: renewalPlan.id });
  if (!row) return false;
  await writeAudit(tx, actor, {
    action: "renewal_plan.auto_renew_off",
    entityType: "renewal_plan",
    entityId: planId,
    data: { reason },
  });
  return true;
}
