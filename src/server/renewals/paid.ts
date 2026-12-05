import "server-only";
import { and, eq } from "drizzle-orm";
import { db, type Tx } from "@/db/client";
import {
  license,
  licenseRequest,
  renewalPlan,
  renewalReservation,
} from "@/db/schema";
import type { Currency } from "@/lib/domain/values";
import { formatPostDate } from "@/lib/format";
import { heldByChain } from "@/lib/licensing/availability";
import { PAYMENT_MISMATCH_CODE } from "@/lib/renewals/charge-rules";
import { writeAudit, writeAuditOncePerPayment } from "../audit";
import type { Actor } from "../auth/actor";
import { queueEmail } from "../email/send";
import { renewalSucceededSubject } from "../email/subjects";
import { renewalPaymentMismatches } from "../licensing/authorization";
import {
  getLicenseAvailability,
  lockVideoForLicensing,
} from "../licensing/availability";
import { afterResponse, runEffects } from "../licensing/effects";
import { issueLicense } from "../licensing/issue";
import {
  applyTransition,
  scheduleCreatorTransfer,
} from "../licensing/state-machine";
import {
  expireCheckout,
  findRenewalPayments,
  getAuthorization,
  retrieveCheckout,
} from "../payments";
import {
  type Authorization,
  CustomerMissingError,
  type RenewalPayment,
} from "../payments/driver";
import { detachSavedCard, queueAutoRenewChanged } from "./auto-renew";
import {
  clearStoredSession,
  type RenewalFence,
  releaseRenewalClaim,
  renewalHeldBy,
} from "./claim";
import { completeRenewalConsent } from "./consent";
import {
  applyPlanTransition,
  forgetMissingCustomer,
  updatePlanCard,
} from "./plan";
import { applyOpenProposals } from "./proposals";
import { closeReservations } from "./reservation";
import { collectEmail, type RenewalRunContext } from "./run-context";

// T16 (03 §5.1, §3.7.2; 07 D116, D120): a renewal row paid, whichever path saw it first (the charge's fenced finish, the
// webhook, the Checkout return, a reconcile), idempotently. markRenewalPaid never calls the payments driver: the caller
// read the PaymentIntent before it. The helpers after it are the one way each path reads Stripe first (always outside
// any transaction). Lock order: the video (07 D110), the plan, then the row.

/** What a payment did to its row: paid it (now, or before), a second payment, one after the row closed, or a wrong one. */
export type RenewalPaidOutcome =
  | "paid"
  | "duplicate"
  | "late"
  | "mismatch"
  /** The row still waits, but `opts.fence`'s claim is gone: another path holds it. */
  | "unclaimed";

/** What the reconcile found (owner answer Q-272): a payment recorded with its outcome, or one Stripe still processes. */
export type ReconcileOutcome = RenewalPaidOutcome | "processing";

type PaidRow = NonNullable<Awaited<ReturnType<typeof paidFacts>>>;

/** The row, its chain's Customer and card, and the renewed term's end. */
async function paidFacts(requestId: string) {
  const [row] = await db
    .select({
      id: licenseRequest.id,
      status: licenseRequest.status,
      origin: licenseRequest.origin,
      videoId: licenseRequest.videoId,
      currency: licenseRequest.currency,
      amountTotalCents: licenseRequest.amountTotalCents,
      expiresAt: licenseRequest.expiresAt,
      paymentIntentId: licenseRequest.stripePaymentIntentId,
      sessionId: licenseRequest.stripeCheckoutSessionId,
      autoRenewOptIn: licenseRequest.autoRenewOptIn,
      licensePriceCents: licenseRequest.licensePriceCents,
      platformFeeCents: licenseRequest.platformFeeCents,
      platformFeeBps: licenseRequest.platformFeeBps,
      platformFeeMinCents: licenseRequest.platformFeeMinCents,
      reservationId: licenseRequest.renewalReservationId,
      reservationStatus: renewalReservation.status,
      planId: renewalPlan.id,
      planStatus: renewalPlan.status,
      customerId: renewalPlan.stripeCustomerId,
      renewedEndsAt: license.endsAt,
    })
    .from(licenseRequest)
    .innerJoin(renewalPlan, eq(renewalPlan.id, licenseRequest.renewalPlanId))
    .innerJoin(license, eq(license.id, licenseRequest.renewsLicenseId))
    .leftJoin(
      renewalReservation,
      eq(renewalReservation.id, licenseRequest.renewalReservationId),
    )
    .where(eq(licenseRequest.id, requestId));
  return row ?? null;
}

