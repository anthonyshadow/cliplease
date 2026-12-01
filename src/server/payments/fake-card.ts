import "server-only";
import type { Currency, LicenseRequestOrigin } from "@/lib/domain/values";
import type { Authorization } from "./driver";
import { transferGroupFor } from "./keys";

// The fake driver's saved card (07 D35, D115) and its renewal payments (P22e): derived from the request row, never
// stored. Pure, so the unit tests cover them without a database; the scripted double builds its renewal payments here too.

/** The fake's card: a Visa ending 4242 that expires 12/2030. */
export const FAKE_CARD = {
  brand: "visa",
  last4: "4242",
  expMonth: 12,
  expYear: 2030,
} as const;

export type SavedCardFields = Pick<
  Authorization,
  "customerId" | "paymentMethodId" | "setupFutureUsage" | "card"
>;

/** What no saved card looks like: every row that didn't opt in. */
export const NO_SAVED_CARD: SavedCardFields = {
  customerId: null,
  paymentMethodId: null,
  setupFutureUsage: null,
  card: null,
};

/**
 * An opted-in checkout row's saved card: the chain's Customer `cus_fake_<firstRequestId>` (a checkout row is its own
 * first request; renewal rows are P22e's), `pm_fake_<requestId>`, saved off-session, a Visa ending 4242 that expires
 * 12/2030. Every other row has none.
 */
export function savedCardOf(row: {
  id: string;
  origin: LicenseRequestOrigin;
  autoRenewOptIn: boolean;
}): SavedCardFields {
  if (row.origin !== "checkout" || !row.autoRenewOptIn) return NO_SAVED_CARD;
  return {
    customerId: `cus_fake_${row.id}`,
    paymentMethodId: `pm_fake_${row.id}`,
    setupFutureUsage: "off_session",
    card: FAKE_CARD,
  };
}

/**
 * A renewal row's PaymentIntent as Stripe reports it (02 §5.8 "Renewal parity"): succeeded, captured automatically, a
 * platform charge on this currency's account (no destination, no application fee) with the row's metadata and transfer
 * group, paid at `paidAt` with the fake's card.
 */
export function renewalPaymentOf(i: {
  paymentIntentId: string;
  chargeId: string;
  requestId: string;
  amountCents: number;
  currency: Currency;
  paidAt: Date;
  customerId: string | null;
  paymentMethodId: string | null;
  setupFutureUsage: "off_session" | null;
}): Authorization {
  return {
    paymentIntentId: i.paymentIntentId,
    status: "succeeded",
    amountCents: i.amountCents,
    currency: i.currency,
    applicationFeeCents: null,
    destination: null,
    transferGroup: transferGroupFor(i.requestId),
    onBehalfOf: null,
    chargeId: i.chargeId,
    riskLevel: "normal",
    amountRefundedCents: 0,
    refundId: null,
    captureMethod: "automatic",
    metadataRequestId: i.requestId,
    authorizedAt: i.paidAt,
    captureBefore: null,
    requestId: i.requestId,
    customerId: i.customerId,
    paymentMethodId: i.paymentMethodId,
    setupFutureUsage: i.setupFutureUsage,
    card: FAKE_CARD,
  };
}
