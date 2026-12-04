// The payments seam (02 §5.8, 07 §8.2): one driver per currency, so e2e runs the whole flow without Stripe (ADR-21).
// P05 declares what Phase A uses; the renewal methods, SavedCard, the renewal checkout fields and the
// payment_method.automatically_updated event arrive with P22c and P22e. CREATOR_FIXABLE_TRANSFER_CODES is P19b's, filled
// by P24's spike. P21b adds the ids a reconcile finishes a refund or a reversal with (owner answer Q-206).
import "server-only";
import type { Currency, PayoutsStatus } from "@/lib/domain/values";
import type { RenewalDeclineClass } from "@/lib/renewals/decline-codes";
import { errorName } from "../log";

export type PiStatus =
  | "requires_payment_method"
  | "requires_confirmation"
  | "requires_action"
  | "processing"
  | "requires_capture"
  | "succeeded"
  | "canceled";

/** A saved card's display facts (07 D115): never a number; the card itself lives at Stripe. */
export type SavedCard = {
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
};

export type Authorization = {
  paymentIntentId: string;
  status: PiStatus;
  amountCents: number;
  currency: string;
  applicationFeeCents: number | null; // asserted null under separate charges and transfers (07 D74, D76)
  destination: string | null;
  transferGroup: string | null; // asserted 'license-request:<id>'
  onBehalfOf: string | null;
  chargeId: string | null; // latest_charge: the transfer's source_transaction
  riskLevel:
    | "normal"
    | "elevated"
    | "highest"
    | "not_assessed"
    | "unknown"
    | null;
  amountRefundedCents: number;
  /** The newest refund on the PaymentIntent's charge, or null when none (owner answer Q-206): a reconcile finishes with it. */
  refundId: string | null;
  captureMethod: "manual" | "automatic" | "automatic_async";
  metadataRequestId: string | null;
  authorizedAt: Date | null;
  captureBefore: Date | null;
  requestId: string | null;
  /** The auto-renewal opt-in's saved card (07 D115, D125): the chain's Customer and the card saved for later use. */
  customerId: string | null;
  paymentMethodId: string | null;
  setupFutureUsage: "off_session" | "on_session" | null;
  card: SavedCard | null;
};

/** A Checkout session as retrieveCheckout reads it (02 §5.8). */
export type CheckoutReading = {
  sessionId: string;
  requestId: string | null;
  paymentIntentId: string | null;
  amountTotalCents: number | null;
  currency: string | null;
  status: "open" | "complete" | "expired";
  url: string | null;
  /** When an open session expires (a renewal Checkout is reused only with ≥ 5 min left); P25d maps `expires_at`. */
  expiresAt: Date | null;
};

/** One of a request's transfers as findTransfers lists it (02 §5.8). */
export type FoundTransfer = {
  transferId: string;
  amountCents: number;
  amountReversedCents: number;
  /** The newest reversal of the transfer, or null when none (owner answer Q-206): a reconcile finishes with it. */
  reversalId: string | null;
  destinationAccountId: string;
};

export type StripeCallOutcome =
  | { ok: true }
  | { ok: false; kind: "transient" | "permanent"; code: string };

export type MoneyCallFailure = {
  ok: false;
  kind: "transient" | "permanent";
  code: string;
};

/** A refund's answer (02 §5.8): given back (succeeded, or pending and on its way), or a failure. */
export type RefundResult =
  | { ok: true; refundId: string; status: "succeeded" | "pending" }
  | MoneyCallFailure;

/** A take-back's answer (02 §5.8): Stripe's reversal, or a failure. */
export type ReversalResult =
  | { ok: true; reversalId: string }
  | MoneyCallFailure;

/** A money call's outcome, or a transient failure named after what it threw: Stripe may or may not have acted (07 D25). */
export async function settled<T>(
  call: () => Promise<T | MoneyCallFailure>,
): Promise<T | MoneyCallFailure> {
  try {
    return await call();
  } catch (error) {
    return { ok: false, kind: "transient", code: errorName(error) };
  }
}

/** How long a Checkout Session stays open (07 §2.3; Stripe allows 30 min – 24 h). The request's checkout_expires_at. */
export const CHECKOUT_SESSION_TTL_MINUTES = 60;