/**
 * Records renewal row `requestId` paid by `pi` (a succeeded PaymentIntent) as `a`. Outside any transaction it decides:
 * a payment that doesn't match the row → `mismatch` (owner answer Q-232: flagged once, the row charged no more); the
 * row already approved with this payment → `paid` (its creator transfer scheduled again, which heals a crash), with
 * another → `duplicate`; the row closed, or a payment made at or after its deadline → `late`; the last two flagged for
 * the admin (02 §8.6's runbook: never a change, never a refund). Then one transaction: the video and the plan locked,
 * the reservation and the row locked (with `opts.fence`, only while that claim holds), the video's availability read
 * (held by this chain or by nobody, else the row canceled `video_unavailable` → `late`, flagged video_taken),
 * `renewal_paid` at the payment time (07 D116), the new term (issueLicense: from the renewed term's end, its
 * creator_transfer of the license price), the plan's current term moved (term_renewed) and its open proposals applied
 * (applyOpenProposals), a buyer-present payment's card taken as the plan's, renewal-succeeded queued and `renewal.paid`
 * audited. After the commit: the emails (into `opts.ctx` for a cron run), the creator transfer, and a replaced card's
 * detach.
 */
export async function markRenewalPaid(
  requestId: string,
  pi: Authorization,
  a: Actor,
  opts: { fence?: RenewalFence; ctx?: RenewalRunContext } = {},
): Promise<RenewalPaidOutcome> {
  const row = await paidFacts(requestId);
  if (!row || row.origin === "checkout") {
    throw new Error("markRenewalPaid: not a renewal row");
  }
  const wrong = renewalPaymentMismatches(row, pi);
  if (wrong.length > 0) {
    await flagMismatch(row, pi, wrong, a, opts.fence);
    return "mismatch";
  }
  const settled = await settledOutcome(row, pi, a);
  if (settled) return settled;
  // Nothing is charged at or after the end (07 D120, D134): a payment then is late, flagged, never a new term.
  const paidAt = pi.authorizedAt ?? new Date();
  if (row.expiresAt && paidAt >= row.expiresAt) {
    await flagOnce(row, pi, a, "renewal.money_moved_late", {
      reason: "after_deadline",
    });
    return "late";
  }
  // A chain that ended (a revoke, a disable, an expired reservation) takes no new term: flagged, never changed.
  if (
    row.planStatus === "ended" ||
    (row.reservationId !== null && row.reservationStatus !== "active")
  ) {
    await flagOnce(row, pi, a, "renewal.money_moved_late", {
      reason: "chain_ended",
    });
    return "late";
  }
  const done = await db.transaction((tx) => payIn(tx, row, pi, a, opts.fence));
  // Paid in time, but someone else's license or request holds the video now: flagged, never an overlapping term.
  if (done === "taken") {
    await flagOnce(row, pi, a, "renewal.money_moved_late", {
      reason: "video_taken",
    });
    return "late";
  }
  if (!done) {
    const now = await paidFacts(requestId);
    if (!now) throw new Error("markRenewalPaid: the row is gone");
    return (await settledOutcome(now, pi, a)) ?? "unclaimed";
  }
  if (opts.ctx) for (const id of done.emailIds) collectEmail(opts.ctx, id);
  else runEffects(done.effects);
  scheduleCreatorTransfer(requestId, a);
  const replaced = done.replacedPaymentMethodId;
  if (replaced) {
    afterResponse(() =>
      detachSavedCard({ planId: row.planId, replaced, currency: row.currency }),
    );
  }
  return "paid";
}

/** An outcome for a row that no longer waits: already paid (by this payment or another), or closed. */
async function settledOutcome(
  row: PaidRow,
  pi: Authorization,
  a: Actor,
): Promise<RenewalPaidOutcome | null> {
  switch (row.status) {
    case "approved":
      if (row.paymentIntentId === pi.paymentIntentId) {
        scheduleCreatorTransfer(row.id, a);
        return "paid";
      }
      await flagOnce(row, pi, a, "renewal.duplicate_payment", {});
      return "duplicate";
    case "renewal_failed":
    case "renewal_canceled":
      await flagOnce(row, pi, a, "renewal.money_moved_late", {
        status: row.status,
      });
      return "late";
    default:
      return null;
  }
}

