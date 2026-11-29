import type { Currency, RenewableTermKey } from "@/lib/domain/values";
import { formatMoney, formatPostDate, joinList, sentences } from "@/lib/format";
import { computeEndsAt } from "@/lib/licensing/ends-at";
import { GENERIC_ERROR_MESSAGE } from "@/lib/result";
import { SIGN_IN_COPY } from "@/lib/sign-in";
import { EMAIL_MESSAGE } from "@/lib/validation/email";
import { RENEWAL_REMINDER_SLOTS_BY_TERM } from "./constants";
import {
  priceWithBreakdown,
  RENEWAL_COPY,
  renewalIntervalLabel,
} from "./display";
import type { RenewalPrice } from "./price";

// The auto-renewal opt-in's words (07 D114, D133, D134, D142; 04 §9.36, §11.2; 05 §4.1 callout 24): the license page's
// box and its DRAFT disclosure, the Checkout submit line and license-approved's enrollment block. Every sentence that
// states a renewal right, price rule or consent is DRAFT, lawyer to confirm (OQ-28). Pure and client-safe.

export const RENEWAL_OPT_IN_COPY = {
  box: (interval: string) => `Renew automatically ${interval}`,
  termsLink: "Renewal terms",
  termsLinkLabel: "Renewal terms (opens in a new tab)",
  /** Request license with the box ticked and the email not confirmed, or the server's `auth_required` (04 §11.2, §11.10). */
  confirmFirst: "Confirm your email to turn on auto-renewal.",
  /** The server's `auto_renew_not_allowed`, in the page banner (07 D133; 04 §11.10). */
  notAllowed:
    "Auto-renewal is only for exclusive licenses. Untick it or change your choice.",
  /** Added to the price-change banner when the change unticked the box (owner answer Q-225, DRAFT). */
  priceUnticked:
    "Auto-renewal was unticked. Tick it again to agree to the new price.",
  /** The opt-in's line under the Checkout total and on the fake checkout (07 D142). */
  submitLine: (total: string, interval: string, date: string, host: string) =>
    `Auto-renewal is on: ${total} ${interval} from ${date}. Turn it off any time at ${host}/licenses.`,
  /** license-approved's enrollment block (owner answer Q-223). */
  enrolledLead: "Auto-renewal is on.",
  /** Each renewal email's link to the license in My licenses (Q-223: one label everywhere). */
  manageLink: "Manage or turn off auto-renewal in My licenses",
  termsLead: "Renewal terms:",
  /** A 30-day term's lock line: its price is locked for the whole term (07 D133; 01 J13.3). */
  lockedFor: (renewalDate: string, total: string) =>
    `Your renewal price for ${renewalDate} is locked at ${total}.`,
} as const;

/** Each reminder slot's words, longest first. */
const REMINDER_WORDS = {
  d30: "30 days",
  d7: "7 days",
  h48: "48 hours",
} as const;

/** "30 days, 7 days and 48 hours" (6 months, 1 year) or "7 days and 48 hours" (30 days): the term's reminders (07 D135). */
export const renewalRemindersLabel = (termKey: RenewableTermKey) =>
  joinList(
    RENEWAL_REMINDER_SLOTS_BY_TERM[termKey].map((slot) => REMINDER_WORDS[slot]),
    "and",
  );

/** A term bought at `now`: its end, which is also its renewal date (07 D134; computeEndsAt, 07 D33). */
export function estimateRenewalDate(
  now: Date,
  termKey: RenewableTermKey,
): Date {
  const endsAt = computeEndsAt(now, termKey);
  if (!endsAt) throw new Error("estimateRenewalDate: an exclusive term ends");
  return endsAt;
}

/**
 * The submit line (07 D142): "Auto-renewal is on: CA$5,197.50 every year from 20 Nov 2027. Turn it off any time at
 * {appHost}/licenses." The host comes from APP_URL, never hard-coded (04 §9.32).
 */
