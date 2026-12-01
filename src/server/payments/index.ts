import "server-only";
import type { Currency } from "@/lib/domain/values";
import { errorName } from "../log";
import {
  type Authorization,
  type ChargeRenewalInput,
  type CreateCheckoutInput,
  type CreateRenewalCheckoutInput,
  type MoneyCallFailure,
  type RenewalChargeResult,
  type RenewalPayment,
  type StripeCallOutcome,
  settled,
} from "./driver";
import {
  type CancelReason,
  cancelKey,
  captureKey,
  checkoutExpireKey,
  pmDetachKey,
  refundKey,
  renewalChargeKey,
  renewalCheckoutKey,
  stripeCancelReason,
  transferKey,
  transferReversalKey,
} from "./keys";
import { paymentsDriver } from "./registry";

// The domain's payment calls (02 §5.8, 07 §8.2, D95): the currency comes first and picks that platform account's driver;
// callers pass license_request.currency. Never called inside db.transaction (07 D24): claim and commit, then call.
// capture, cancel, transfer, refund and reverseTransfer never throw: a thrown call or a timeout comes back as a transient
// failure, and the caller reads what really happened (reconcileFromStripe, findTransfers, getAuthorization; 07 D25, D75,
// D86). A configuration error (a currency not enabled) still throws.

export { type CancelReason, transferGroupFor } from "./keys";

/** A Checkout Session for a request (a platform charge, no destination, 07 D74). */
export async function createCheckout(
  currency: Currency,
  i: CreateCheckoutInput,
): Promise<{ sessionId: string; url: string }> {
  return paymentsDriver(currency).createCheckout(i);
}

/** A session as Stripe has it now (the resubmit's URL, P16b's return path). */
export async function retrieveCheckout(currency: Currency, sessionId: string) {
  return paymentsDriver(currency).retrieveCheckout(sessionId);
}

export async function getAuthorization(
  currency: Currency,
  paymentIntentId: string,
): Promise<Authorization> {
  return paymentsDriver(currency).getAuthorization(paymentIntentId);
}

/**
 * Detaches a saved card (07 D115, D125) with its one key, `pm-detach:<id>`; never throws (a throw is a transient
 * failure). Best effort, after commit: the caller audits a failure, never changes a status.
 */
export async function detachPaymentMethod(
  currency: Currency,
  paymentMethodId: string,
): Promise<StripeCallOutcome> {
  const driver = paymentsDriver(currency);
  return settled(() =>
    driver.detachPaymentMethod(paymentMethodId, pmDetachKey(paymentMethodId)),
  );
}

/** Captures the hold; `attempt` is the request's stripe_attempt of this claim. */
export async function capture(
  currency: Currency,
  requestId: string,
  paymentIntentId: string,
  attempt: number,
): Promise<StripeCallOutcome> {
  const driver = paymentsDriver(currency);
  return settled(() =>
    driver.capture(paymentIntentId, captureKey(requestId, attempt)),
  );
}

/** Releases the hold; a decline tells Stripe the customer asked, every other reason that it was abandoned. */
export async function cancel(
  currency: Currency,
  requestId: string,
  paymentIntentId: string,
  reason: CancelReason,
  attempt: number,
): Promise<StripeCallOutcome> {
  const driver = paymentsDriver(currency);
  return settled(() =>
    driver.cancel(
      paymentIntentId,
      stripeCancelReason(reason),
      cancelKey(requestId, reason, attempt),
    ),
  );
}

/**
 * Pays the creator their share of `chargeId` (07 D74, D75): `attempt` is the money_movement row's attempt of this claim,
 * so a new claim gets a new key. The caller has reconciled with findTransfers first.
 */