/**
 * Owner answer Q-232: a succeeded payment that isn't the row's is flagged once (`renewal.money_moved_late`, reason
 * payment_mismatch, the failing fields), and the waiting row takes no more off-session charge: its code
 * `payment_mismatch`, no next attempt, the fence's claim released. It then fails at its deadline; the admin refunds.
 */
async function flagMismatch(
  row: PaidRow,
  pi: Authorization,
  wrong: readonly string[],
  a: Actor,
  fence: RenewalFence | undefined,
): Promise<void> {
  await flagOnce(row, pi, a, "renewal.money_moved_late", {
    reason: "payment_mismatch",
    fields: wrong,
  });
  // No more off-session tries; the fence's claim released with it, and without one any claim stays.
  if (fence) {
    await releaseRenewalClaim(db, row.id, fence, {
      renewalLastDeclineCode: PAYMENT_MISMATCH_CODE,
      renewalNextAttemptAt: null,
    });
    return;
  }
  await db
    .update(licenseRequest)
    .set({
      renewalLastDeclineCode: PAYMENT_MISMATCH_CODE,
      renewalNextAttemptAt: null,
    })
    .where(
      and(
        eq(licenseRequest.id, row.id),
        eq(licenseRequest.status, "renewal_pending"),
      ),
    );
}

/** A flagged payment's audit, written once per PaymentIntent (every reconcile that finds it again writes nothing). */
async function flagOnce(
  row: PaidRow,
  pi: Authorization,
  a: Actor,
  action: "renewal.duplicate_payment" | "renewal.money_moved_late",
  data: Record<string, unknown>,
): Promise<void> {
  await writeAuditOncePerPayment(
    a,
    { action, entityType: "license_request", entityId: row.id, data },
    pi,
  );
}