export function buildRenewalConsentLine(i: {
  totalCents: number;
  currency: Currency;
  renewalDate: Date;
  termKey: RenewableTermKey;
  appHost: string;
}): string {
  return RENEWAL_OPT_IN_COPY.submitLine(
    formatMoney(i.totalCents, i.currency),
    renewalIntervalLabel(i.termKey),
    formatPostDate(i.renewalDate),
    i.appHost,
  );
}

/**
 * The renewal terms in words (07 D142, D134; DRAFT): what is charged and when, the reminders, the higher-price rule and
 * how to turn it off. `card` is "this card" on the page, "your card" in the email; the dates come formatted by the
 * caller (a UTC day on the page, the recipient's zone in the email).
 */
export function renewalTermsText(i: {
  price: RenewalPrice;
  renewalDate: string;
  endDate: string;
  termKey: RenewableTermKey;
  card: "this card" | "your card";
}): string {
  return sentences(
    `We'll charge ${i.card} ${priceWithBreakdown(i.price)} on ${i.renewalDate}, the day this term ends, and ${renewalIntervalLabel(i.termKey)} after that, until you turn auto-renewal off.`,
    RENEWAL_COPY.chargeLine,
    `We email you ${renewalRemindersLabel(i.termKey)} before each renewal.`,
    "A higher price is never charged unless you accept it; if you don't, auto-renewal turns off.",
    `Turn it off any time in My licenses; your license stays valid until ${i.endDate}.`,
  );
}

/** InlineEmailCode's words (04 §9.36, §11.2; the code step in 01's sign-in wording). */
export const INLINE_EMAIL_CODE_COPY = {
  intro:
    "To turn on auto-renewal, confirm your email. We'll send a 6-digit code.",
  email: "Email",
  send: "Send code",
  sending: "Sending…",
  /** The masked address follows, then a full stop. */
  codeIntro: "Enter the 6-digit code we sent to",
  code: "6-digit code",
  confirm: "Confirm",
  checking: "Checking…",
  resend: "Send a new code",
  differentEmail: "Use a different email",
  confirmed: (email: string) => `Email confirmed · ${email}`,
  liveSent: (masked: string) => `Code sent to ${masked}`,
  liveConfirmed: "Email confirmed",
  signedInAs: (email: string) => `You're signed in as ${email}.`,
  takeSession: (email: string) => `Use ${email}`,
} as const;

/** A failed send or check, as the block says it (04 §11.2). */
export const INLINE_EMAIL_CODE_ERRORS = {
  badCode: SIGN_IN_COPY.badCode,
  expired: "That code expired. Send a new one.",
  tooManyTries: "Too many tries. Send a new code.",
  rateLimited: SIGN_IN_COPY.tooManyTries,
  sendFailed: "Couldn't send the code. Try again.",
  invalidEmail: EMAIL_MESSAGE,
  offline: SIGN_IN_COPY.offline,
  generic: GENERIC_ERROR_MESSAGE,
} as const;

export type InlineEmailCodeErrorKey = keyof typeof INLINE_EMAIL_CODE_ERRORS;

/**
 * A failed Better Auth call (better-auth 1.7.7's email-OTP routes): a wrong or used code → 400 INVALID_OTP, an expired
 * one → 400 OTP_EXPIRED, the try after three wrong ones → 403 TOO_MANY_ATTEMPTS, a bad address → 400 INVALID_EMAIL or
 * VALIDATION_ERROR, the limiter → 429 with no code. Codes first, then the status (403 is also an origin error); never the
 * message text. Anything else is a send that failed, or the generic error for a check.
 */
export function inlineEmailCodeErrorKey(
  error: { status?: number; code?: string },
  step: "send" | "verify",
): InlineEmailCodeErrorKey {
  if (error.code === "INVALID_OTP") return "badCode";
  if (error.code === "OTP_EXPIRED") return "expired";
  if (error.code === "TOO_MANY_ATTEMPTS") return "tooManyTries";
  if (error.status === 429) return "rateLimited";
  if (
    step === "send" &&
    (error.code === "INVALID_EMAIL" || error.code === "VALIDATION_ERROR")
  ) {
    return "invalidEmail";
  }
  return step === "send" ? "sendFailed" : "generic";
}
