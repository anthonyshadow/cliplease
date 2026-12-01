import type { RenewableTermKey } from "@/lib/domain/values";
import type { RenewalReminderSlot } from "./constants";
import { renewalChargeSlot, termReminderDueAts } from "./schedule";

// Which renewal reminder is due (07 D123, D135; docs/08 §6). Pure, client-safe and UTC only: the caller passes `now`
// (the database's clock in the cron), so SQL and these rules read one time.

/** The reminder's modes. There is no "ends" mode: every exclusive license can renew (07 D133). */
export const RENEWAL_REMINDER_MODES = [
  "renews_automatically",
  "renew_manually",
  "confirm_card",
] as const;
export type RenewalReminderMode = (typeof RENEWAL_REMINDER_MODES)[number];

/** Auto-renewal on with a card awaiting reconfirmation, on, or off (turned off or never on). */
export function renewalReminderMode(p: {
  autoRenew: boolean;
  cardReconfirmRequired: boolean;
}): RenewalReminderMode {
  if (!p.autoRenew) return "renew_manually";
  return p.cardReconfirmRequired ? "confirm_card" : "renews_automatically";
}

/** The one anchor for every mode (07 D135): the open renewal row's charge slot, else the term's. */
export const reminderTarget = (t: {
  endsAt: Date;
  renewalDueAt: Date | null;
}): Date => t.renewalDueAt ?? renewalChargeSlot(t.endsAt);

export type DueRenewalReminder = {
  slot: RenewalReminderSlot;
  target: Date;
  dueAt: Date;
};

/**
 * The reminder due at `now` for a term, or null: none once `now` reaches the target; else the latest of the term's
 * slots whose due time has passed (owner answer Q-228: an overtaken slot is never sent), never one due before the
 * term's start (07 D135).
 */
export function dueRenewalReminder(
  t: {
    startsAt: Date;
    endsAt: Date;
    termKey: RenewableTermKey;
    renewalDueAt: Date | null;
  },
  now: Date,
): DueRenewalReminder | null {
  const at = now.getTime();
  if (Number.isNaN(at)) throw new RangeError("now is an invalid date");
  const target = reminderTarget(t);
  if (at >= target.getTime()) return null;
  // The term's slots run longest first, so the last one due is the latest (Q-228).
  let due: DueRenewalReminder | null = null;
  for (const [slot, dueAt] of Object.entries(
    termReminderDueAts(target, t.startsAt, t.termKey),
  ) as [RenewalReminderSlot, Date][]) {
    if (dueAt.getTime() <= at) due = { slot, target, dueAt };
  }
  return due;
}