/** T16's transaction; null when the row no longer waits under the fence, `taken` when someone else holds the video. */
async function payIn(
  tx: Tx,
  row: PaidRow,
  pi: Authorization,
  a: Actor,
  fence: RenewalFence | undefined,
) {
  await lockVideoForLicensing(tx, row.videoId);
  const [plan] = await tx
    .select()
    .from(renewalPlan)
    .where(eq(renewalPlan.id, row.planId))
    .for("update");
  if (!plan) throw new Error("markRenewalPaid: the plan is gone");
  if (row.reservationId) {
    const [reservation] = await tx
      .select({ status: renewalReservation.status })
      .from(renewalReservation)
      .where(eq(renewalReservation.id, row.reservationId))
      .for("update");
    if (reservation?.status !== "active") return null;
  }
  const [held] = await tx
    .select({ id: licenseRequest.id })
    .from(licenseRequest)
    .where(
      and(
        eq(licenseRequest.id, row.id),
        fence
          ? renewalHeldBy(fence)
          : eq(licenseRequest.status, "renewal_pending"),
      ),
    )
    .for("update");
  if (!held || !row.renewedEndsAt) return null;
  // AGENTS.md §5 (owner answer Q-251): the chain holds the video (its own term, or its hold), or nobody does (its term
  // ended with no hold, paid before the deadline). Anyone else's license or request: the row closes, never an
  // overlapping term (an open row's term end never moves: a price change closes the row first).
  const availability = await getLicenseAvailability(tx, row.videoId);
  const chain = { planId: plan.id, termEndsAt: row.renewedEndsAt };
  if (!heldByChain(availability, chain) && availability.state !== "open") {
    await applyTransition(
      tx,
      row.id,
      "renewal_canceled",
      { renewalClosedAt: new Date(), statusReason: "video_unavailable" },
      a,
    );
    return "taken" as const;
  }
  // The payment's time (07 D116): before the deadline for any payment adopted in time (CHECK expires_after_auth).
  const paidAt = pi.authorizedAt ?? new Date();
  const moved = await applyTransition(
    tx,
    row.id,
    "renewal_paid",
    {
      stripePaymentIntentId: pi.paymentIntentId,
      stripeChargeId: pi.chargeId,
      authorizedAt: paidAt,
      approvedAt: paidAt,
    },
    a,
  );
  if (!moved.changed) return null;
  if (fence) {
    await tx
      .update(licenseRequest)
      .set({ paymentAction: null, paymentActionAt: null })
      .where(eq(licenseRequest.id, row.id));
  }
  // The new term starts where the renewed one ends: no day lost, «Upcoming» until then (J9.1, 07 D133). A reservation
  // purchase starts at the payment, never back-dated (07 D122): the ended term's rights stay ended.
  const issued = await issueLicense(
    tx,
    row.id,
    row.reservationId ? paidAt : row.renewedEndsAt,
    { actor: a },
  );
  const manual = row.origin === "manual_renewal";
  // The box on a manual renewal turns auto-renewal on with the new term (07 D121, 03 T20); without it the chain stays
  // off with no reason: the new term renews only manually and gets no reservation (03 §5.6).
  const turnsOn = manual && row.autoRenewOptIn && !plan.autoRenew;
  await applyPlanTransition(
    tx,
    plan.id,
    row.reservationId ? "reservation_converted" : "term_renewed",
    turnsOn
      ? {
          currentLicenseId: issued.licenseId,
          autoRenew: true,
          autoRenewOffReason: null,
          autoRenewChangedAt: paidAt,
        }
      : { currentLicenseId: issued.licenseId },
    a,
  );
  // The creator's price stays the agreed one (owner answer Q-250). The notified increase was just charged; a scheduled
  // decrease prices the term after this one (Q-239; 07 D119).
  await applyOpenProposals(tx, plan.id, a);
  let autoRenewEmailId: string | null = null;
  if (turnsOn) {
    // The box's consent gains its plan, its Checkout Session and the card's last 4, as an opt-in's at T5 (03 §3.7b; I36).
    const { consentId } = await completeRenewalConsent(tx, {
      licenseRequestId: row.id,
      renewalPlanId: plan.id,
      stripeCheckoutSessionId: row.sessionId,
      cardLast4: pi.card?.last4 ?? null,
    });
    autoRenewEmailId = await queueAutoRenewChanged(tx, plan, "on", consentId);
  } else if (manual && plan.autoRenewOffReason !== null) {
    await tx
      .update(renewalPlan)
      .set({ autoRenewOffReason: null })
      .where(eq(renewalPlan.id, plan.id));
  }
  if (row.reservationId) {
    await closeReservations(
      tx,
      eq(renewalReservation.id, row.reservationId),
      { status: "converted", convertedLicenseRequestId: row.id },
      a,
      { renewalRequestId: row.id, licenseId: issued.licenseId },
    );
  }
  // A buyer-present payment (a recovery Checkout) confirmed the card: its saved card becomes the plan's (07 D115).
  let replacedPaymentMethodId: string | null = null;
  if (pi.setupFutureUsage === "off_session") {
    const newCard =
      pi.paymentMethodId &&
      pi.card &&
      pi.paymentMethodId !== plan.stripePaymentMethodId
        ? { paymentMethodId: pi.paymentMethodId, ...pi.card }
        : undefined;
    await updatePlanCard(tx, plan.id, {
      card: newCard,
      reconfirmRequiredAt: null,
      customerId: pi.customerId,
    });
    if (newCard) {
      replacedPaymentMethodId = plan.stripePaymentMethodId;
      await writeAudit(tx, a, {
        action: "renewal_plan.card_updated",
        entityType: "renewal_plan",
        entityId: plan.id,
        data: { renewalRequestId: row.id, brand: newCard.brand },
      });
    }
  }
  const emailLogId = await queueEmail(tx, {
    template: "renewal-succeeded",
    entityType: "license_request",
    entityId: row.id,
    idempotencyKey: `renewal-succeeded/${row.id}`,
    to: plan.buyerEmail,
    subject: renewalSucceededSubject(
      issued.code,
      issued.endsAt ? formatPostDate(issued.endsAt) : "",
    ),
  });
  await writeAudit(tx, a, {
    action: "renewal.paid",
    entityType: "license_request",
    entityId: row.id,
    data: {
      licenseId: issued.licenseId,
      paymentIntentId: pi.paymentIntentId,
      amountTotalCents: row.amountTotalCents,
      currency: row.currency,
    },
  });
  const emailIds = [emailLogId, autoRenewEmailId].filter(
    (id): id is string => id !== null,
  );
  return {
    emailIds,
    effects: [
      ...moved.effects,
      ...emailIds.map((id) => ({ kind: "email" as const, emailLogId: id })),
    ],
    replacedPaymentMethodId,
  };
}

/** A renewal row as the helpers below need it. */
type RenewalRef = { id: string; currency: Currency };

