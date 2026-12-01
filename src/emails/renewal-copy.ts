import { sentences } from "@/lib/format";
import { RENEWAL_COPY } from "@/lib/renewals/display";
import type { RenewalReminderMode } from "@/lib/renewals/reminders";
import type { RenewalFactsData } from "./components/renewal-facts";

// renewal-locked's and renewal-reminder's words (05 §8's renewal frames, owner answer Q-226; 07 D123, D133–D135). DRAFT,
// lawyer to confirm (OQ-28). `{date}` in a subject is the renewal date's UTC day ("20 Nov 2027"); in a paragraph it is
// formatEmailDateTime in the buyer's zone (07 D134). Never a link, token or card number in a subject (07 D34). Pure: the
// templates and the outbox's subjects share it.

/** A saved card's brand as the email names it (Stripe's `card.brand` values). */
const CARD_BRANDS: Record<string, string> = {
  amex: "American Express",
  diners: "Diners Club",
  discover: "Discover",
  jcb: "JCB",
  mastercard: "Mastercard",
  unionpay: "UnionPay",
  visa: "Visa",
};

/** A saved card's brand as an email names it, "card" for a brand it doesn't name. */
const brandName = (brand: string | null) =>
  (brand && CARD_BRANDS[brand]) ?? "card";

/** "Visa •••• 4242" ("card •••• 4242" for a brand it doesn't name), or "card" when the plan holds none. */
export function cardLabel(
  card: { brand: string | null; last4: string } | null,
): string {
  if (!card) return "card";
  return `${brandName(card.brand)} •••• ${card.last4}`;
}

/** "Visa ending 4242" (renewal-payment-failed's soft line, owner answer Q-234), or "card" when the plan holds none. */
export function cardEnding(
  card: { brand: string | null; last4: string } | null,
): string {
  if (!card) return "card";
  return `${brandName(card.brand)} ending ${card.last4}`;
}

export const RENEWAL_EMAIL_COPY = {
  locked: {
    /** 07 D123's subject. */
    subject: (total: string, date: string) =>
      `Your renewal price is locked: ${total} on ${date}`,
    body: (title: string, date: string) =>
      `Your exclusive license for “${title}” renews automatically on ${date}. This renewal can't cost more unless you accept a new price.`,
  },
  reminder: {
    subject: {
      renews_automatically: (date: string) => `Your license renews on ${date}`,
      renew_manually: (date: string) => `Your license ends on ${date}`,
      confirm_card: (_date: string) => "Confirm your card for your renewal",
    } satisfies Record<RenewalReminderMode, (date: string) => string>,
    body: {
      renews_automatically: (title: string, date: string, card: string) =>
        sentences(
          `Your exclusive license for “${title}” renews automatically on ${date}.`,
          `We'll charge your ${card}.`,
          RENEWAL_COPY.chargeLine,
          "You can turn off auto-renewal any time before then.",
        ),
      renew_manually: (title: string, date: string) =>
        `Auto-renewal is off for “${title}”. Your license ends on ${date}. Renew it from My licenses until 30 minutes before it ends.`,
      confirm_card: (_title: string, date: string) =>
        `Your bank updated your card. You'll confirm the renewal payment yourself on ${date}.`,
    },
  },
  /** renewal-succeeded (05 §8; owner answer Q-230): the receipt after every renewal (07 D123; Mastercard's receipt rule). */
  succeeded: {
    subject: (code: string, endDay: string) =>
      `Renewed: your license ${code} runs until ${endDay}`,
    charged: (breakdown: string, card: string) =>
      `We charged ${breakdown} to your ${card}.`,
    term: (start: string, end: string) =>
      `Your new term runs from ${start} to ${end}.`,
  },
  /**
   * renewal-payment-failed (05 §8; owner answer Q-230; 07 D136): the first failure at the charge slot, at once, with Pay
   * now. Its first line by the failure's class; every variant but "confirm" (whose line names the deadline) then says
   * when to pay by.
   */
  paymentFailed: {
    subject: "Your renewal payment didn't go through",
    /** Owner answer Q-234: the prompt's line, true whether or not one more try follows. `card` is cardEnding's. */
    soft: (total: string, card: string) =>
      `We couldn't charge ${total} to your ${card}.`,
    needs_authentication: (total: string, title: string) =>
      `We couldn't charge ${total} for your renewal of “${title}”. Your bank asked you to confirm this payment.`,
    new_card: RENEWAL_COPY.reason.newCard,
    confirm: (total: string, endDate: string) =>
      `Your renewal wasn't charged automatically. Pay ${total} by ${endDate} to keep your license.`,
    payBy: (endTime: string) =>
      `Pay by ${endTime} to keep your license without a break.`,
    button: "Pay now",
  },
  /** RenewalFacts' own labels; the rest are RENEWAL_COPY.facts, as on the pages (04 §9.37). */
  facts: {
    license: "License",
    priceChange: "Price change",
    /** 04 §9.37: a pending increase names its deadline; a scheduled or unanswered one doesn't (07 D138). */
    priceChangeValue: (newTotal: string, respondBy: string | null) =>
      respondBy
        ? `${newTotal} waiting for your OK. Answer by ${respondBy}.`
        : `${newTotal} waiting for your OK.`,
  },
  button: {
    manage: "Manage auto-renewal",
    /** The manual mode's button (05 §8); the action on My licenses comes with P22g. */
    renew: "Renew now",
  },
} as const;

/** The reminder's button: Renew now when auto-renewal is off, else Manage auto-renewal (05 §8). */
export const reminderButtonLabel = (mode: RenewalReminderMode) =>
  mode === "renew_manually"
    ? RENEWAL_EMAIL_COPY.button.renew
    : RENEWAL_EMAIL_COPY.button.manage;

/** What the renewal templates read, built by loadRenewalFacts at send time (02 §5.10: never stored). */
export type RenewalEmailData = {
  /** The renewal date's UTC day ("20 Nov 2027"): the subjects. */
  renewalDay: string;
  /** The saved card's brand and last 4 (the auto mode's sentence only), or null. */
  card: { brand: string | null; last4: string } | null;
  facts: RenewalFactsData;
};
