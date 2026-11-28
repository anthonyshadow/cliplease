import type { RenewalPlanStatus } from "@/lib/domain/values";

// The renewal plan state table (02 §5.13; 03 §5.6; 06 §13.6; 07 D117, D122). Pure: applyPlanTransition
// (src/server/renewals/plan.ts) is the only writer of renewal_plan.status.

/** What can happen to a renewal chain. Not a database value, so not in values.ts. */
export const RENEWAL_PLAN_EVENTS = [
  "term_renewed",
  "reservation_started",
  "ended_without_renewal",
  "reservation_converted",
  "reservation_expired",
  "revoked",
] as const;

export type RenewalPlanEvent = (typeof RENEWAL_PLAN_EVENTS)[number];

/** From each status, the status each event leads to; an event a status doesn't list is ignored there. */
export const RENEWAL_PLAN_TRANSITIONS: Record<
  RenewalPlanStatus,
  Partial<Record<RenewalPlanEvent, RenewalPlanStatus>>
> = {
  active: {
    term_renewed: "active",
    reservation_started: "reserved",
    ended_without_renewal: "ended",
    revoked: "ended",
  },
  reserved: {
    reservation_converted: "active",
    reservation_expired: "ended",
    revoked: "ended",
  },
  ended: {},
};

/** Where `event` takes a plan in status `from`, or null when it doesn't apply there. */
export function nextPlanStatus(
  from: RenewalPlanStatus,
  event: RenewalPlanEvent,
): RenewalPlanStatus | null {
  return RENEWAL_PLAN_TRANSITIONS[from][event] ?? null;
}

/** `ended` is the only status nothing leaves. */
export function isPlanTerminal(status: RenewalPlanStatus): boolean {
  return Object.keys(RENEWAL_PLAN_TRANSITIONS[status]).length === 0;
}
