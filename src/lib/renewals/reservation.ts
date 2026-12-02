import {
  type AutoRenewOffReason,
  isOneOf,
  type RenewableTermKey,
} from "@/lib/domain/values";
import { computeEndsAt } from "@/lib/licensing/ends-at";
import { renewalCheckoutExpiresAt } from "./charge-rules";

// Who gets the 30-day renewal reservation, when a buyer can renew themselves, and a new term's dates (02 §5.13; 03 §5.6, §5.8;
// 07 D121, D122, D133, D134; docs/08 §5, §7; owner answers OQ-47 and Q-242). Pure and client-safe: `now` is passed in.

/**
 * The off reasons a reservation follows: auto-renewal was on and the renewal didn't happen for a reason the buyer didn't
 * choose (OQ-47; Q-242: declining a higher price is the buyer's own choice, like turning auto-renewal off).
 */
export const RESERVATION_ELIGIBLE_OFF_REASONS = [
  "payment_failed",
  "creator_unavailable",
] as const satisfies readonly AutoRenewOffReason[];

/** A reservation's reason: also the plan's off reason while it holds (07 D122). */
export type ReservationEligibleOffReason =
  (typeof RESERVATION_ELIGIBLE_OFF_REASONS)[number];

/** The off reasons that end the chain: its buyer can't renew it themselves (a video no longer available, a revoked license). */
export const CHAIN_ENDING_OFF_REASONS = [
  "video_unavailable",
  "license_revoked",
] as const satisfies readonly AutoRenewOffReason[];

/**
 * The reservation an ended term gets, or null (03 §5.6): auto-renewal still on → `payment_failed` (the renewal never ran);
 * `payment_failed` and `creator_unavailable` as they are; the buyer's own choices (turned off, declined a new price, the
 * legacy unanswered one), a video no longer available, a revoked license and never on → none.
 */
export function reservationReasonFor(plan: {
  autoRenew: boolean;
  offReason: AutoRenewOffReason | null;
}): ReservationEligibleOffReason | null {
  if (plan.autoRenew) return "payment_failed";
  return plan.offReason &&
    isOneOf(RESERVATION_ELIGIBLE_OFF_REASONS, plan.offReason)
    ? plan.offReason
    : null;
}

/** A buyer's own renewal (07 D121, D122): its kind, its Checkout window's bounds and the new term's start. */
export type BuyerRenewal = {
  kind: "manual" | "reservation";
  opensAt: Date;
  deadline: Date;
  termStartsAt: Date;
};

/**
 * The renewal a chain's buyer can make themselves at `now`, or null. During the reservation: Renew for, from its start
 * to its end, the new term starting at the payment (`now`). With auto-renewal off on a running term whose reason doesn't
 * end the chain: Renew now, from the lock date (a 30-day term's start) to the term's end, the new term starting there.
 */
export function buyerRenewalOf(
  c:
    | { kind: "reservation"; startsAt: Date; endsAt: Date }
    | {
        kind: "manual";
        lockAt: Date;
        endsAt: Date;
        offReason: AutoRenewOffReason | null;
      },
  now: Date,
): BuyerRenewal | null {
  if (c.kind === "reservation") {
    return {
      kind: c.kind,
      opensAt: c.startsAt,
      deadline: c.endsAt,
      termStartsAt: now,
    };
  }
  if (c.offReason && isOneOf(CHAIN_ENDING_OFF_REASONS, c.offReason)) {
    return null;
  }
  return {
    kind: c.kind,
    opensAt: c.lockAt,
    deadline: c.endsAt,
    termStartsAt: c.endsAt,
  };
}

export type RenewalCheckoutWindow = "not_open" | "open" | "closed";

/**
 * A buyer's own renewal Checkout window (07 D121, D122): open from `opensAt` while a Checkout still gets its minimum
 * life before `deadline` (renewalCheckoutExpiresAt, the rule Pay now closes by).
 */
export function renewalCheckoutWindow(
  w: { opensAt: Date; deadline: Date },
  now: Date,
): RenewalCheckoutWindow {
  if (now.getTime() < w.opensAt.getTime()) return "not_open";
  return renewalCheckoutExpiresAt(now, w.deadline) ? "open" : "closed";
}

/** A term of the chain's length bought or starting at `startsAt`: its end, which is also its renewal date (07 D134; computeEndsAt, 07 D33). */
export function estimateRenewalDate(
  startsAt: Date,
  termKey: RenewableTermKey,
): Date {
  const endsAt = computeEndsAt(startsAt, termKey);
  if (!endsAt) throw new Error("estimateRenewalDate: an exclusive term ends");
  return endsAt;
}
