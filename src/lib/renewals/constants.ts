// The renewal constants (02 §5.13; 07 §10.2, which supersedes §9.2; D134, D135, D137). Client-safe and pure. There is no
// charge lead time and no retry offset list (removed by 07 D134): the renewal is charged on its renewal date, the term's
// ends_at, in that day's renewals run.

/** The price locks this many days before the term ends, or for the whole term when it is shorter (docs/08 §4). */
export const RENEWAL_PRICE_LOCK_DAYS = 45;
/**
 * The notice a price increase needs before a renewal is charged at it (owner answers Q-239, Q-240): the buyer is emailed at once
 * and, doing nothing, renews at the new price; a renewal less than this away is moved out by extending the term for free.
 */
export const RENEWAL_PRICE_NOTICE_DAYS = 45;
/** The renewal reservation's length, every exclusive length (docs/08 §5). */
export const RENEWAL_RESERVATION_DAYS = 30;

/** The renewals cron's UTC slot: vercel.json "30 7 * * *" for /api/cron/renewals (P30 checks it). */
export const RENEWALS_CRON_UTC = { hour: 7, minute: 30 } as const;
/** Vercel Hobby fires a daily job within ±59 minutes of its slot. */
export const RENEWALS_CRON_JITTER_MINUTES = 60;
/** The charge-day run ends at least this long before ends_at. */
export const RENEWAL_CHARGE_MARGIN_MINUTES = 60;
/** No off-session attempt at or after ends_at minus this; Pay now and Renew now close at the same time. */
export const RENEWAL_CHARGE_CUTOFF_MINUTES = 30;
/** The charge-slot attempt, and one more only when a later run comes before the cutoff (07 D136). */
export const RENEWAL_MAX_OFF_SESSION_ATTEMPTS = 2;
/** Hours past its deadline a renewal row waits for Stripe to answer the deadline's reads, then fails anyway (Q-285). */
export const RENEWAL_DEADLINE_STRIPE_GRACE_HOURS = 24;

/** Hours before renewal_due_at, in every mode (one anchor, 07 D135); d7 is 8 days so at least 7 full days pass. */
export const RENEWAL_REMINDER_OFFSETS = {
  d30: 30 * 24,
  d7: 8 * 24,
  h48: 48,
} as const;
export type RenewalReminderSlot = keyof typeof RENEWAL_REMINDER_OFFSETS;
/** The reminders each term length gets: the 30-day reminder only when the term is longer than 30 days. */
export const RENEWAL_REMINDER_SLOTS_BY_TERM = {
  d30: ["d7", "h48"],
  m6: ["d30", "d7", "h48"],
  y1: ["d30", "d7", "h48"],
} as const satisfies Record<string, readonly RenewalReminderSlot[]>;
/** Hours before the reservation's ends_at. */
export const RESERVATION_REMINDER_OFFSETS = { d7: 7 * 24, h48: 48 } as const;

/** The notice guard: a reminder of this exact amount sent at least 7 and at most 30 days before an off-session charge. */
export const RENEWAL_NOTICE_MIN_DAYS = 7;
export const RENEWAL_NOTICE_MAX_DAYS = 30;
/** A renewal Checkout expires at min(now + 24 h, the deadline), and at least now + 30 minutes. */
export const RENEWAL_CHECKOUT_TTL_HOURS = 24;
export const RENEWAL_CHECKOUT_MIN_MINUTES = 30;
/** A stored recovery Checkout is reused only with at least this long left (P22e prompt Task 5). */
export const RENEWAL_CHECKOUT_REUSE_MINUTES = 5;

/** renewal_consent.text_version values (CHECK renewal_consent_text_version: ^[a-z-]+-v[0-9]+$). */
/** v2: 45 days' notice of a higher price, not the buyer's OK (owner answers Q-239, Q-243). v1 rows keep their text. */
export const RENEWAL_TERMS_VERSION = "renewal-v2"; // auto_renew_on, manual_renewal
export const AUTO_RENEW_OFF_WARNING_VERSION = "auto-renew-off-v1"; // the OQ-47 warning
/** v2: a decline gets no 30-day hold (owner answer Q-242). */
export const PRICE_DECLINE_NOTICE_VERSION = "price-decline-v2"; // an acknowledged decline (07 D137)
