import type {
  AutoRenewOffReason,
  Currency,
  RenewalPriceDirection,
  RenewalProposalStatus,
} from "@/lib/domain/values";

// The renewal price a chain offers now (02 §5.13; 07 D119, D138). Pure. Every amount is a stored snapshot (the plan's,
// or the proposal's own fee), never recomputed here.

export type RenewalPrice = {
  currency: Currency;
  licensePriceCents: number;
  platformFeeCents: number;
  totalCents: number;
};

/** The plan's agreed renewal price (renewal_plan). */
export type RenewalPlanPrice = {
  currency: Currency;
  renewalLicensePriceCents: number;
  renewalPlatformFeeCents: number;
  renewalAmountTotalCents: number;
};

/** A price proposal's answer and new price (renewal_price_proposal). */
export type ProposalPrice = {
  status: RenewalProposalStatus;
  direction: RenewalPriceDirection;
  newLicensePriceCents: number;
  newPlatformFeeCents: number;
  newAmountTotalCents: number;
};

/**
 * The open proposal statuses (07 D138: an unanswered `expired` increase stays open until the term ends); the
 * `renewal_price_proposal_open_uidx` predicate spells the same three in SQL.
 */
export const OPEN_PROPOSAL_STATUSES = [
  "scheduled",
  "pending",
  "expired",
] as const;

/** The reasons a declined or unanswered increase turned auto-renewal off, so its price is the one on offer. */
export const INCREASE_OFF_REASONS: readonly AutoRenewOffReason[] = [
  "price_increase_declined",
  "price_increase_not_answered",
];

/** An increase the buyer can still answer: pending, or unanswered (`expired`) and still open (07 D138). */
export const isOpenIncrease = (
  p: Pick<ProposalPrice, "status" | "direction">,
) =>
  p.direction === "increase" &&
  (p.status === "pending" || p.status === "expired");

/**
 * The renewal price on offer (Renew now, the reservation offer): an open increase (`pending`, or `expired`: unanswered,
 * still open until the term ends, 07 D138); else the latest declined increase when that decline turned auto-renewal off;
 * else the plan's agreed price.
 */
export function currentRenewalPrice(
  plan: RenewalPlanPrice,
  openOrLastIncrease: ProposalPrice | null,
  offReason: AutoRenewOffReason | null,
): RenewalPrice {
  const p = openOrLastIncrease;
  const offered =
    p !== null &&
    (isOpenIncrease(p) ||
      (p.direction === "increase" &&
        p.status === "declined" &&
        offReason !== null &&
        INCREASE_OFF_REASONS.includes(offReason)));
  if (p !== null && offered) {
    return {
      currency: plan.currency,
      licensePriceCents: p.newLicensePriceCents,
      platformFeeCents: p.newPlatformFeeCents,
      totalCents: p.newAmountTotalCents,
    };
  }
  return {
    currency: plan.currency,
    licensePriceCents: plan.renewalLicensePriceCents,
    platformFeeCents: plan.renewalPlatformFeeCents,
    totalCents: plan.renewalAmountTotalCents,
  };
}