export type CreateCheckoutInput = {
  currency: Currency; // = license_request.currency; must equal the driver's currency
  requestId: string;
  buyerToken: string;
  buyerEmail: string;
  licensePriceCents: number;
  platformFeeCents: number;
  licenseLabel: string;
  checkoutExpiresAt: Date;
  /** The auto-renewal opt-in (07 D114): save the card for off-session renewals, with its consent line under the total. */
  saveCardForRenewal: boolean;
  renewalConsentLine: string | null;
};

/** An off-session renewal charge's outcome (02 §5.8; 07 D120, D125): a failure's class, Stripe's codes and its PI. */
export type RenewalChargeResult =
  | { ok: true; paymentIntentId: string; chargeId: string }
  | {
      ok: false;
      /** The decline's class (classifyRenewalDecline), or a call that never got Stripe's answer. */
      kind: RenewalDeclineClass | "transient";
      code: string | null;
      declineCode: string | null;
      adviceCode: string | null;
      paymentIntentId: string | null;
    };

/** A renewal's buyer-present Checkout (recovery, and P22g's manual and reservation purchases; 02 §5.8). */
/** An off-session renewal charge: the row's locked amount on the plan's Customer and card. */
export type ChargeRenewalInput = {
  requestId: string;
  renewsLicenseId: string;
  customerId: string;
  paymentMethodId: string;
  amountCents: number;
  idempotencyKey: string;
};

export type CreateRenewalCheckoutInput = {
  requestId: string;
  renewsLicenseId: string;
  customerId: string | null;
  buyerEmail: string;
  licensePriceCents: number;
  platformFeeCents: number;
  licenseLabel: string;
  /** Save the card for the next off-session renewal (auto-renewal on). */
  saveCard: boolean;
  expiresAt: Date;
  /** Carries the literal `{CHECKOUT_SESSION_ID}`: Stripe substitutes it (the fake does on Pay). */
  successUrl: string;
  cancelUrl: string;
  idempotencyKey: string;
};

/** A renewal payment as Stripe lists it for a Customer (02 §5.8): the reconcile before every charge and at the deadline. */
export type RenewalPayment = {
  paymentIntentId: string;
  status: PiStatus;
  amountCents: number;
  currency: string;
  chargeId: string | null;
};

export type PaymentsEvent = {
  id: string;
  livemode: boolean;
  appUrl: string | null;
} & (
  | {
      type: "checkout.session.completed";
      sessionId: string;
      requestId: string | null;
      paymentIntentId: string | null;
    }
  | {
      type: "checkout.session.expired";
      sessionId: string;
      requestId: string | null;
    }
  | {
      type:
        | "payment_intent.amount_capturable_updated"
        | "payment_intent.succeeded"
        | "payment_intent.canceled"
        | "payment_intent.payment_failed";
      paymentIntentId: string;
      requestId: string | null;
    }
  | {
      /** The network updated a saved card (07 D120): a brand change needs the buyer to confirm the next charge. */
      type: "payment_method.automatically_updated";
      paymentMethodId: string;
      customerId: string | null;
      card: SavedCard;
      previousBrand: string | null;
    }
  | { type: "ignored"; stripeType: string }
);

