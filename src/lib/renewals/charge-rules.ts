import type { LicenseRequestOrigin } from "@/lib/domain/values";
import type { RenewalFailedReason } from "@/lib/licensing/transitions";
import { DAY_MS, HOUR_MS, MINUTE_MS } from "@/lib/time";
import {
  RENEWAL_CHARGE_CUTOFF_MINUTES,
  RENEWAL_CHECKOUT_MIN_MINUTES,
  RENEWAL_CHECKOUT_TTL_HOURS,
  RENEWAL_MAX_OFF_SESSION_ATTEMPTS,
  RENEWAL_NOTICE_MAX_DAYS,
  RENEWAL_NOTICE_MIN_DAYS,
} from "./constants";
import {
  classifyRenewalDecline,
  type RenewalDeclineClass,
} from "./decline-codes";

// The renewal charge's pure rules (07 D120, D134–D136; 03 T17, T18). Client-safe: `now` is always passed in, and the
// payment's shape is structural, so src/lib never imports src/server.

/** The guards that skip silently (03 T17): no claim, no email; a later run checks again. */
export const SILENT_GUARD_CODES = [
  "auto_renew_off",
  "license_revoked",
  "video_disabled",
  "payouts_not_active",
  /** P22e's guard for a pending increase, no longer written: a new price never blocks a charge (owner answer Q-239). */
  "price_change_pending",
] as const;
export type SilentGuardCode = (typeof SILENT_GUARD_CODES)[number];

/** The guards that need the buyer (07 D120, D135, D136): off-session tries stop and Pay now is emailed at once. */
export const BUYER_GUARD_CODES = [
  "no_saved_card",
  "card_reconfirm_required",
  "notice_guard",
] as const;
export type BuyerGuardCode = (typeof BUYER_GUARD_CODES)[number];

/** The deadline found a row no attempt or guard ever ran on (07 D136): the buyer did nothing wrong. */
export const NOT_ATTEMPTED_CODE = "not_attempted";
/** A succeeded payment that didn't match the row (owner answer Q-232): flagged, and never charged again. */
export const PAYMENT_MISMATCH_CODE = "payment_mismatch";
/** A transient error with no attempt left before the cutoff (owner answer Q-233): the buyer is asked to pay. */
export const TRANSIENT_CODE = "transient_error";
/**
 * The row waits on a payment Stripe is still processing (owner answer Q-272): no Pay now beside it, and the next claim
 * (a look or the webhook's payment_failed) finishes the row by that payment's decline, never a new charge (07 D136).
 */
export const PAYMENT_PROCESSING_CODE = "payment_processing";
/** The deadline couldn't ask Stripe for a day past it (owner answer Q-285): failed anyway; a later payment is late. */
export const STRIPE_UNREACHABLE_CODE = "stripe_unreachable";

/**
 * Codes that leave the buyer nothing to do: the silent guards, a mismatching payment (Q-232: never charged again) and one
 * still processing (Q-272).
 */
const NO_PAY_NOW_CODES: readonly string[] = [
  ...SILENT_GUARD_CODES,
  PAYMENT_MISMATCH_CODE,
  PAYMENT_PROCESSING_CODE,
];

/**
 * An open renewal row the buyer must pay themselves (payment_needed; 05 §4.10 callout 12, 07 D136): an automatic row
 * waiting on the buyer (needs-action, a guard that needs them), or one whose recorded failure the buyer can fix with Pay
 * now (a soft or unknown decline, Q-233's transient). Never a silent guard or a mismatch.
 */
export function isPaymentNeeded(row: {
  origin: LicenseRequestOrigin;
  renewalBuyerActionAt: Date | string | null;
  renewalLastDeclineCode: string | null;
}): boolean {
  if (row.origin !== "auto_renewal") return false;
  if (row.renewalBuyerActionAt !== null) return true;
  const code = row.renewalLastDeclineCode;
  return code !== null && !NO_PAY_NOW_CODES.includes(code);
}

/**
 * The next off-session attempt after one that failed (07 D136): an hour later, only while that is before the cutoff
 * (ends_at − 30 min) and fewer than RENEWAL_MAX_OFF_SESSION_ATTEMPTS were made; else none. There is no slot list: the
 * charge slot is the first attempt, and a second only comes when a later run falls before the cutoff (on Hobby rarely).
 */
export function nextRenewalAttemptAt(i: {
  endsAt: Date;
  now: Date;
  attempts: number;
}): Date | null {
  if (i.attempts >= RENEWAL_MAX_OFF_SESSION_ATTEMPTS) return null;
  return nextRenewalLookAt(i);
}

/** When a renewal row is looked at again (07 D136): an hour later, only while that is before the cutoff; else never. */
export function nextRenewalLookAt(i: { endsAt: Date; now: Date }): Date | null {
  const next = i.now.getTime() + 60 * MINUTE_MS;
  const cutoff = i.endsAt.getTime() - RENEWAL_CHARGE_CUTOFF_MINUTES * MINUTE_MS;
  return next < cutoff ? new Date(next) : null;
}

