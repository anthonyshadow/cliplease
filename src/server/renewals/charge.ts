import "server-only";
import { and, asc, eq, isNull, lte, sql } from "drizzle-orm";
import { db, type Tx } from "@/db/client";
import {
  emailLog,
  license,
  licenseRequest,
  renewalConsent,
  renewalPlan,
  video,
} from "@/db/schema";
import { isOneOf } from "@/lib/domain/values";
import type { RenewalCanceledReason } from "@/lib/licensing/transitions";
import {
  type BuyerGuardCode,
  buyerDeclineCode,
  NOT_ATTEMPTED_CODE,
  nextRenewalAttemptAt,
  nextRenewalLookAt,
  noticeGuard,
  PAYMENT_PROCESSING_CODE,
  renewalFailedReason,
  type SilentGuardCode,
  STRIPE_UNREACHABLE_CODE,
  TRANSIENT_CODE,
} from "@/lib/renewals/charge-rules";
import { RENEWAL_DEADLINE_STRIPE_GRACE_HOURS } from "@/lib/renewals/constants";
import { renewalReminderMode } from "@/lib/renewals/reminders";
import { HOUR_MS } from "@/lib/time";
import { writeAudit } from "../audit";
import { RENEWALS } from "../auth/actor";
import { refreshPayoutsStatus } from "../creators/profile";
import { queueEmail } from "../email/send";
import { renewalPaymentFailedSubject } from "../email/subjects";
import { runEffects } from "../licensing/effects";
import { applyTransition } from "../licensing/state-machine";
import { errorName, logEvent } from "../log";
import { chargeRenewal } from "../payments";
import {
  CUSTOMER_MISSING_CODE,
  chargeFailure,
  declinedCharge,
  type RenewalChargeFailure,
  type RenewalChargeResult,
  type RenewalPayment,
} from "../payments/driver";
import {
  BEFORE_CUTOFF,
  CLAIM_FREE,
  type ClaimedRenewal,
  claimRenewalAction,
  type RenewalFence,
  releaseRenewalClaim,
} from "./claim";
import { queueRenewalReminder, TERM_EXTENSIONS } from "./notices";
import {
  adoptRenewalPayment,
  listRenewalPayments,
  type ReconcileOutcome,
  type RenewalPaidOutcome,
  reconcileRenewalPayments,
  retireStoredSession,
  settleFoundPayments,
} from "./paid";
import { forgetMissingCustomer, turnAutoRenewOff } from "./plan";
import { supersedeOpenProposals } from "./proposals";
import {
  collectEmail,
  newRenewalRunContext,
  type RenewalRunContext,
} from "./run-context";

// The renewal charge on its renewal date and the deadline after it (03 T17–T19; 07 D120, D134–D136). Never call
// PaymentsDriver inside db.transaction (07 D24, D120): every money call is claim → reconcile → call → fenced finish.

/** A renewal row and what its charge reads: its plan's card, the renewed term, the video, the creator. */
async function chargeFacts(requestId: string) {
  const [row] = await db
    .select({
      id: licenseRequest.id,
      status: licenseRequest.status,
      origin: licenseRequest.origin,
      currency: licenseRequest.currency,
      amountTotalCents: licenseRequest.amountTotalCents,
      expiresAt: licenseRequest.expiresAt,
      stripeAttempt: licenseRequest.stripeAttempt,
      sessionId: licenseRequest.stripeCheckoutSessionId,
      buyerActionAt: licenseRequest.renewalBuyerActionAt,
      lastDeclineCode: licenseRequest.renewalLastDeclineCode,
      renewsLicenseId: licenseRequest.renewsLicenseId,
      creatorId: licenseRequest.creatorId,
      planId: renewalPlan.id,
      planAutoRenew: renewalPlan.autoRenew,
      buyerEmail: renewalPlan.buyerEmail,
      customerId: renewalPlan.stripeCustomerId,
      paymentMethodId: renewalPlan.stripePaymentMethodId,
      cardReconfirmRequiredAt: renewalPlan.cardReconfirmRequiredAt,
      termEndsAt: license.endsAt,
      termRevokedAt: license.revokedAt,
      termExtensions: TERM_EXTENSIONS,
      videoStatus: video.status,
    })
    .from(licenseRequest)
    .innerJoin(renewalPlan, eq(renewalPlan.id, licenseRequest.renewalPlanId))
    .innerJoin(license, eq(license.id, licenseRequest.renewsLicenseId))
    .innerJoin(video, eq(video.id, licenseRequest.videoId))
    .where(eq(licenseRequest.id, requestId));
  // A renewal row always renews a term that ends, and has its deadline (the joins and its CHECKs).
  if (!row?.renewsLicenseId || !row.expiresAt || !row.termEndsAt) return null;
  return {
    ...row,
    renewsLicenseId: row.renewsLicenseId,
    expiresAt: row.expiresAt,
    termEndsAt: row.termEndsAt,
  };
}

