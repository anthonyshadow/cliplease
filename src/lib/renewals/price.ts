import type {
  Currency,
  RenewableTermKey,
  RenewalPlanStatus,
  RenewalPriceDirection,
  RenewalProposalStatus,
} from "@/lib/domain/values";
import { computeQuote, platformFeeCents } from "@/lib/pricing/compute-quote";
import {
  BASE_PRICE_MIN_CENTS,
  NON_EXCLUSIVE_BPS,
  PLATFORM_FEE_MIN_CENTS,
} from "@/lib/pricing/presets";
import { DAY_MS } from "@/lib/time";
import { RENEWAL_PRICE_NOTICE_DAYS } from "./constants";
import { earliestEndChargedAtOrAfter, renewalSchedule } from "./schedule";

// The renewal price a chain offers now (02 §5.13; 07 D119, D138) and how a creator's new price applies (owner answers
// Q-239, Q-240: 45 days' notice, opt-out; a short notice extends the term for free). Pure: `now` is always passed in.
// Every stored amount is a snapshot (the plan's, or the proposal's own fee); renewalPriceFor computes a new one.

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

/** A price proposal's answer and direction (renewal_price_proposal). */
export type ProposalPrice = {
  status: RenewalProposalStatus;
  direction: RenewalPriceDirection;
};

