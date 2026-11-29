import "server-only";
import type { LicenseRequestOrigin } from "@/lib/domain/values";
import type { Authorization } from "./driver";

// The fake driver's saved card (07 D35, D115): derived from the request row, never stored. Pure, so the unit tests cover
// both shapes without a database.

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
    card: { brand: "visa", last4: "4242", expMonth: 12, expYear: 2030 },
  };
}