type ChargeRow = NonNullable<Awaited<ReturnType<typeof chargeFacts>>>;

/** Whether the row already sent its first-failure email (a second soft decline sends none, 07 D136). */
async function paymentFailedSent(tx: Tx, requestId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: emailLog.id })
    .from(emailLog)
    .where(
      and(
        eq(emailLog.entityId, requestId),
        eq(emailLog.template, "renewal-payment-failed"),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * A failure that tells the buyer (07 D123, D136): `write` in one transaction and, when it moved the row (and, with
 * `once`, the row sent none yet), `renewal-payment-failed/<id>/<attempt>` with Pay now queued in it. `outcome`, or
 * `skipped` when the row had moved on.
 */
async function failWithEmail<O extends RenewalChargeOutcome>(
  row: ChargeRow,
  attempt: number,
  ctx: RenewalRunContext | undefined,
  outcome: O,
  write: (tx: Tx) => Promise<boolean>,
  { once = false }: { once?: boolean } = {},
): Promise<O | "skipped"> {
  const emailLogId = await db.transaction(async (tx) => {
    if (!(await write(tx))) return undefined;
    if (once && (await paymentFailedSent(tx, row.id))) return null;
    return queueEmail(tx, {
      template: "renewal-payment-failed",
      entityType: "license_request",
      entityId: row.id,
      idempotencyKey: `renewal-payment-failed/${row.id}/${attempt}`,
      to: row.buyerEmail,
      subject: renewalPaymentFailedSubject(),
    });
  });
  if (emailLogId === undefined) return "skipped";
  collectEmail(ctx, emailLogId);
  return outcome;
}

/**
 * A guard that skips silently (03 T17): its code recorded, no claim, no email. Payouts not active moves the next attempt
 * by nextRenewalAttemptAt (an hour later before the cutoff, else none; no attempt is used); the others clear it (turning
 * auto-renewal off, Revoke and Disable close those rows, and the deadline cancels any left), so a row that never
 * becomes chargeable leaves the due list instead of taking its batch every run.
 */
async function skipSilently(
  row: ChargeRow,
  code: SilentGuardCode,
): Promise<"skipped"> {
  const next =
    code === "payouts_not_active"
      ? nextRenewalAttemptAt({
          endsAt: row.expiresAt,
          now: new Date(),
          attempts: row.stripeAttempt,
        })
      : null;
  await db
    .update(licenseRequest)
    .set({ renewalLastDeclineCode: code, renewalNextAttemptAt: next })
    .where(
      and(
        eq(licenseRequest.id, row.id),
        eq(licenseRequest.status, "renewal_pending"),
        CLAIM_FREE,
      ),
    );
  return "skipped";
}

/**
 * A guard that needs the buyer (07 D120, D135, D136): with no claim, one conditional UPDATE stops off-session tries
 * (renewal_buyer_action_at, the code, no next attempt; no attempt is used, 03 T17) and queues renewal-payment-failed.
 */
function needsBuyer(
  row: ChargeRow,
  code: BuyerGuardCode,
  ctx: RenewalRunContext | undefined,
) {
  return failWithEmail(
    row,
    row.stripeAttempt,
    ctx,
    "needs_buyer",
    async (tx) => {
      const [moved] = await tx
        .update(licenseRequest)
        .set({
          renewalBuyerActionAt: sql`now()`,
          renewalLastDeclineCode: code,
          renewalNextAttemptAt: null,
        })
        .where(
          and(
            eq(licenseRequest.id, row.id),
            eq(licenseRequest.status, "renewal_pending"),
            isNull(licenseRequest.renewalBuyerActionAt),
            CLAIM_FREE,
          ),
        )
        .returning({ id: licenseRequest.id });
      return moved !== undefined;
    },
  );
}

/** The notice guard's evidence (07 D135): the renewed term's sent reminders, or a price_accepted consent for the amount. */
async function passesNoticeGuard(row: ChargeRow): Promise<boolean> {
  const [reminders, accepted] = await Promise.all([
    db
      .select({ sentAt: emailLog.sentAt })
      .from(emailLog)
      .where(
        and(
          eq(emailLog.entityType, "license"),
          eq(emailLog.entityId, row.renewsLicenseId),
          eq(emailLog.template, "renewal-reminder"),
          eq(emailLog.status, "sent"),
        ),
      ),
    db
      .select({ id: renewalConsent.id })
      .from(renewalConsent)
      .where(
        and(
          eq(renewalConsent.renewalPlanId, row.planId),
          eq(renewalConsent.kind, "price_accepted"),
          eq(renewalConsent.shownAmountTotalCents, row.amountTotalCents),
        ),
      )
      .limit(1),
  ]);
  return noticeGuard({
    attemptAt: new Date(),
    reminderSentAts: reminders.flatMap((r) => (r.sentAt ? [r.sentAt] : [])),
    acceptedThisAmount: accepted.length > 0,
  }).ok;
}

/** What one row's charge step did: paid, a soft decline, the buyer's to pay, or nothing this run. */
type RenewalChargeOutcome = "paid" | "retry_later" | "needs_buyer" | "skipped";

/** A payment recorded is `paid`; anything else leaves the row for another path or run. */
const paidOrSkipped = (outcome: RenewalPaidOutcome | null) =>
  outcome === "paid" ? "paid" : "skipped";

/**
 * T17 (03 §5.1; 07 D120, D134–D136): renewal row `requestId`'s off-session charge at its locked amount, in this order:
 * the double-payment guard (a stored recovery session expired, a complete one adopted); a row waiting on a processing
 * payment, its look (lookAtPayment: no guard, never a charge); the guards (auto-renewal, revoked term, disabled video,
 * payouts → skip silently; no card or one awaiting reconfirmation → the buyer; the notice guard → the d7 reminder now
 * and the buyer; a new price never blocks it: the row was locked at the notified price, owner answer Q-239); the claim;
 * the reconcile (a payment Stripe already has is adopted, a second one flagged); the call; the fenced finish by class.
 * A soft decline gets one more try only before the cutoff and two attempts (nextRenewalAttemptAt); the first failure
 * emails Pay now at once, a second soft decline nothing more. A transient error moves the next attempt the same way, or
 * with none left asks the buyer (owner answer Q-233). Cron only: a page never charges.
 */
export async function attemptRenewalCharge(
  requestId: string,
  ctx?: RenewalRunContext,
): Promise<RenewalChargeOutcome> {
  const row = await chargeFacts(requestId);
  if (row?.status !== "renewal_pending" || row.origin !== "auto_renewal") {
    return "skipped";
  }
  if (row.sessionId) {
    const stored = await retireStoredSession(row, row.sessionId, RENEWALS, {
      ctx,
    });
    if (stored.kind === "failed") return "skipped";
    if (stored.kind === "paid") return paidOrSkipped(stored.outcome);
  }
  if (row.lastDeclineCode === PAYMENT_PROCESSING_CODE) {
    return lookAtPayment(row, ctx);
  }
  if (!row.planAutoRenew) return skipSilently(row, "auto_renew_off");
  if (row.termRevokedAt) return skipSilently(row, "license_revoked");
  if (row.videoStatus === "disabled") {
    return skipSilently(row, "video_disabled");
  }
  let payouts: string;
  try {
    payouts = await refreshPayoutsStatus(row.creatorId, { maxAgeMs: 600_000 });
  } catch (error) {
    // A read that failed is no proof the creator can't be paid: no code, this run only.
    logEvent("warn", "renewals.payouts_read_failed", {
      requestId,
      error: errorName(error),
    });
    return "skipped";
  }
  if (payouts !== "active") return skipSilently(row, "payouts_not_active");
  const { customerId, paymentMethodId } = row;
  if (!customerId || !paymentMethodId) {
    return needsBuyer(row, "no_saved_card", ctx);
  }
  if (row.cardReconfirmRequiredAt) {
    return needsBuyer(row, "card_reconfirm_required", ctx);
  }
  if (!(await passesNoticeGuard(row))) {
    await queueRenewalReminder(
      {
        licenseId: row.renewsLicenseId,
        slot: "d7",
        to: row.buyerEmail,
        mode: renewalReminderMode({
          autoRenew: true,
          cardReconfirmRequired: false,
        }),
        endsAt: row.termEndsAt,
        extensions: row.termExtensions,
      },
      ctx,
    );
    return needsBuyer(row, "notice_guard", ctx);
  }
  const claimed = await claimRenewalAction(row, "renewal_charge");
  if (!claimed) return "skipped";
  return chargeClaimed(row, { customerId, paymentMethodId }, claimed, ctx);
}

/**
 * A payment Stripe is still processing for the row (owner answer Q-272): no second PaymentIntent beside it and no email.
 * The claim is released with the row marked waiting on it (PAYMENT_PROCESSING_CODE: no Pay now) and looked at again an
 * hour later, only before the cutoff; the webhook records a success, or settles a failure, sooner. The deadline fails a
 * row still waiting (07 D120).
 */
async function waitForPayment(
  row: ChargeRow,
  fence: RenewalFence,
): Promise<"skipped"> {
  logEvent("info", "renewals.payment_processing", { requestId: row.id });
  await releaseRenewalClaim(db, row.id, fence, {
    renewalLastDeclineCode: PAYMENT_PROCESSING_CODE,
    renewalNextAttemptAt: nextRenewalLookAt({
      endsAt: row.expiresAt,
      now: new Date(),
    }),
  });
  return "skipped";
}

/**
 * The processing payment a row waited on, failed (owner answer Q-272): its decline (the newest payment Stripe lists, as
 * a look never charges) as a synchronous charge would have answered it.
 */
function failedPaymentResult(
  found: readonly RenewalPayment[],
): RenewalChargeFailure {
  const payment = found.at(-1);
  return declinedCharge(
    payment?.failure ?? { code: null, declineCode: null, adviceCode: null },
    payment?.paymentIntentId ?? null,
  );
}

/** The off-session charge (step 5), audited `renewal.charge_attempted`. */
async function chargeOffSession(
  row: ChargeRow,
  card: { customerId: string; paymentMethodId: string },
  attempt: number,
): Promise<RenewalChargeResult> {
  const result = await chargeRenewal(
    row.currency,
    {
      requestId: row.id,
      renewsLicenseId: row.renewsLicenseId,
      ...card,
      amountCents: row.amountTotalCents,
    },
    attempt,
  );
  await writeAudit(db, RENEWALS, {
    action: "renewal.charge_attempted",
    entityType: "license_request",
    entityId: row.id,
    data: {
      attempt,
      kind: result.ok ? "ok" : result.kind,
      code: result.ok ? null : (result.declineCode ?? result.code),
    },
  });
  return result;
}

/**
 * Steps 4–6 under the claim: reconcile, call, fenced finish. A claim on a row waiting on a processing payment (the
 * claim's snapshot is PAYMENT_PROCESSING_CODE) is a look and never charges: that payment failed, and its decline
 * finishes the row as a synchronous one would. A look's claim counts toward 07 D136's two attempts, so a processing
 * payment is never followed by a third PaymentIntent.
 */
async function chargeClaimed(
  row: ChargeRow,
  card: { customerId: string; paymentMethodId: string },
  claimed: ClaimedRenewal,
  ctx: RenewalRunContext | undefined,
): Promise<RenewalChargeOutcome> {
  const { fence } = claimed;
  let found: RenewalPayment[] | "customer_missing";
  try {
    found = await listRenewalPayments({ ...row, customerId: card.customerId });
    const adopted =
      found === "customer_missing"
        ? null
        : await settleFoundPayments(row, found, RENEWALS, { fence, ctx });
    if (adopted === "processing") return waitForPayment(row, fence);
    if (adopted) return paidOrSkipped(adopted);
  } catch (error) {
    logEvent("warn", "renewals.reconcile_failed", {
      requestId: row.id,
      error: errorName(error),
    });
    await releaseRenewalClaim(db, row.id, fence);
    return "skipped";
  }
  if (found === "customer_missing") return startFresh(row, claimed, ctx);
  const result =
    claimed.lastDeclineCode === PAYMENT_PROCESSING_CODE
      ? failedPaymentResult(found)
      : await chargeOffSession(row, card, claimed.stripeAttempt);
  if (!result.ok && result.code === CUSTOMER_MISSING_CODE) {
    await forgetMissingCustomer({
      planId: row.planId,
      customerId: card.customerId,
      step: "charge",
    });
    return startFresh(row, claimed, ctx);
  }
  return finishCharge(row, claimed, result, ctx);
}

/**
 * Stripe no longer has the chain's Customer, and the plan forgot it (owner answer Q-284): the row waits on the buyer as
 * one with no saved card does, with Pay now, whose Checkout collects a card under a new one.
 */
function startFresh(
  row: ChargeRow,
  claimed: ClaimedRenewal,
  ctx: RenewalRunContext | undefined,
): Promise<RenewalChargeOutcome> {
  return finishCharge(
    row,
    claimed,
    chargeFailure("needs_new_card", "no_saved_card" satisfies BuyerGuardCode),
    ctx,
  );
}

/**
 * A look at the payment row `row` waits on (PAYMENT_PROCESSING_CODE; owner answer Q-272), before the charge's guards: it
 * never charges, so none applies, and a guard's code would erase the marker. The claim's snapshot decides: a row a look
 * or the webhook finished first is released, as a claim on any other code would be a charge. A marked row was charged
 * with its plan's card, so it has one.
 */
async function lookAtPayment(
  row: ChargeRow,
  ctx: RenewalRunContext | undefined,
): Promise<RenewalChargeOutcome> {
  const { customerId, paymentMethodId } = row;
  if (!customerId || !paymentMethodId) return "skipped";
  const claimed = await claimRenewalAction(row, "renewal_charge");
  if (!claimed) return "skipped";
  if (claimed.lastDeclineCode !== PAYMENT_PROCESSING_CODE) {
    await releaseRenewalClaim(db, row.id, claimed.fence);
    return "skipped";
  }
  return chargeClaimed(row, { customerId, paymentMethodId }, claimed, ctx);
}

/**
 * Step 6, the fenced finish by the charge's class (07 D136): a success recorded; a soft decline one more try before the
 * cutoff and two attempts, its first Pay now emailed once; a transient error the same, or a processing payment waited
 * on; a decline that needs the buyer, Pay now at once.
 */
async function finishCharge(
  row: ChargeRow,
  claimed: ClaimedRenewal,
  result: RenewalChargeResult,
  ctx: RenewalRunContext | undefined,
): Promise<RenewalChargeOutcome> {
  const { fence, stripeAttempt: attempt } = claimed;
  if (result.ok) {
    const adopted = await adoptRenewalPayment(
      row,
      result.paymentIntentId,
      RENEWALS,
      { fence, ctx },
    );
    // Stripe doesn't report it succeeded yet: the next run's reconcile reads it again.
    if (!adopted) await releaseRenewalClaim(db, row.id, fence);
    return paidOrSkipped(adopted);
  }
  const now = new Date();
  const next = nextRenewalAttemptAt({
    endsAt: row.expiresAt,
    now,
    attempts: attempt,
  });
  const release =
    (patch: Parameters<typeof releaseRenewalClaim>[3]) => (tx: Tx) =>
      releaseRenewalClaim(tx, row.id, fence, patch);
  switch (result.kind) {
    case "retry_later":
      return failWithEmail(
        row,
        attempt,
        ctx,
        "retry_later",
        release({
          renewalLastDeclineCode:
            result.declineCode ?? result.code ?? "card_declined",
          renewalNextAttemptAt: next,
        }),
        { once: true },
      );
    case "transient":
      // Stripe made the PaymentIntent and is still processing it: never a second one, and no Pay now (Q-272).
      if (result.paymentIntentId !== null) return waitForPayment(row, fence);
      if (next !== null) {
        await releaseRenewalClaim(db, row.id, fence, {
          renewalNextAttemptAt: next,
        });
        return "skipped";
      }
      return failWithEmail(
        row,
        attempt,
        ctx,
        "retry_later",
        release({
          renewalLastDeclineCode: TRANSIENT_CODE,
          renewalNextAttemptAt: null,
        }),
        { once: true },
      );
    case "needs_authentication":
    case "needs_new_card":
      return failWithEmail(
        row,
        attempt,
        ctx,
        "needs_buyer",
        release({
          renewalBuyerActionAt: now,
          renewalLastDeclineCode: buyerDeclineCode(
            result.kind,
            result.declineCode ?? result.code,
          ),
          renewalNextAttemptAt: null,
        }),
      );
  }
}

/**
 * The webhook's payment_intent.payment_failed for a renewal row waiting on a processing payment (owner answer Q-272;
 * 07 D136): the look the next run would take (lookAtPayment), now, its Pay now and renewal-payment-failed sent after the
 * response; a row no longer waiting is left as it is. Past the cutoff the claim is refused: the deadline closes the row.
 */
export async function settleFailedRenewalPayment(
  requestId: string,
): Promise<void> {
  const row = await chargeFacts(requestId);
  if (
    row?.status !== "renewal_pending" ||
    row.lastDeclineCode !== PAYMENT_PROCESSING_CODE
  ) {
    return;
  }
  const ctx = newRenewalRunContext();
  await lookAtPayment(row, ctx);
  runEffects(ctx.emailIds.map((emailLogId) => ({ kind: "email", emailLogId })));
}

/**
 * The cron's charge step (07 D124, D134): due automatic rows (`renewal_next_attempt_at` reached, before the cutoff, not
 * waiting on the buyer, no live claim; with or without a stored session, which the guard expires first), one at a time,
 * at most `limit`, none started past `stopAt`. `charged` counts the paid ones, `chargeFailures` the failed or the
 * buyer's. Cron only (runRenewalStepsForPlan never calls it).
 */
export async function attemptDueRenewalCharges(
  opts: { limit: number; stopAt?: number },
  ctx?: RenewalRunContext,
): Promise<{ charged: number; chargeFailures: number }> {
  const due = await db
    .select({ id: licenseRequest.id })
    .from(licenseRequest)
    .where(
      and(
        eq(licenseRequest.status, "renewal_pending"),
        eq(licenseRequest.origin, "auto_renewal"),
        lte(licenseRequest.renewalNextAttemptAt, sql`now()`),
        BEFORE_CUTOFF,
        isNull(licenseRequest.renewalBuyerActionAt),
        CLAIM_FREE,
      ),
    )
    .orderBy(asc(licenseRequest.renewalNextAttemptAt))
    .limit(opts.limit);
  let charged = 0;
  let chargeFailures = 0;
  for (const { id } of due) {
    if (opts.stopAt !== undefined && Date.now() >= opts.stopAt) break;
    try {
      const outcome = await attemptRenewalCharge(id, ctx);
      if (outcome === "paid") charged += 1;
      else if (outcome !== "skipped") chargeFailures += 1;
    } catch (error) {
      logEvent("error", "renewals.charge_failed", {
        requestId: id,
        error: errorName(error),
      });
    }
  }
  return { charged, chargeFailures };
}

/** The codes whose rows the deadline cancels instead of failing (T19's backstop behind the turn-off, Revoke and Disable). */
const CANCELED_BY: Record<string, RenewalCanceledReason> = {
  auto_renew_off: "auto_renew_off",
  license_revoked: "license_revoked",
  video_disabled: "video_unavailable",
};

/**
 * Reconcile outcomes the deadline closes the row through anyway: flagged payments, one still processing (Q-272), and a
 * Customer Stripe no longer has (Q-284: nothing to adopt).
 */
const CLOSES_ANYWAY = [
  "late",
  "mismatch",
  "processing",
  "customer_missing",
] as const satisfies readonly (ReconcileOutcome | "customer_missing")[];

/**
 * The deadline (03 T18, T19; 07 D120, D136): every automatic row past its ends_at with no live claim, at most `limit`
 * (one plan with `planId`). First a reconcile (a payment made before the deadline is adopted, never failed; a late or
 * mismatched one flagged) and a stored session expired (a complete one adopted); then a row a guard left for auto-renewal
 * off, a revoked term or a disabled video is canceled (T19); any other fails (T18: renewal_failed with
 * renewalFailedReason, a missed run `not_attempted` and flagged, the plan's auto-renewal off with payment_failed or
 * creator_unavailable). Nothing is claimed or charged here, so nothing is charged at or after the end. Returns how many
 * failed.
 */
export async function failOverdueRenewals(
  opts: { limit: number; planId?: string; stopAt?: number },
  ctx?: RenewalRunContext,
): Promise<number> {
  const overdue = await db
    .select({ id: licenseRequest.id })
    .from(licenseRequest)
    .where(
      and(
        eq(licenseRequest.status, "renewal_pending"),
        eq(licenseRequest.origin, "auto_renewal"),
        lte(licenseRequest.expiresAt, sql`now()`),
        CLAIM_FREE,
        opts.planId ? eq(licenseRequest.renewalPlanId, opts.planId) : undefined,
      ),
    )
    .orderBy(asc(licenseRequest.expiresAt))
    .limit(opts.limit);
  let failed = 0;
  for (const { id } of overdue) {
    if (opts.stopAt !== undefined && Date.now() >= opts.stopAt) break;
    try {
      if (await closeOverdue(id, ctx)) failed += 1;
    } catch (error) {
      logEvent("error", "renewals.deadline_failed", {
        requestId: id,
        error: errorName(error),
      });
    }
  }
  return failed;
}

/**
 * Every buyer's own renewal row (Renew now, Renew for) past its deadline unpaid with no live claim, at most `limit` (one
 * plan with `planId`; 03 T19): a stored session retired first (a complete one adopted), then `renewal_canceled` /
 * `not_paid`. Nothing else changes: no reservation follows (03 §5.6), and a reservation's own end closes its plan
 * (expireRenewalReservations). Returns how many closed.
 */
export async function closeOverdueManualRows(
  opts: { limit: number; planId?: string; stopAt?: number },
  ctx?: RenewalRunContext,
): Promise<number> {
  const overdue = await db
    .select({
      id: licenseRequest.id,
      currency: licenseRequest.currency,
      sessionId: licenseRequest.stripeCheckoutSessionId,
    })
    .from(licenseRequest)
    .where(
      and(
        eq(licenseRequest.status, "renewal_pending"),
        eq(licenseRequest.origin, "manual_renewal"),
        lte(licenseRequest.expiresAt, sql`now()`),
        CLAIM_FREE,
        opts.planId ? eq(licenseRequest.renewalPlanId, opts.planId) : undefined,
      ),
    )
    .orderBy(asc(licenseRequest.expiresAt))
    .limit(opts.limit);
  let closed = 0;
  for (const row of overdue) {
    if (opts.stopAt !== undefined && Date.now() >= opts.stopAt) break;
    try {
      if (row.sessionId) {
        const stored = await retireStoredSession(row, row.sessionId, RENEWALS, {
          ctx,
        });
        if (stored.kind !== "cleared") continue;
      }
      const moved = await db.transaction((tx) =>
        applyTransition(
          tx,
          row.id,
          "renewal_canceled",
          { renewalClosedAt: new Date(), statusReason: "not_paid" },
          RENEWALS,
        ),
      );
      if (moved.changed) closed += 1;
    } catch (error) {
      logEvent("error", "renewals.deadline_failed", {
        requestId: row.id,
        error: errorName(error),
      });
    }
  }
  return closed;
}

/**
 * Whether a deadline read Stripe didn't answer (`step`) leaves the row for the next run: until
 * RENEWAL_DEADLINE_STRIPE_GRACE_HOURS past its deadline, then it fails anyway (owner answer Q-285). Logged every time.
 */
function waitsForStripe(
  row: ChargeRow,
  step: "reconcile" | "session",
  error?: unknown,
): boolean {
  logEvent("warn", "renewals.deadline_stripe_failed", {
    requestId: row.id,
    step,
    error: error === undefined ? null : errorName(error),
  });
  const graceEnds =
    row.expiresAt.getTime() + RENEWAL_DEADLINE_STRIPE_GRACE_HOURS * HOUR_MS;
  return Date.now() < graceEnds;
}

/**
 * One overdue row: adopted, canceled, failed (true) or left for the next run. A late or mismatched payment the reconcile
 * finds is flagged (never a term) and the row still closes, so it doesn't come back every run. A read Stripe doesn't
 * answer leaves it for the next run, a day at most (waitsForStripe): then it fails with code stripe_unreachable.
 */
async function closeOverdue(
  requestId: string,
  ctx: RenewalRunContext | undefined,
): Promise<boolean> {
  const row = await chargeFacts(requestId);
  if (row?.status !== "renewal_pending") return false;
  let unreachable = false;
  try {
    const adopted = await reconcileRenewalPayments(row, RENEWALS, { ctx });
    // A payment still processing at the deadline doesn't hold the row open (Q-272): a late success is flagged.
    if (adopted && !isOneOf(CLOSES_ANYWAY, adopted)) return false;
  } catch (error) {
    if (waitsForStripe(row, "reconcile", error)) return false;
    unreachable = true;
  }
  if (row.sessionId) {
    const stored = await retireStoredSession(row, row.sessionId, RENEWALS, {
      ctx,
    });
    if (stored.kind === "paid") return false;
    if (stored.kind === "failed") {
      if (waitsForStripe(row, "session")) return false;
      unreachable = true;
    }
  }
  const canceled = row.lastDeclineCode
    ? CANCELED_BY[row.lastDeclineCode]
    : undefined;
  const missed = row.stripeAttempt === 0 && row.lastDeclineCode === null;
  const reason = renewalFailedReason({
    lastDeclineCode: row.lastDeclineCode,
    buyerActionAt: row.buyerActionAt,
    stripeAttempt: row.stripeAttempt,
  });
  return db.transaction(async (tx) => {
    // The plan first (07 D110's order: plan, proposals, then the row), as the decline does.
    await tx
      .select({ id: renewalPlan.id })
      .from(renewalPlan)
      .where(eq(renewalPlan.id, row.planId))
      .for("update");
    if (canceled) {
      await applyTransition(
        tx,
        row.id,
        "renewal_canceled",
        { renewalClosedAt: new Date(), statusReason: canceled },
        RENEWALS,
      );
      // The price waited on this renewal (07 D119): nothing left to apply it to.
      await supersedeOpenProposals(tx, row.planId);
      return false;
    }
    const moved = await applyTransition(
      tx,
      row.id,
      "renewal_failed",
      {
        renewalClosedAt: new Date(),
        statusReason: reason,
        ...(missed && { renewalLastDeclineCode: NOT_ATTEMPTED_CODE }),
      },
      RENEWALS,
    );
    if (!moved.changed) return false;
    // A new price waited on this renewal: it didn't happen (a reservation takes this row's locked price, lockedPrice).
    await supersedeOpenProposals(tx, row.planId);
    await turnAutoRenewOff(
      tx,
      row.planId,
      reason === "creator_unavailable"
        ? "creator_unavailable"
        : "payment_failed",
      RENEWALS,
    );
    const code = missed ? NOT_ATTEMPTED_CODE : row.lastDeclineCode;
    const data = {
      reason,
      code: unreachable ? STRIPE_UNREACHABLE_CODE : code,
      attempts: row.stripeAttempt,
    };
    for (const action of ["renewal.failed", "renewal.charge_failed"]) {
      await writeAudit(tx, RENEWALS, {
        action,
        entityType: "license_request",
        entityId: row.id,
        data,
      });
    }
    if (missed) {
      await writeAudit(tx, RENEWALS, {
        action: "renewal.not_attempted",
        entityType: "license_request",
        entityId: row.id,
        data: { planId: row.planId },
      });
    }
    return true;
  });
}
