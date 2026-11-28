import type { RenewableTermKey } from "@/lib/domain/values";
import { DAY_MS, HOUR_MS, MINUTE_MS } from "@/lib/time";
import {
  RENEWAL_CHARGE_CUTOFF_MINUTES,
  RENEWAL_CHARGE_MARGIN_MINUTES,
  RENEWAL_PRICE_LOCK_DAYS,
  RENEWAL_REMINDER_OFFSETS,
  RENEWAL_REMINDER_SLOTS_BY_TERM,
  RENEWAL_RESERVATION_DAYS,
  RENEWALS_CRON_JITTER_MINUTES,
  RENEWALS_CRON_UTC,
  type RenewalReminderSlot,
} from "./constants";

// When a renewal chain's term locks, is charged and is reminded (02 §5.13; 07 D134, D135, which supersede D118). Pure and
// UTC only: millisecond arithmetic on getTime(), never a local-time getter or setter, so the server's zone never moves a
// date. Every result is a fresh Date; an invalid date throws.

export type RenewalSchedule = {
  /** The price locks: max(startsAt, endsAt − 45 days), so a 30-day term is locked from its start. */
  lockAt: Date;
  /** = renewalChargeSlot(endsAt): the charge, in the renewal date's run. */
  dueAt: Date;
  /** No off-session attempt from here on. */
  cutoffAt: Date;
  /** = endsAt. */
  deadlineAt: Date;
  /** The term's reminder slots, each dueAt minus its offset; a slot due before the term starts is left out. */
  reminderDueAt: Partial<Record<RenewalReminderSlot, Date>>;
  reservationEndsAt: Date;
};

const SLOT_MS =
  (RENEWALS_CRON_UTC.hour * 60 + RENEWALS_CRON_UTC.minute) * MINUTE_MS;

function timeOf(d: Date, name: string): number {
  const t = d.getTime();
  if (Number.isNaN(t)) throw new RangeError(`${name} is an invalid date`);
  return t;
}

/**
 * The renewal's charge time (07 D134): the last renewals run that surely ends at least an hour before `endsAt`.
 * latest = endsAt − (margin + jitter); S = that UTC day's 07:30 slot, or the day before when S > latest; the result is
 * S − jitter (06:30 UTC), so the charge-day run is the first with now ≥ the result.
 */
export function renewalChargeSlot(endsAt: Date): Date {
  const latest =
    timeOf(endsAt, "endsAt") -
    (RENEWAL_CHARGE_MARGIN_MINUTES + RENEWALS_CRON_JITTER_MINUTES) * MINUTE_MS;
  const dayStart = Math.floor(latest / DAY_MS) * DAY_MS;
  let slot = dayStart + SLOT_MS;
  if (slot > latest) slot -= DAY_MS;
  return new Date(slot - RENEWALS_CRON_JITTER_MINUTES * MINUTE_MS);
}

/** Every reminder slot's due time, counted back from `target` (always the term's dueAt: one anchor, 07 D135). */
export function reminderDueAtsFor(
  target: Date,
): Record<RenewalReminderSlot, Date> {
  const t = timeOf(target, "target");
  const at = (slot: RenewalReminderSlot) =>
    new Date(t - RENEWAL_REMINDER_OFFSETS[slot] * HOUR_MS);
  return { d30: at("d30"), d7: at("d7"), h48: at("h48") };
}

/** The schedule of one term of a renewal chain (02 §5.13, 07 §10.3's worked timelines). */
export function renewalSchedule(t: {
  startsAt: Date;
  endsAt: Date;
  termKey: RenewableTermKey;
}): RenewalSchedule {
  const startsAt = timeOf(t.startsAt, "startsAt");
  const endsAt = timeOf(t.endsAt, "endsAt");
  const dueAt = renewalChargeSlot(t.endsAt);
  const all = reminderDueAtsFor(dueAt);
  const reminderDueAt: Partial<Record<RenewalReminderSlot, Date>> = {};
  for (const slot of RENEWAL_REMINDER_SLOTS_BY_TERM[t.termKey]) {
    if (all[slot].getTime() >= startsAt) reminderDueAt[slot] = all[slot];
  }
  return {
    lockAt: new Date(
      Math.max(startsAt, endsAt - RENEWAL_PRICE_LOCK_DAYS * DAY_MS),
    ),
    dueAt,
    cutoffAt: new Date(endsAt - RENEWAL_CHARGE_CUTOFF_MINUTES * MINUTE_MS),
    deadlineAt: new Date(endsAt),
    reminderDueAt,
    reservationEndsAt: new Date(endsAt + RENEWAL_RESERVATION_DAYS * DAY_MS),
  };
}
