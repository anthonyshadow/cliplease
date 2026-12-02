import type { Currency } from "@/lib/domain/values";
import { formatPostDate } from "@/lib/format";
import {
  minimumPriceMessage,
  WHOLE_DOLLARS_MESSAGE,
} from "@/lib/validation/pricing";
import { totalOf } from "./display";
import type { RenewalPrice, RenewalPriceInvalid } from "./price";

// The creator's license page, /dashboard/licenses/[licenseId] (05 §6.12 S32; 04 §9.38, §11.12; 07 D119, D127), as owner
// answers Q-239 and Q-240 changed it: an increase is told to the buyer with 45 days' notice (the term extended for free
// when the renewal is nearer), never sent for their OK. 04's labels where they still fit; the rest is DRAFT (OQ-28).

/** A decrease waiting for the term after the locked renewal: the notice, and the saved line around it. */
const scheduledDecrease = (total: string, date: string, locked: string) =>
  `The renewal on ${date} stays at ${locked}; the buyer pays ${total} from the term after it.`;

export const CREATOR_LICENSE_COPY = {
  back: "Licenses",
  /** 05 §6.12 callout 3. */
  facts: {
    video: "Video",
    use: "Use",
    territory: "Territory",
    term: "Term",
    starts: "Starts",
    ends: "Ends",
  },
  /** 05 §6.12 callout 4: the chain's terms, newest first. */
  terms: {
    heading: "Terms",
    title: (n: number, code: string) => `${n} · ${code}`,
    dates: (start: string, end: string) => `${start} → ${end}`,
    youGot: (price: string) => `You got ${price}`,
  },
  renewal: {
    heading: "Renewal",
    /** 05 §6.12 callout 5 (07 D121). */
    canTurnOff:
      "The buyer can turn it off at any time. You can't cancel a renewal; you can change its price.",
    standard: "Standard license. It doesn't renew.",
    agreedLabel: "Agreed renewal price",
    /** 05 §6.12 callout 6: the creator's share first. */
    agreed: (price: string, total: string, fee: string) =>
      `You get ${price} · Buyer pays ${total} (incl. ${fee} service fee)`,
    locksOn: (date: string) => `Locks on ${date}`,
    /** 04 §11.12's reserved refusal: no field. */
    reserved: "The renewal price is locked while the video is reserved.",
    /** 04 §11.12's reservation line (P22g): the licensee's name, never the buyer's email. */
    reservedFor: (name: string, date: string, total: string) =>
      `Reserved for ${name} until ${date} at ${total}.`,
    /** The lock notice (Q-240): the open renewal row's price. */
    locked: (date: string, locked: string) =>
      `The renewal on ${date} is locked at ${locked}. A lower price applies from the term after it. A higher one moves the renewal out so the buyer gets 45 days' notice, and it renews at the new price.`,
    /** A pending increase (Q-239): the supersede notice. */
    pending: (total: string, date: string) =>
      `New price ${total} from the renewal on ${date}. The buyer can turn auto-renewal off until then. Saving a new price replaces it.`,
    /** A decrease waiting for the term after the locked renewal. */
    scheduled: scheduledDecrease,
    declined: (total: string, date: string) =>
      `The buyer declined ${total} on ${date}, so auto-renewal is off. They can still renew at it themselves.`,
    /** 05 §6.12 callout 13. */
    off: "Auto-renewal is off, so a new price applies at once to a renewal the buyer makes themselves.",
  },
  /** 04 §9.38's RenewalPriceEditor. */
  editor: {
    label: "New renewal price",
    helper:
      "The license price for the next renewal. The buyer pays the service fee on top.",
    preview: (total: string, fee: string, price: string) =>
      `Buyer pays ${total} (incl. ${fee} service fee) · You get ${price}`,
    save: "Save renewal price",
    saving: "Saving…",
    onlyBuyer: "Only the buyer can turn auto-renewal off.",
    errors: {
      overMax: "Too high for one payment.",
      same: "That's already the renewal price.",
      failed: "Couldn't save the renewal price. Try again.",
      /** Owner answer Q-236: the upcoming renewal is being charged. */
      inProgress: (date: string) =>
        `The renewal on ${date} is being charged. Change the price after it renews.`,
    },
    /** The result line (role="status") and its toast, by what saving did. */
    result: {
      pending: (total: string, date: string) =>
        `Saved. The buyer pays ${total} from their renewal on ${date}. We've emailed them; they can turn auto-renewal off before then.`,
      extended: (date: string, total: string) =>
        `Saved. The license now ends on ${date} and renews at ${total}. We've emailed the buyer.`,
      off: (total: string) =>
        `Saved. If the buyer renews, they pay ${total}. We've emailed them the new price.`,
      decrease: (total: string) =>
        `Saved. The buyer pays ${total} from their next renewal. We've told them.`,
      scheduled: (date: string, locked: string, total: string) =>
        `Saved. ${scheduledDecrease(total, date, locked)} We've told them.`,
    },
    /** Q-240's warning before a short notice: a ConfirmSheet. */
    extension: {
      title: "Extend this license for free?",
      body: (date: string, end: string, total: string) =>
        `The renewal on ${date} is less than 45 days away. To give the buyer 45 days' notice, their current term is extended to ${end} at no charge, and then renews at ${total}.`,
      confirm: "Save and extend",
      cancel: "Not now",
    },
  },
} as const;

/** The action's field name for the editor's refusals. */
export const RENEWAL_PRICE_FIELD = "licensePriceCents";

/** What saving a renewal price did (proposeRenewalPrice's result). */
export type RenewalPriceSaved = {
  status: "applied" | "pending" | "scheduled";
  autoRenew: boolean;
  extendedTo: Date | null;
  price: RenewalPrice;
  renewalDate: Date;
  previousPrice: RenewalPrice;
};

/**
 * 04 §11.12's result line for what saving did: the new price, the renewal it reaches first (moved by a free extension)
 * and, for a change from the next term, the price the locked renewal keeps.
 */
export function renewalPriceSavedLine(saved: RenewalPriceSaved): string {
  const r = CREATOR_LICENSE_COPY.editor.result;
  const total = totalOf(saved.price);
  const date = formatPostDate(saved.renewalDate);
  switch (saved.status) {
    case "pending":
      return saved.extendedTo
        ? r.extended(date, total)
        : r.pending(total, date);
    case "scheduled":
      return r.scheduled(date, totalOf(saved.previousPrice), total);
    case "applied":
      return saved.autoRenew ? r.decrease(total) : r.off(total);
  }
}

/** The field error for a price validateRenewalPrice refused (04 §9.38): P12's messages, and the total's cap. */
export function renewalPriceInvalidMessage(
  invalid: RenewalPriceInvalid,
  currency: Currency,
): string {
  switch (invalid) {
    case "below_min":
      return minimumPriceMessage(currency);
    case "not_whole":
      return WHOLE_DOLLARS_MESSAGE;
    case "over_max":
      return CREATOR_LICENSE_COPY.editor.errors.overMax;
  }
}