export interface PaymentsDriver {
  readonly name: "stripe" | "fake";
  /** The platform account this driver talks to (07 D95). */
  readonly currency: Currency;
  /** An individual 18+ account on this currency's platform account (07 D93, D95); the country comes from the currency. */
  createConnectedAccount(c: {
    id: string;
    email: string;
    displayName: string;
  }): Promise<string>;
  /** Lets Stripe debit the creator's bank account for a negative balance (07 D139, OQ-37). */
  enableNegativeBalanceDebits(
    accountId: string,
  ): Promise<{ ok: true } | MoneyCallFailure>;
  /**
   * The account's onboarding link. `returnTo` is a path already checked with returnToUrl (07 D37; owner answer Q-94):
   * where the creator comes back, with `payouts=returned` added; without one, /dashboard/settings?payouts=returned.
   */
  createOnboardingLink(
    accountId: string,
    opts?: { returnTo?: string },
  ): Promise<string>;
  fetchPayoutsStatus(accountId: string): Promise<PayoutsReading>;
  createCheckout(
    i: CreateCheckoutInput,
  ): Promise<{ sessionId: string; url: string }>;
  retrieveCheckout(sessionId: string): Promise<CheckoutReading>;
  getAuthorization(paymentIntentId: string): Promise<Authorization>;
  capture(
    paymentIntentId: string,
    idempotencyKey: string,
  ): Promise<StripeCallOutcome>;
  cancel(
    paymentIntentId: string,
    reason: "requested_by_customer" | "abandoned",
    idempotencyKey: string,
  ): Promise<StripeCallOutcome>;
  createTransfer(i: {
    requestId: string;
    chargeId: string;
    destinationAccountId: string;
    amountCents: number;
    idempotencyKey: string;
  }): Promise<{ ok: true; transferId: string } | MoneyCallFailure>;
  findTransfers(requestId: string): Promise<FoundTransfer[]>;
  refund(i: {
    requestId: string;
    paymentIntentId: string;
    idempotencyKey: string;
  }): Promise<RefundResult>;
  reverseTransfer(i: {
    requestId: string;
    transferId: string;
    idempotencyKey: string;
  }): Promise<ReversalResult>;
  /** Detaches a saved card (07 D115, D125): one already detached is `{ ok: true }`. */
  detachPaymentMethod(
    paymentMethodId: string,
    idempotencyKey: string,
  ): Promise<StripeCallOutcome>;
  /**
   * Renewals (07 D120, D125): platform charges with automatic capture and no destination, fee or on-behalf-of
   * account. The off-session charge of a renewal row's locked amount, on the chain's Customer and saved card.
   */
  chargeRenewal(i: ChargeRenewalInput): Promise<RenewalChargeResult>;
  /** The Customer's PaymentIntents for renewal row `requestId` (its metadata), never `search`. */
  findRenewalPayments(i: {
    customerId: string;
    requestId: string;
  }): Promise<RenewalPayment[]>;
  createRenewalCheckout(
    i: CreateRenewalCheckoutInput,
  ): Promise<{ sessionId: string; url: string }>;
  /** Expires a session; an already complete one answers `complete` (adopted: the double-payment guard). */
  expireCheckout(
    sessionId: string,
    idempotencyKey: string,
  ): Promise<{ ok: true; status: "expired" | "complete" } | MoneyCallFailure>;
  /** Async (07 D107). */
  parseWebhook(rawBody: string, signature: string): Promise<PaymentsEvent>;
}

/**
 * Transfer error codes the creator can fix in their own Stripe account (02 §5.8): the cron retries a failed transfer only
 * for these (owner answer Q-148). P24's spike S5 on the CAD account: a transfer to an account whose stripe_transfers
 * isn't active is refused with this code (invalid_request_error, HTTP 400); finishing onboarding fixes it.
 */
export const CREATOR_FIXABLE_TRANSFER_CODES: readonly string[] = [
  "insufficient_capabilities_for_transfer",
];

/** A payout-status reading (02 §5.8): the status, whether payouts are on, and whether Stripe needs the creator now. */
export type PayoutsReading = {
  status: PayoutsStatus;
  payoutsActive: boolean;
  needsInfo: boolean;
};

/** The fake driver's connected accounts: `acct_fake_<creatorId>`. Stripe has never heard of them (P24 Ask 4). */
export const FAKE_ACCOUNT_PREFIX = "acct_fake_";

/** The connected-account country for each currency's platform account (07 D95). */
export const CURRENCY_ACCOUNT_COUNTRY = {
  cad: "CA",
  usd: "US",
} as const satisfies Record<Currency, "CA" | "US">;

/**
 * Where payout setup comes back to (02 §6.2; owner answer Q-94): `returnTo`, a path already checked with returnToUrl, or
 * Settings, with `payouts=returned` added. Both drivers' onboarding links use it.
 */
export function onboardingReturnUrl(appUrl: string, returnTo?: string): string {
  const back = new URL(returnTo ?? "/dashboard/settings", appUrl);
  back.searchParams.set("payouts", "returned");
  return back.toString();
}
