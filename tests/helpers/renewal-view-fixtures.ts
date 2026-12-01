import type { RenewalView } from "../../src/lib/renewals/display";
import type { RenewalPrice } from "../../src/lib/renewals/price";

// The 1-year worked example's renewal view (P22b; 07 D133, D134) for the unit tests of the renewal copy, the My
// licenses row and /l: an exclusive term from 20 Nov 2026 15:00 UTC to 20 Nov 2027 15:00 UTC, auto-renewal never on,
// agreed at CA$4,725.00 + CA$472.50 = CA$5,197.50. A test states only what it changes.

export const AGREED_PRICE: RenewalPrice = {
  currency: "cad",
  licensePriceCents: 472_500,
  platformFeeCents: 47_250,
  totalCents: 519_750,
};

const STARTS = "2026-11-20T15:00:00.000Z";
const ENDS = "2027-11-20T15:00:00.000Z";

export const renewalView = (over: Partial<RenewalView> = {}): RenewalView => ({
  planId: "11111111-1111-4111-8111-111111111111",
  licenseId: "22222222-2222-4222-8222-222222222222",
  displayState: "auto_renew_off",
  termKey: "y1",
  startsAt: STARTS,
  endsAt: ENDS,
  renewalDate: ENDS,
  lockDate: "2027-10-06T15:00:00.000Z",
  autoRenew: false,
  autoRenewOffReason: null,
  autoRenewChangedAt: null,
  agreedPrice: AGREED_PRICE,
  currentPrice: AGREED_PRICE,
  lockedPrice: null,
  pendingChange: null,
  proposal: null,
  recentDecrease: null,
  reservationEndsAt: null,
  revokedAt: null,
  renewalLastDeclineCode: null,
  renewalNextAttemptAt: null,
  creatorHandle: "maya.films",
  ...over,
});