/**
 * PaymentIntent `paymentIntentId` of renewal row `row`, re-read from Stripe and, when it succeeded, recorded by
 * markRenewalPaid; null when it hasn't succeeded (nothing to record yet).
 */
export async function adoptRenewalPayment(
  row: RenewalRef,
  paymentIntentId: string,
  a: Actor,
  opts: { fence?: RenewalFence; ctx?: RenewalRunContext } = {},
): Promise<RenewalPaidOutcome | null> {
  const pi = await getAuthorization(row.currency, paymentIntentId);
  if (pi.status !== "succeeded") return null;
  return markRenewalPaid(row.id, pi, a, opts);
}

/**
 * Customer `row.customerId`'s payments for renewal row `row`, oldest first; `customer_missing` once Stripe no longer has
 * that Customer, which the plan then forgets (forgetMissingCustomer: the chain starts fresh, owner answer Q-284). Throws
 * when Stripe can't be asked.
 */
export async function listRenewalPayments(
  row: RenewalRef & { planId: string; customerId: string },
): Promise<RenewalPayment[] | "customer_missing"> {
  try {
    return await findRenewalPayments(row.currency, row.customerId, row.id);
  } catch (error) {
    if (!(error instanceof CustomerMissingError)) throw error;
    await forgetMissingCustomer({
      planId: row.planId,
      customerId: row.customerId,
      step: "reconcile",
    });
    return "customer_missing";
  }
}

/**
 * The reconcile (07 D120): the row's succeeded payments on its Customer, the earliest recorded (with `opts.fence`) and
 * any other flagged as a second payment (02 §8.6); with none succeeded, `processing` while Stripe still processes one
 * (owner answer Q-272: no second payment beside it); null when Stripe has neither or the plan no Customer;
 * `customer_missing` when Stripe no longer has it (listRenewalPayments). Throws when Stripe can't be asked: the caller
 * decides what that means for its step.
 */
export async function reconcileRenewalPayments(
  row: RenewalRef & { planId: string; customerId: string | null },
  a: Actor,
  opts: { fence?: RenewalFence; ctx?: RenewalRunContext } = {},
): Promise<ReconcileOutcome | "customer_missing" | null> {
  const { customerId } = row;
  if (!customerId) return null;
  const found = await listRenewalPayments({ ...row, customerId });
  if (found === "customer_missing") return found;
  return settleFoundPayments(row, found, a, opts);
}

/** The reconcile's decision on the payments Stripe listed for row `row` (`found`, oldest first). */
export async function settleFoundPayments(
  row: RenewalRef,
  found: readonly RenewalPayment[],
  a: Actor,
  opts: { fence?: RenewalFence; ctx?: RenewalRunContext } = {},
): Promise<ReconcileOutcome | null> {
  const [first, ...more] = found.filter((p) => p.status === "succeeded");
  if (!first) {
    return found.some((p) => p.status === "processing") ? "processing" : null;
  }
  const outcome = await adoptRenewalPayment(
    row,
    first.paymentIntentId,
    a,
    opts,
  );
  for (const other of more) {
    await adoptRenewalPayment(row, other.paymentIntentId, a, { ctx: opts.ctx });
  }
  return outcome;
}

/**
 * The double-payment guard (07 D120, J13.13): renewal row `row`'s stored Checkout `sessionId` expired before another
 * payment can start. A complete one's payment is recorded (`paid`, with its outcome); an expired one is cleared from the
 * row (`cleared`, only while it is still that one); `failed` when Stripe didn't answer.
 */
export async function retireStoredSession(
  row: RenewalRef,
  sessionId: string,
  a: Actor,
  opts: { fence?: RenewalFence; ctx?: RenewalRunContext } = {},
): Promise<
  | { kind: "cleared" }
  | { kind: "paid"; outcome: RenewalPaidOutcome | null }
  | { kind: "failed" }
> {
  const expired = await expireCheckout(row.currency, sessionId);
  if (!expired.ok) return { kind: "failed" };
  if (expired.status === "expired") {
    await clearStoredSession(row.id, sessionId);
    return { kind: "cleared" };
  }
  const { paymentIntentId } = await retrieveCheckout(row.currency, sessionId);
  return {
    kind: "paid",
    outcome: paymentIntentId
      ? await adoptRenewalPayment(row, paymentIntentId, a, opts)
      : null,
  };
}
