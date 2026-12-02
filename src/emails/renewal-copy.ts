import { formatMoney, sentences } from "@/lib/format";
import { RENEWAL_COPY } from "@/lib/renewals/display";
import type { RenewalPrice } from "@/lib/renewals/price";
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
    /** Owner answer Q-240: a higher price reaches this renewal only with 45 days' notice (the term moves out for it). */
    body: (title: string, date: string) =>
      `Your exclusive license for “${title}” renews automatically on ${date}. This renewal can't cost more unless we tell you a new price at least 45 days before it.`,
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
  /**
   * The price emails (owner answers Q-239, Q-240: 45 days' notice, opt-out; Q-237: 05 §8 where it fits). DRAFT, OQ-28.
   * `breakdown` is "CA$5,775.00 per renewal (every year; license CA$5,250.00 + service fee CA$525.00)".
   */
  priceProposed: {
    subject: {
      notice: (title: string, renewalDay: string) =>
        `New renewal price for “${title}” from ${renewalDay}`,
      informational: (title: string, total: string) =>
        `The renewal price for “${title}” is now ${total}`,
    },
    /** My licenses' card says the same (RENEWAL_COPY.priceChange). */
    changed: RENEWAL_COPY.priceChange.changed,
    notice: (date: string, total: string) =>
      sentences(
        RENEWAL_COPY.priceChange.applies(date, total),
        `If you don't want to renew at this price, turn off auto-renewal before ${date} in My licenses.`,
      ),
    extended: (endDate: string) =>
      `To give you 45 days' notice, we've extended your current term to ${endDate} at no charge.`,
    informational: (handle: string, total: string) =>
      `@${handle} changed the renewal price to ${total}. Nothing is charged automatically.`,
  },
  priceDecreased: {
    subject: (total: string) => `Your renewal price went down to ${total}`,
    lowered: (
      handle: string,
      title: string,
      oldTotal: string,
      breakdown: string,
    ) =>
      `@${handle} lowered the renewal price for “${title}” from ${oldTotal} to ${breakdown}.`,
    nextRenewal: (date: string) => `It applies to your renewal on ${date}.`,
    fromNextTerm: (start: string) =>
      `It applies from the term that starts on ${start}.`,
    ifYouRenew: "It applies if you renew.",
  },
  /** One email per answer (07 D137); a decline is the only answer since owner answer Q-239. */
  priceResponse: {
    declinedSubject: "You declined the new renewal price",
    /** Owner answer Q-242: no 30-day hold after a decline. */
    declined: (endDate: string, total: string, handle: string) =>
      `Auto-renewal is now off. Your license stays valid until ${endDate}, and you can still renew at ${total} until then. After it ends, @${handle} can license this video to others.`,
  },
  /**
   * auto-renew-changed (05 §8; 07 D121, D127): the buyer turned it off, it was turned on (a renewal with the box), or the
   * system turned it off (a disabled video, a revoked license). DRAFT (OQ-28).
   */
  autoRenewChanged: {
    subject: {
      off: "Auto-renewal is off",
      on: "Auto-renewal is on",
      system: "Auto-renewal was turned off",
    },
    off: (title: string, date: string, endDate: string, handle: string) =>
      `You turned off auto-renewal for “${title}” on ${date}. Nothing more will be charged. Your license stays valid until ${endDate}. After that, @${handle} can license this video to others.`,
    on: (total: string, date: string, interval: string) =>
      `Auto-renewal is on. We'll charge ${total} on ${date} and ${interval} after, until you turn it off.`,
    /** The revoked variant names no end: the license ended with the revoke. */
    system: {
      video_unavailable: (endDate: string) =>
        `Auto-renewal was turned off because this video is no longer available. Your license stays valid until ${endDate}.`,
      license_revoked:
        "Auto-renewal was turned off because this license was revoked.",
    },
  },
  /** The reservation's emails (05 §8; 07 D122): rights ended, held until, nothing charged automatically. DRAFT. */
  reservation: {
    startedSubject: (title: string, endDay: string) =>
      `We're holding “${title}” for you until ${endDay}`,
    reminderSubject: (title: string, endDay: string) =>
      `Your hold on “${title}” ends on ${endDay}`,
    started: (endDate: string, reservationEnd: string, total: string) =>
      `Your exclusive license ended on ${endDate}. Until ${reservationEnd}, no one else can license this video, and you can renew it for ${total}. The reservation doesn't extend your license, and nothing is charged automatically.`,
    reminder: (
      title: string,
      reservationEnd: string,
      handle: string,
      total: string,
      term: string,
    ) =>
      `We're holding “${title}” for you until ${reservationEnd}. After that, @${handle} can license it to others. Renew now for ${total} to get a new term of ${term} from the day you pay.`,
    button: RENEWAL_COPY.reservation.label,
  },
  /** RenewalFacts' own labels; the rest are RENEWAL_COPY.facts, as on the pages (04 §9.37). */
  facts: {
    license: "License",
    priceChange: "Price change",
    /**
     * A new price waiting for its renewal (owner answers Q-238, Q-239): "{new_total} from {renewal_date}."; an
     * unanswered increase from before Q-239 has no date left to name.
     */
    priceChangeValue: (newTotal: string, from: string | null) =>
      from ? `${newTotal} from ${from}.` : `${newTotal}.`,
  },
  button: {
    manage: "Manage auto-renewal",
    /** The manual mode's button (05 §8), to Renew now on My licenses. */
    renew: "Renew now",
  },
} as const;

/** "CA$5,775.00 per renewal (every year; license CA$5,250.00 + service fee CA$525.00)" (05 §8's price emails). */
export function perRenewal(p: RenewalPrice, interval: string): string {
  return `${formatMoney(p.totalCents, p.currency)} per renewal (${interval}; license ${formatMoney(p.licensePriceCents, p.currency)} + service fee ${formatMoney(p.platformFeeCents, p.currency)})`;
}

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