/** A price proposal's stored amounts and fee snapshot (renewal_price_proposal). */
export type ProposalAmounts = {
  currency: Currency;
  oldLicensePriceCents: number;
  newLicensePriceCents: number;
  newPlatformFeeCents: number;
  newAmountTotalCents: number;
  platformFeeBps: number;
  platformFeeMinCents: number;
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

/** An increase still open: pending, or unanswered (`expired`, 07 D138; written by nothing since owner answer Q-239). */
export const isOpenIncrease = (p: ProposalPrice) =>
  p.direction === "increase" &&
  (p.status === "pending" || p.status === "expired");

/**
 * The renewal price on offer (Renew now, the reservation offer, the next charge): the plan's, which holds every applied
 * or notified change (owner answer Q-239: an increase is written to the plan when the buyer is told; a declined one
 * stays there, the price a manual renewal pays).
 */
export const planRenewalPrice = (plan: RenewalPlanPrice): RenewalPrice => ({
  currency: plan.currency,
  licensePriceCents: plan.renewalLicensePriceCents,
  platformFeeCents: plan.renewalPlatformFeeCents,
  totalCents: plan.renewalAmountTotalCents,
});

/** A proposal's new price, as it stored it. */
export const proposalNewPrice = (p: ProposalAmounts): RenewalPrice => ({
  currency: p.currency,
  licensePriceCents: p.newLicensePriceCents,
  platformFeeCents: p.newPlatformFeeCents,
  totalCents: p.newAmountTotalCents,
});

/** The price a proposal replaced: its old license price at the proposal's own fee snapshot. */
export const proposalOldPrice = (p: ProposalAmounts): RenewalPrice =>
  renewalPriceFor(
    p.oldLicensePriceCents,
    p.currency,
    p.platformFeeBps,
    p.platformFeeMinCents,
  );

/**
 * A renewal price for license price `licensePriceCents`: the service fee at `feeBps` with its floor (the currency's
 * now, unless a snapshot's is given), then the total.
 */
export function renewalPriceFor(
  licensePriceCents: number,
  currency: Currency,
  feeBps: number,
  feeMinCents: number = PLATFORM_FEE_MIN_CENTS[currency],
): RenewalPrice {
  const fee = platformFeeCents(licensePriceCents, feeBps, feeMinCents);
  return {
    currency,
    licensePriceCents,
    platformFeeCents: fee,
    totalCents: licensePriceCents + fee,
  };
}

/** Why a creator's renewal price can't be used: a part of a dollar, under the minimum, or a total over one payment's. */
export type RenewalPriceInvalid = "not_whole" | "below_min" | "over_max";

/** A renewal price the creator typed (P12's rules): whole dollars, at least the minimum, a total one payment can take. */
export function validateRenewalPrice(
  licensePriceCents: number,
  currency: Currency,
  feeBps: number,
):
  | { ok: true; price: RenewalPrice }
  | { ok: false; reason: RenewalPriceInvalid } {
  if (licensePriceCents < BASE_PRICE_MIN_CENTS[currency]) {
    return { ok: false, reason: "below_min" };
  }
  if (
    !Number.isSafeInteger(licensePriceCents) ||
    licensePriceCents % 100 !== 0
  ) {
    return { ok: false, reason: "not_whole" };
  }
  // The one pricing function (AGENTS §8): the license price at ×1.00 on every factor, its fee and the total's cap.
  const quote = computeQuote({
    currency,
    basePriceCents: licensePriceCents,
    useBps: NON_EXCLUSIVE_BPS,
    termBps: NON_EXCLUSIVE_BPS,
    territoryBps: NON_EXCLUSIVE_BPS,
    exclusiveBps: NON_EXCLUSIVE_BPS,
    platformFeeBps: feeBps,
    platformFeeMinCents: PLATFORM_FEE_MIN_CENTS[currency],
  });
  if (!quote.ok) {
    if (quote.reason === "over_max") return { ok: false, reason: "over_max" };
    throw new Error(
      `validateRenewalPrice: fee settings out of range (${feeBps})`,
    );
  }
  return { ok: true, price: quote.quote };
}

/** Why a new renewal price is refused: the chain is reserved or ended, or the price is the agreed one. */
export type RenewalPriceRefusal = "plan_reserved" | "plan_ended" | "same_price";

/** decideRenewalPriceChange's refusals, before anything is read under a lock: a reserved or ended plan, the same price. */
export function renewalPriceRefusal(i: {
  planStatus: RenewalPlanStatus;
  agreedLicensePriceCents: number;
  nextLicensePriceCents: number;
}): RenewalPriceRefusal | null {
  if (i.planStatus === "reserved") return "plan_reserved";
  if (i.planStatus === "ended") return "plan_ended";
  return i.nextLicensePriceCents === i.agreedLicensePriceCents
    ? "same_price"
    : null;
}

/**
 * Where a free extension from `now` ends (owner answers Q-240, Q-249): the earliest end whose renewal is charged at least
 * 45 days after `now`.
 */
export const freeExtensionEnd = (now: Date): Date =>
  earliestEndChargedAtOrAfter(
    new Date(now.getTime() + RENEWAL_PRICE_NOTICE_DAYS * DAY_MS),
  );

/** How a new renewal price applies (07 D119 rules 1, 3 and 4 for decreases and an off chain; owner answers Q-239, Q-240). */
export type RenewalPriceChange = {
  status: "applied" | "pending" | "scheduled";
  direction: RenewalPriceDirection;
  /**
   * The renewal's price is locked: now ≥ the term's lock (max(start, end − 45 d); a 30-day term is always inside it, 07
   * D133), or its renewal row is open (a free extension reopens it before its moved lock).
   */
  insideLock: boolean;
  /** A pending increase's notice: from now until the renewal it applies to (`respondBy`, the renewal date). */
  windowStartsAt: Date | null;
  respondBy: Date | null;
  /** The term's new end when the renewal was less than 45 days away (the free extension, Q-240); else null. */
  extendTo: Date | null;
  email: "renewal-price-proposed" | "renewal-price-decreased";
};

/**
 * What a new renewal price does to a chain (`agreed`, the plan's license price; `next`, the creator's; `rowOpen`, the
 * term's automatic renewal row is open). Refusals first (renewalPriceRefusal). Then:
 * - auto-renewal off → `applied` at once (it prices a manual renewal), whatever the lock;
 * - a decrease → `applied` at once before the lock, else `scheduled` (from the following term; the locked renewal stays);
 * - an increase → `pending` (open, declinable): the buyer is told now and, doing nothing, renews at it on the renewal date
 *   (`respondBy`). A renewal charged less than 45 days from now (renewalChargeSlot, 3–27 h before the end; owner answer
 *   Q-249) moves to freeExtensionEnd (`extendTo`): the term is extended for free. An open row takes the increase too
 *   (the caller reopens it at the new price).
 */
export function decideRenewalPriceChange(i: {
  planStatus: RenewalPlanStatus;
  autoRenew: boolean;
  agreedLicensePriceCents: number;
  nextLicensePriceCents: number;
  currentTerm: { startsAt: Date; endsAt: Date; termKey: RenewableTermKey };
  rowOpen: boolean;
  now: Date;
}):
  | { ok: false; reason: RenewalPriceRefusal }
  | ({ ok: true } & RenewalPriceChange) {
  const refused = renewalPriceRefusal(i);
  if (refused) return { ok: false, reason: refused };
  const direction =
    i.nextLicensePriceCents > i.agreedLicensePriceCents
      ? "increase"
      : "decrease";
  const { lockAt, dueAt } = renewalSchedule(i.currentTerm);
  const insideLock = i.rowOpen || i.now.getTime() >= lockAt.getTime();
  const base = {
    direction,
    insideLock,
    windowStartsAt: null,
    respondBy: null,
    extendTo: null,
  } as const;
  const email =
    direction === "increase"
      ? "renewal-price-proposed"
      : "renewal-price-decreased";
  if (!i.autoRenew) return { ok: true, ...base, status: "applied", email };
  if (direction === "decrease") {
    return {
      ok: true,
      ...base,
      status: insideLock ? "scheduled" : "applied",
      email,
    };
  }
  const extendTo =
    dueAt.getTime() < i.now.getTime() + RENEWAL_PRICE_NOTICE_DAYS * DAY_MS
      ? freeExtensionEnd(i.now)
      : null;
  return {
    ok: true,
    ...base,
    status: "pending",
    windowStartsAt: i.now,
    respondBy: extendTo ?? i.currentTerm.endsAt,
    extendTo,
    email,
  };
}

/**
 * A renewal row no payment has started on (owner answer Q-236): no attempt, no live claim, no Checkout stored. `null` (no
 * row yet: the lock hasn't opened) counts as unclaimed.
 */
export function isUnclaimedRenewalRow(
  row: {
    stripeAttempt: number;
    paymentAction: string | null;
    stripeCheckoutSessionId: string | null;
  } | null,
): boolean {
  return (
    row === null ||
    (row.stripeAttempt === 0 &&
      row.paymentAction === null &&
      row.stripeCheckoutSessionId === null)
  );
}