export async function transfer(
  currency: Currency,
  requestId: string,
  chargeId: string,
  destinationAccountId: string,
  amountCents: number,
  attempt: number,
): Promise<{ ok: true; transferId: string } | MoneyCallFailure> {
  const driver = paymentsDriver(currency);
  return settled(() =>
    driver.createTransfer({
      requestId,
      chargeId,
      destinationAccountId,
      amountCents,
      idempotencyKey: transferKey(requestId, attempt),
    }),
  );
}

/** The request's transfers on that currency's account (at most one per transfer_group, 07 D75). Throws when unreadable. */
export async function findTransfers(currency: Currency, requestId: string) {
  return paymentsDriver(currency).findTransfers(requestId);
}

/**
 * Refunds the buyer in full (07 D86): `attempt` is the buyer_refund row's attempt of this claim, so a new claim gets a new
 * key. The caller has reconciled with getAuthorization first.
 */
export async function refund(
  currency: Currency,
  requestId: string,
  paymentIntentId: string,
  attempt: number,
): Promise<
  | { ok: true; refundId: string; status: "succeeded" | "pending" }
  | MoneyCallFailure
> {
  const driver = paymentsDriver(currency);
  return settled(() =>
    driver.refund({
      requestId,
      paymentIntentId,
      idempotencyKey: refundKey(requestId, attempt),
    }),
  );
}

/**
 * Takes the creator's transfer back in full (07 D86): `attempt` is the transfer_reversal row's attempt of this claim. The
 * caller has reconciled with findTransfers first.
 */
export async function reverseTransfer(
  currency: Currency,
  requestId: string,
  transferId: string,
  attempt: number,
): Promise<{ ok: true; reversalId: string } | MoneyCallFailure> {
  const driver = paymentsDriver(currency);
  return settled(() =>
    driver.reverseTransfer({
      requestId,
      transferId,
      idempotencyKey: transferReversalKey(requestId, attempt),
    }),
  );
}

// Renewals (07 D120, D125): currency = the renewal row's (the plan's); never inside db.transaction.

/**
 * The off-session charge of renewal row `requestId` at `amountCents` (its locked amount, I37), key
 * `renewal-charge:<id>:<attempt>`. Never throws: a throw is a transient failure (the next claim reconciles first).
 */
export async function chargeRenewal(
  currency: Currency,
  i: Omit<ChargeRenewalInput, "idempotencyKey">,
  attempt: number,
): Promise<RenewalChargeResult> {
  try {
    return await paymentsDriver(currency).chargeRenewal({
      ...i,
      idempotencyKey: renewalChargeKey(i.requestId, attempt),
    });
  } catch (error) {
    return {
      ok: false,
      kind: "transient",
      code: errorName(error),
      declineCode: null,
      adviceCode: null,
      paymentIntentId: null,
    };
  }
}

/** The Customer's payments for renewal row `requestId`: the reconcile before a charge and at the deadline. Throws. */
export async function findRenewalPayments(
  currency: Currency,
  customerId: string,
  requestId: string,
): Promise<RenewalPayment[]> {
  return paymentsDriver(currency).findRenewalPayments({
    customerId,
    requestId,
  });
}

/** The renewal row's buyer-present Checkout, key `renewal-checkout:<id>:<attempt>`. Throws. */
export async function createRenewalCheckout(
  currency: Currency,
  i: Omit<CreateRenewalCheckoutInput, "idempotencyKey">,
  attempt: number,
): Promise<{ sessionId: string; url: string }> {
  return paymentsDriver(currency).createRenewalCheckout({
    ...i,
    idempotencyKey: renewalCheckoutKey(i.requestId, attempt),
  });
}

/** Expires a session before another payment can start (the double-payment guard), key `checkout-expire:<id>`. */
export async function expireCheckout(
  currency: Currency,
  sessionId: string,
): Promise<{ ok: true; status: "expired" | "complete" } | MoneyCallFailure> {
  const driver = paymentsDriver(currency);
  return settled(() =>
    driver.expireCheckout(sessionId, checkoutExpireKey(sessionId)),
  );
}
