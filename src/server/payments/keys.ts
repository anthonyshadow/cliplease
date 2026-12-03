import "server-only";

// Stripe idempotency keys and the transfer group (07 §2.4, D74, D95). Pure, so the drivers and the domain wrappers share
// them without an import cycle (index.ts re-exports transferGroupFor and CancelReason). A key never names the currency:
// request ids are unique across platform accounts.

/** Why a PaymentIntent is canceled (02 §5.8). Stripe hears requested_by_customer for a decline, abandoned otherwise. */
export type CancelReason =
  | "decline"
  | "expire"
  | "capture_failed"
  | "amount_mismatch"
  | "hold_too_short"
  | "video_unavailable";

/** A creator's connected account (07 D95): one per creator, whatever retries the creation. */
export function connectAccountKey(creatorId: string): string {
  return `connect-account:${creatorId}`;
}

/**
 * One try at the negative-balance setting (07 D139; owner answer Q-259): a fresh `tryId` makes each try a new request,
 * since Stripe replays a saved failure for 24 h under a repeated key. The SDK's own network retries reuse the try's key.
 */
export function balanceSettingsKey(accountId: string, tryId: string): string {
  return `connect-balance-settings:${accountId}:${tryId}`;
}

/** The Checkout Session for a request: one per request, whatever retries the creation. */
export function checkoutSessionKey(requestId: string): string {
  return `checkout-session:${requestId}`;
}

/** A capture claim: `attempt` is the request's stripe_attempt of that claim, so a new claim gets a new key. */
export function captureKey(requestId: string, attempt: number): string {
  return `pi-capture:${requestId}:${attempt}`;
}

/** A cancel claim, keyed like a capture plus the reason. */
export function cancelKey(
  requestId: string,
  reason: CancelReason,
  attempt: number,
): string {
  return `pi-cancel:${requestId}:${reason}:${attempt}`;
}

/** A creator transfer claim (07 D75): `attempt` is the money_movement row's attempt of that claim. */
export function transferKey(requestId: string, attempt: number): string {
  return `transfer:${requestId}:${attempt}`;
}

/** A revoke's buyer refund claim (07 D86): `attempt` is the buyer_refund row's attempt of that claim. */
export function refundKey(requestId: string, attempt: number): string {
  return `refund:${requestId}:${attempt}`;
}

/** A revoke's take-back of the creator transfer (07 D86): `attempt` is the transfer_reversal row's attempt of that claim. */
export function transferReversalKey(
  requestId: string,
  attempt: number,
): string {
  return `transfer-reversal:${requestId}:${attempt}`;
}

/** A saved card's detach (07 §9.2): one per payment method, whatever retries it. */
export function pmDetachKey(paymentMethodId: string): string {
  return `pm-detach:${paymentMethodId}`;
}

/** A renewal row's off-session charge (07 §9.2): `attempt` is the row's stripe_attempt of this claim. */
export function renewalChargeKey(requestId: string, attempt: number): string {
  return `renewal-charge:${requestId}:${attempt}`;
}

/** A renewal row's buyer-present Checkout (07 §9.2): `attempt` is the row's stripe_attempt of this claim. */
export function renewalCheckoutKey(requestId: string, attempt: number): string {
  return `renewal-checkout:${requestId}:${attempt}`;
}

/** A session's expiry (02 §8.5): one per session, whatever retries it. */
export function checkoutExpireKey(sessionId: string): string {
  return `checkout-expire:${sessionId}`;
}

/** The charge's and the creator transfer's transfer_group (separate charges and transfers, 07 D74). */
export const transferGroupFor = (requestId: string) =>
  `license-request:${requestId}`;

/** Stripe's cancellation_reason for `reason` (ADR-22, 07 D30). */
export const stripeCancelReason = (
  reason: CancelReason,
): "requested_by_customer" | "abandoned" =>
  reason === "decline" ? "requested_by_customer" : "abandoned";