/**
 * The notice guard (07 D135, DRAFT): an off-session charge needs a reminder sent between 30 and 7 days before it
 * (inclusive), or the buyer's explicit acceptance of this amount. There is no "wait 7 days" branch: the guard runs at
 * the charge slot, so a deferral could never land before the end.
 *
 * Why a reminder in that window states this exact amount: it postdates the lock, which wrote the row's amount (I37), and
 * only a free extension rewrites it (owner answer Q-240: the row reopened at the new price 45 days before the new
 * charge, so before the window too). A price_accepted consent (none written since owner answer Q-239) passes on its
 * own. For 6-month and 1-year
 * terms the window starts at attemptAt − 30 d ≥ ends_at − 31 d 3 h, after the lock at ends_at − 45 d. A 30-day term has
 * no d30; every reminder of it is sent after its start, which is its lock, and d7 (about 8 days before) is the evidence.
 */
export function noticeGuard(i: {
  attemptAt: Date;
  reminderSentAts: readonly Date[];
  acceptedThisAmount: boolean;
}): { ok: boolean } {
  if (i.acceptedThisAmount) return { ok: true };
  const at = i.attemptAt.getTime();
  const earliest = at - RENEWAL_NOTICE_MAX_DAYS * DAY_MS;
  const latest = at - RENEWAL_NOTICE_MIN_DAYS * DAY_MS;
  return {
    ok: i.reminderSentAts.some(
      (sent) => sent.getTime() >= earliest && sent.getTime() <= latest,
    ),
  };
}

/** renewal-payment-failed's variant, the panel's reason line and a failed row's reason (05 §8; 07 D136). */
export type PaymentFailureVariant =
  | "soft"
  | "needs_authentication"
  | "new_card"
  | "confirm";

/**
 * What a failed renewal row's code asks of the buyer: the notice guard and a late acceptance, to confirm the payment; an
 * authentication or a card awaiting reconfirmation, to confirm with their bank; no saved card or a new-card decline, to
 * pay with another; a decline class (buyerDeclineCode's), what that class asks; anything else (a soft or unknown
 * decline, a transient error, Q-233), the soft variant.
 */
export function paymentFailureVariant(
  code: string | null,
): PaymentFailureVariant {
  switch (code) {
    case "notice_guard":
    case "accepted_after_charge_slot":
      return "confirm";
    case "card_reconfirm_required":
    case "needs_authentication":
      return "needs_authentication";
    case "no_saved_card":
    case "needs_new_card":
      return "new_card";
    case null:
    case TRANSIENT_CODE:
      return "soft";
  }
  switch (
    classifyRenewalDecline({ code, declineCode: code, adviceCode: null })
  ) {
    case "needs_authentication":
      return "needs_authentication";
    case "needs_new_card":
      return "new_card";
    case "retry_later":
      return "soft";
  }
}

/**
 * The code a row waiting on the buyer records for a decline of class `kind` (07 D136): Stripe's `code` when
 * paymentFailureVariant reads it as that class, else the class itself, so the email and the panel ask what the class
 * does (an invalid request's code, a soft decline code with the issuer's do_not_try_again advice).
 */
export function buyerDeclineCode(
  kind: Exclude<RenewalDeclineClass, "retry_later">,
  code: string | null,
): string {
  return code !== null &&
    paymentFailureVariant(code) === paymentFailureVariant(kind)
    ? code
    : kind;
}

/**
 * A renewal_failed row's status_reason (03 T18; 07 D117): creator_unavailable when the payouts guard blocked every
 * attempt; for a row that waited on the buyer, its variant's (the confirm variant counts as payment_failed, 03 §5.6);
 * else payment_failed (a missed run, a soft decline, a transient error, a mismatch).
 */
export function renewalFailedReason(i: {
  lastDeclineCode: string | null;
  buyerActionAt: Date | null;
  stripeAttempt: number;
}): RenewalFailedReason {
  const code = i.lastDeclineCode;
  if (i.stripeAttempt === 0 && code === "payouts_not_active") {
    return "creator_unavailable";
  }
  if (i.buyerActionAt === null || code === null) return "payment_failed";
  switch (paymentFailureVariant(code)) {
    case "confirm":
      return "payment_failed";
    case "needs_authentication":
      return "needs_authentication";
    default:
      return "needs_new_card";
  }
}

/**
 * A recovery Checkout's expiry: min(now + 24 h, the deadline), or null when that is under now + 30 min (Stripe's minimum;
 * Pay now closes then, 07 D136).
 */
export function renewalCheckoutExpiresAt(
  now: Date,
  deadline: Date,
): Date | null {
  const at = Math.min(
    now.getTime() + RENEWAL_CHECKOUT_TTL_HOURS * HOUR_MS,
    deadline.getTime(),
  );
  return at < now.getTime() + RENEWAL_CHECKOUT_MIN_MINUTES * MINUTE_MS
    ? null
    : new Date(at);
}
