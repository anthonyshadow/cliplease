// How a failed off-session renewal charge is classed (07 D120, D136; research/stripe-renewals.md §2.3). Pure and
// client-safe; P25c's Stripe driver maps its card errors through classifyRenewalDecline.

/** Soft declines: the bank may accept a later try (one more only before the cutoff, 07 D136). */
export const SOFT_DECLINE_CODES = [
  "insufficient_funds",
  "generic_decline",
  "do_not_honor",
  "try_again_later",
  "processing_error",
  "issuer_not_available",
] as const;

/** The bank wants the buyer present (3-D Secure). */
export const AUTHENTICATION_DECLINE_CODES = [
  "authentication_required",
] as const;

/** This card will never be charged again: the buyer pays with another (Visa category 1, Mastercard MAC 03 / 21). */
export const NEW_CARD_DECLINE_CODES = [
  "expired_card",
  "incorrect_number",
  "invalid_number",
  "invalid_expiry_month",
  "invalid_expiry_year",
  "invalid_account",
  "lost_card",
  "stolen_card",
  "pickup_card",
  "restricted_card",
  "card_not_supported",
  "currency_not_supported",
  "new_account_information_available",
  "do_not_try_again",
  "fraudulent",
  "security_violation",
  "merchant_blacklist",
  "revocation_of_authorization",
  "revocation_of_all_authorizations",
  "stop_payment_order",
] as const;

export type RenewalDeclineClass =
  | "needs_authentication"
  | "needs_new_card"
  | "retry_later";

/** A decline's codes as Stripe gives them (a card error, or a PaymentIntent's last_payment_error); none is null. */
export type RenewalDeclineCodes = {
  code: string | null;
  declineCode: string | null;
  adviceCode: string | null;
};

const includes = (list: readonly string[], code: string | null) =>
  code !== null && list.includes(code);

/**
 * A card error's class, checked in this order: authentication first; then an expired card, the issuer's
 * `do_not_try_again` advice or a new-card decline; anything else (soft declines and unknown codes) retries later.
 */
export function classifyRenewalDecline(
  e: RenewalDeclineCodes,
): RenewalDeclineClass {
  if (
    includes(AUTHENTICATION_DECLINE_CODES, e.code) ||
    includes(AUTHENTICATION_DECLINE_CODES, e.declineCode)
  ) {
    return "needs_authentication";
  }
  if (
    e.code === "expired_card" ||
    e.adviceCode === "do_not_try_again" ||
    includes(NEW_CARD_DECLINE_CODES, e.declineCode)
  ) {
    return "needs_new_card";
  }
  return "retry_later";
}
