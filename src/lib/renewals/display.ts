import type {
  AutoRenewOffReason,
  LicenseRequestOrigin,
  RenewableTermKey,
  RenewalDisplayState,
  RenewalPlanStatus,
  RenewalPriceDirection,
  RenewalProposalStatus,
  TermKey,
} from "@/lib/domain/values";
import { formatDeadline, formatMoney, formatPostDate } from "@/lib/format";
import {
  isPaymentNeeded,
  paymentFailureVariant,
  TRANSIENT_CODE,
} from "./charge-rules";
import type { RenewalPrice } from "./price";

// What a renewal chain shows its buyer and its creator (01 §4.9; 04 §9.9, §9.37, §11.11, §11.12; 05 S30, S31; 07 D117,
// D133, D134, D136, D138). Pure and client-safe: pages and components read RenewalView, never a server row. The renewal
// date is the term's ends_at (never renewal_due_at), always shown beside the auto-renewal status. Dates are UTC date
// parts ("20 Nov 2027"); {respond_by} is a deadline, in the viewer's zone.

/** The facts renewalDisplayState and the status line read. */
export type RenewalDisplayInput = {
  term: {
    termKey: TermKey;
    exclusive: boolean;
    endsAt: Date | null;
    revokedAt: Date | null;
  };
  plan: { status: RenewalPlanStatus; autoRenew: boolean } | null;
  openRenewal: {
    origin: LicenseRequestOrigin;
    renewalBuyerActionAt: Date | null;
    renewalLastDeclineCode: string | null;
  } | null;
  openProposal: {
    status: RenewalProposalStatus;
    direction: RenewalPriceDirection;
  } | null;
  reservation: { endsAt: Date } | null;
};

/** A license's renewal facts as the buyer surfaces read them (Task 6's loader fills it; ISO date strings). */
export type RenewalView = {
  /** null for a standard license (and a plan-less exclusive one in pre-0005 dev data, Q-217). */
  planId: string | null;
  /** The term the view describes: a chain's current term (renewal_plan.current_license_id), a standard license's own. */
  licenseId: string;
  displayState: RenewalDisplayState;
  termKey: TermKey;
  startsAt: string;
  endsAt: string | null;
  /** The current term's ends_at for a chain (07 D134); null otherwise. */
  renewalDate: string | null;
  /** renewalSchedule's lockAt: the term's start for a 30-day term. */
  lockDate: string | null;
  autoRenew: boolean;
  autoRenewOffReason: AutoRenewOffReason | null;
  autoRenewChangedAt: string | null;
  /** The plan's agreed renewal price; null for a standard license. */
  agreedPrice: RenewalPrice | null;
  /** currentRenewalPrice: what renewing costs now. */
  currentPrice: RenewalPrice | null;
  /** The term's open auto-renewal row's amounts: the price locked at lockAt (I37); null before the lock. */
  lockedPrice: RenewalPrice | null;
  /**
   * The open increase (pending; or expired and unanswered, 07 D138, which nothing writes since owner answer Q-239):
   * its price and, for a pending one, the renewal date it applies to (respond_by).
   */
  pendingChange: { newPrice: RenewalPrice; respondBy: string | null } | null;
  /** The pending increase the buyer was told about (owner answers Q-239, Q-240): PriceChangeCard's facts. */
  proposal: RenewalProposalView | null;
  /** A lower price: from the next term (scheduled), or applied in the last 30 days (04 §11.11's lines). */
  recentDecrease: { newPrice: RenewalPrice; fromNextTerm: boolean } | null;
  reservationEndsAt: string | null;
  revokedAt: string | null;
  /** The open renewal row's code (07 D136's payment_needed variant). */
  renewalLastDeclineCode: string | null;
  /** The open automatic row's next off-session attempt; null once none is left (07 D136's helper line). */
  renewalNextAttemptAt: string | null;
  creatorHandle: string;
};

/** A pending increase as PriceChangeCard shows it (owner answers Q-239, Q-240). Dates are ISO 8601. */
export type RenewalProposalView = {
  id: string;
  newPrice: RenewalPrice;
  oldPrice: RenewalPrice;
  /** The renewal it applies to: the term's end (after a free extension, the new end). */
  appliesOn: string;
  /** The term was extended for free to give 45 days' notice (Q-240). */
  extended: boolean;
  /** Decline is possible now: active, auto-renewal on, no charge in flight or Checkout open on the renewal (07 D137). */
  declinableNow: boolean;
};

/** A StatusPill's props (04 §9.9): renewal states are neutral or awaiting. */
export type RenewalPill = {
  label: string;
  tone: "neutral" | "awaiting";
  dot?: "solid" | "hollow";
};

export type RenewalFact = { label: string; value: string };

export type RenewalDisplayCopy = {
  pill: RenewalPill;
  /** "Renews on {renewal_date} · Auto-renewal on" / "Ends on {end_date} · Auto-renewal off", while a chain's term runs. */
  statusLine: string | null;
  /** The state's sentence, or null when it would only repeat the status line (05 S30, S31; Q-218). */
  sentence: string | null;
  /** Why auto-renewal is off (auto_renew_off, reserved), or why the payment needs the buyer (payment_needed). */
  reasonLine: string | null;
  facts: RenewalFact[];
  /** "Price locked: {total}, renews on {renewal_date}." once the price locked, auto-renewal on (owner answer Q-227). */
  lockLine: string | null;
  /** The DRAFT charge line under the facts (auto-renewal on, 07 D134). */
  note: string | null;
  /** 04 §11.11's decrease line: a lower price applied in the last 30 days, or one from the next term. */
  decreaseLine: string | null;
  /** PriceChangeCard's strings while a notified increase waits for its renewal (owner answers Q-239, Q-240). */
  priceChange: PriceChangeCopy | null;
};

/** PriceChangeCard's lines and its decline notice's body (04 §11.11; DRAFT, OQ-28). */
export type PriceChangeCopy = {
  changed: string;
  applies: string;
  /** Only after a free extension (Q-240). */
  extended: string | null;
  optOut: string;
  noticeBody: string;
};

export const RENEWAL_COPY = {
  heading: "Renewal",
  pills: {
    auto_renew_on: { label: "Auto-renew on", tone: "neutral", dot: "solid" },
    /** A notified increase needs nothing from the buyer (owner answer Q-239). */
    price_change_pending: { label: "New price", tone: "neutral", dot: "solid" },
    payment_needed: { label: "Payment needed", tone: "awaiting" },
    auto_renew_off: { label: "Auto-renew off", tone: "neutral", dot: "hollow" },
    not_renewable: { label: "Doesn't renew", tone: "neutral", dot: "hollow" },
    reserved: { label: "Reserved for you", tone: "awaiting" },
    ended: { label: "Ended", tone: "neutral" },
  } satisfies Record<RenewalDisplayState, RenewalPill>,
  statusLine: {
    on: (date: string) => `Renews on ${date} · Auto-renewal on`,
    off: (date: string) => `Ends on ${date} · Auto-renewal off`,
  },
  sentence: {
    autoRenewOn: (date: string, total: string) =>
      `Renews automatically on ${date} for ${total}.`,
    /** Owner answer Q-239 (DRAFT): the renewal goes ahead at the new price unless the buyer declines. */
    priceChangePending: (date: string, total: string) =>
      `Renews automatically on ${date} at the new price, ${total}.`,
    paymentNeeded: (endDate: string) =>
      `Your renewal payment didn't go through. Pay by ${endDate} to keep your license.`,
    paymentNotCharged: (total: string, endDate: string) =>
      `Your renewal wasn't charged automatically. Pay ${total} by ${endDate} to keep your license.`,
    endsOn: (date: string) => `Ends on ${date}.`,
    noEndDate: "No end date.",
    reserved: (date: string) => `Reserved for you until ${date}.`,
    endedOn: (date: string) => `Ended on ${date}.`,
    revokedChain: "This license was revoked, so it won't renew.",
  },
  /** My licenses' row and detail page once the price locked (owner answer Q-227; new copy, DRAFT). */
  priceLocked: (total: string, date: string) =>
    `Price locked: ${total}, renews on ${date}.`,
  reason: {
    buyer_turned_off: (date: string) =>
      `You turned off auto-renewal on ${date}.`,
    price_increase_declined: (total: string) =>
      `You declined the new price, so auto-renewal turned off. You can still renew at ${total}.`,
    price_increase_not_answered: (respondBy: string, total: string) =>
      `You didn't answer the price change by ${respondBy}, so auto-renewal turned off. You can still accept ${total} to turn it back on, or decline.`,
    payment_failed: "Your renewal payment didn't go through.",
    creator_unavailable: (handle: string) =>
      `@${handle} can't receive payments right now, so this renewal didn't go through. You did nothing wrong.`,
    video_unavailable: "This video isn't available for licensing anymore.",
    license_revoked: "This license was revoked.",
    /** payment_needed's reason by the failure's class (05 §4.10 callout 12). */
    confirmPayment: "Your bank asked you to confirm this payment.",
    newCard: "This card can't be charged. Pay with another card.",
    declined: "Your bank declined this payment.",
    /** Until P22g adds Renew now and "You can renew yourself from {lock_date}." (Q-219). */
    neverOn: "You didn't turn on auto-renewal.",
  },
  facts: {
    autoRenewal: "Auto-renewal",
    on: "On",
    off: "Off",
    renewalPrice: "Renewal price",
    renewsOn: "Renews on",
    ends: "Ends",
    noEndDate: "No end date",
    payBy: "Pay by",
    reservedUntil: "Reserved until",
    ended: "Ended",
  },
  /** payment_needed once no off-session attempt is left (07 D136; it replaces "We'll try your card again on {date}."). */
  noMoreTries: (endDate: string) =>
    `We won't charge this card again automatically. Pay by ${endDate} to keep your license.`,
  /** Pay now (04 §11.11, 05 §4.10 callout 12). */
  payNow: {
    label: (total: string) => `Pay now · ${total}`,
    pending: "Starting checkout…",
    closes: "Renewal closes 30 minutes before your license ends.",
    /** startRenewalCheckout's refusals (P22e prompt Task 5). */
    refused: {
      renewal_closed: "Renewal is closed for this license.",
      already_paid: "Your renewal is already paid.",
      retry: "Couldn't start checkout. Try again.",
    },
  },
  /** The return from a renewal Checkout (04 §11.11). `startDate` is formatLicenseDate's. */
  checkoutReturn: {
    checking: "Checking your payment…",
    paid: (startDate: string) =>
      `Renewal paid. Your new term starts on ${startDate}.`,
    canceled: "Checkout not completed. Nothing was charged.",
  },
  /** DRAFT (07 D134). */
  chargeLine:
    "We charge your card on the renewal date, before your current term ends (at most about a day before).",
  /** PriceChangeCard (owner answers Q-239, Q-240; DRAFT, OQ-28): information, the renewal date and Decline. */
  priceChange: {
    header: "New renewal price",
    /** `breakdown` is priceWithBreakdown's. */
    changed: (handle: string, breakdown: string, oldTotal: string) =>
      `@${handle} changed the renewal price to ${breakdown}, up from ${oldTotal}.`,
    applies: (date: string, total: string) =>
      `Your renewal on ${date} will be charged ${total}. You don't need to do anything.`,
    extended: (endDate: string) =>
      `To give you 45 days' notice, we extended your current term to ${endDate} at no charge.`,
    optOut: (date: string, endDate: string) =>
      `Don't want to renew at this price? Decline before ${date} and auto-renewal turns off. Your license stays valid until ${endDate}.`,
    decline: "Decline",
  },
  /** The decline notice (04 §11.11; 07 D137; OQ-53): acknowledging it is the decline; dismissing it decides nothing. */
  declineNotice: {
    title: "Decline the new renewal price?",
    body: (total: string, endDate: string) =>
      `Declining turns off auto-renewal right away, so we won't renew your license or charge you ${total}. Your license stays valid until ${endDate}. Until then you can still renew at ${total} from this page, and if you don't, we'll hold the video for you for 30 days after your license ends.`,
    confirm: "Decline and turn off auto-renewal",
    cancel: "Not now",
    pending: "Declining…",
    done: "New price declined. Auto-renewal is off.",
    /** 04 §11.10. */
    notActionable:
      "This price change was already answered or replaced. We've refreshed the page.",
  },
  /** 04 §11.11's decrease lines. */
  decrease: {
    applied: (total: string) =>
      `Good news: your renewal price went down to ${total}.`,
    fromNextTerm: (total: string, locked: string) =>
      `Your renewal price goes down to ${total} from your next term. Your upcoming renewal stays at ${locked}.`,
  },
  /** /dashboard/licenses (01 §3.0, 04 §11.12). */
  creator: {
    on: (date: string) => `Auto-renew on · renews ${date}`,
    off: "Auto-renew off",
    reserved: (date: string) => `Reserved until ${date}`,
    ended: "Ended",
  },
} as const;

/** 07 D133: every {interval} in renewal copy. */
export function renewalIntervalLabel(
  termKey: RenewableTermKey,
): "every 30 days" | "every 6 months" | "every year" {
  const labels = {
    d30: "every 30 days",
    m6: "every 6 months",
    y1: "every year",
  } as const;
  return labels[termKey];
}

const day = (at: Date | string) => formatPostDate(new Date(at));

/**
 * The renewal price a chain states, on My licenses and in every renewal email (04 §9.37): with auto-renewal on, what it
 * charges (the locked price once the term's renewal row is open, I37, else the agreed one); off, what renewing costs now.
 */
export const renewalPriceOf = (v: RenewalView): RenewalPrice | null =>
  v.autoRenew ? (v.lockedPrice ?? v.agreedPrice) : v.currentPrice;

/**
 * Whether the view's panel carries the page's primary (05 WF-15: one per state): Pay now in payment_needed, at the open
 * row's locked amount. P22g adds Renew now and Renew for (a new price has no Accept since owner answer Q-239).
 */
export const renewalHasPrimary = (v: RenewalView): boolean =>
  v.displayState === "payment_needed" && v.lockedPrice !== null;

/** "CA$5,197.50", or nothing without a price. */
export const totalOf = (p: RenewalPrice | null) =>
  p ? formatMoney(p.totalCents, p.currency) : "";

/** The day a view's term ended: when it was revoked, else its end. */
const endedDay = (v: RenewalView) => day(v.revokedAt ?? v.endsAt ?? v.startsAt);

/** {respond_by}: the open increase's deadline in the viewer's zone, or null without one. */
const respondByText = (v: RenewalView, timeZone: string) =>
  v.pendingChange?.respondBy
    ? formatDeadline(new Date(v.pendingChange.respondBy), timeZone)
    : null;

/** The states whose rows need the buyer and sort first on My licenses (04 §9.37); a new price doesn't (Q-239). */
const NEEDS_BUYER: ReadonlySet<RenewalDisplayState> = new Set([
  "payment_needed",
  "reserved",
]);
export const needsBuyer = (state: RenewalDisplayState) =>
  NEEDS_BUYER.has(state);

/** "CA$5,197.50 (license CA$4,725.00 + service fee CA$472.50)". */
export function priceWithBreakdown(p: RenewalPrice): string {
  return `${formatMoney(p.totalCents, p.currency)} (license ${formatMoney(p.licensePriceCents, p.currency)} + service fee ${formatMoney(p.platformFeeCents, p.currency)})`;
}

/**
 * A license's renewal state (01 §4.9, 03 §5.6), in this precedence: a revoked term or an ended plan → ended; a reserved
 * plan before its reservation ends → reserved; no plan → not_renewable while the term runs or has no end, else ended
 * (not_renewable is a standard license, 07 D133); a term that has ended → ended (nothing renews or holds it until P22g);
 * an auto renewal row the buyer must pay themselves (isPaymentNeeded: waiting on them, or a decline Pay now fixes) →
 * payment_needed; auto-renewal on with a pending increase →
 * price_change_pending; then auto_renew_on or auto_renew_off.
 */
export function renewalDisplayState(
  i: RenewalDisplayInput,
  now: Date,
): RenewalDisplayState {
  const { term, plan } = i;
  if (term.revokedAt !== null && term.revokedAt <= now) return "ended";
  if (plan?.status === "ended") return "ended";
  if (
    plan?.status === "reserved" &&
    i.reservation &&
    now < i.reservation.endsAt
  )
    return "reserved";
  const running = term.endsAt === null || now < term.endsAt;
  if (!plan) return running ? "not_renewable" : "ended";
  if (!running) return "ended";
  if (i.openRenewal && isPaymentNeeded(i.openRenewal)) return "payment_needed";
  if (
    plan.autoRenew &&
    i.openProposal?.status === "pending" &&
    i.openProposal.direction === "increase"
  )
    return "price_change_pending";
  return plan.autoRenew ? "auto_renew_on" : "auto_renew_off";
}

/** The status line for a state: the renewal date (= ends_at) beside the auto-renewal status, while a chain's term runs. */
function statusLineFor(
  state: RenewalDisplayState,
  endsAt: Date | string | null,
): string | null {
  if (endsAt === null) return null;
  switch (state) {
    case "auto_renew_on":
    case "price_change_pending":
    case "payment_needed":
      return RENEWAL_COPY.statusLine.on(day(endsAt));
    case "auto_renew_off":
      return RENEWAL_COPY.statusLine.off(day(endsAt));
    case "not_renewable":
    case "reserved":
    case "ended":
      return null;
  }
}

/** 07 D134's line: "Renews on {renewal_date} · Auto-renewal on" / "Ends on {end_date} · Auto-renewal off", or null. */
export function renewalStatusLine(
  i: RenewalDisplayInput,
  now: Date,
): string | null {
  return statusLineFor(renewalDisplayState(i, now), i.term.endsAt);
}

/** /dashboard/licenses' Renewal pill for a chain's current term (01 §3.0, 04 §11.12); null for a standard license. */
export function creatorRenewalLabel(
  i: RenewalDisplayInput,
  now: Date,
): RenewalPill | null {
  const c = RENEWAL_COPY.creator;
  switch (renewalDisplayState(i, now)) {
    case "not_renewable":
      return null;
    case "ended":
      return { label: c.ended, tone: "neutral" };
    case "reserved":
      // renewalDisplayState reads reserved only while a reservation runs.
      return {
        label: c.reserved(day(i.reservation?.endsAt ?? now)),
        tone: "awaiting",
      };
    case "auto_renew_off":
      return { label: c.off, tone: "neutral", dot: "hollow" };
    case "auto_renew_on":
    case "price_change_pending":
    case "payment_needed":
      // A chain's term always ends (I35).
      return {
        label: c.on(day(i.term.endsAt ?? now)),
        tone: "neutral",
        dot: "solid",
      };
  }
}

/** The renewal payment wasn't attempted for a reason the buyer can't see as a decline (07 D136). */
const NOT_CHARGED_CODES = ["notice_guard", "accepted_after_charge_slot"];

function sentenceFor(v: RenewalView): string | null {
  const s = RENEWAL_COPY.sentence;
  switch (v.displayState) {
    case "auto_renew_on":
      return v.endsAt
        ? s.autoRenewOn(day(v.endsAt), totalOf(renewalPriceOf(v)))
        : null;
    case "price_change_pending": {
      const on = v.pendingChange?.respondBy;
      return on
        ? s.priceChangePending(
            day(on),
            totalOf(v.pendingChange?.newPrice ?? null),
          )
        : null;
    }
    case "payment_needed": {
      const end = v.endsAt ? day(v.endsAt) : "";
      return v.renewalLastDeclineCode &&
        NOT_CHARGED_CODES.includes(v.renewalLastDeclineCode)
        ? s.paymentNotCharged(totalOf(renewalPriceOf(v)), end)
        : s.paymentNeeded(end);
    }
    case "auto_renew_off":
      return null; // the status line already says it (Q-218)
    case "not_renewable":
      return v.endsAt ? s.endsOn(day(v.endsAt)) : s.noEndDate;
    case "reserved":
      return v.reservationEndsAt ? s.reserved(day(v.reservationEndsAt)) : null;
    case "ended":
      return v.revokedAt && v.planId ? s.revokedChain : s.endedOn(endedDay(v));
  }
}

/** payment_needed's reason line (05 §4.10 callout 12), by the failure's variant; none to confirm (its sentence says it) or
 * for a transient error or an untouched row. */
function paymentReasonLine(code: string | null): string | null {
  const r = RENEWAL_COPY.reason;
  switch (paymentFailureVariant(code)) {
    case "confirm":
      return null;
    case "needs_authentication":
      return r.confirmPayment;
    case "new_card":
      return r.newCard;
    case "soft":
      // No decline to name: an untouched row or Q-233's transient error.
      return code === null || code === TRANSIENT_CODE ? null : r.declined;
  }
}

function reasonLineFor(v: RenewalView, timeZone: string): string | null {
  if (v.displayState === "payment_needed") {
    return paymentReasonLine(v.renewalLastDeclineCode);
  }
  if (v.displayState !== "auto_renew_off" && v.displayState !== "reserved")
    return null;
  const r = RENEWAL_COPY.reason;
  const offered = totalOf(v.currentPrice);
  switch (v.autoRenewOffReason) {
    case null:
      return v.displayState === "auto_renew_off" ? r.neverOn : null;
    case "buyer_turned_off":
      return v.autoRenewChangedAt
        ? r.buyer_turned_off(day(v.autoRenewChangedAt))
        : null;
    case "price_increase_declined":
      return r.price_increase_declined(offered);
    case "price_increase_not_answered": {
      const respondBy = respondByText(v, timeZone);
      return respondBy
        ? r.price_increase_not_answered(respondBy, offered)
        : null;
    }
    case "payment_failed":
      return r.payment_failed;
    case "creator_unavailable":
      return r.creator_unavailable(v.creatorHandle);
    case "video_unavailable":
      return r.video_unavailable;
    case "license_revoked":
      return r.license_revoked;
  }
}

function factsFor(v: RenewalView): RenewalFact[] {
  const f = RENEWAL_COPY.facts;
  const price = (p: RenewalPrice | null): RenewalFact[] =>
    p ? [{ label: f.renewalPrice, value: priceWithBreakdown(p) }] : [];
  const end = v.endsAt ? day(v.endsAt) : f.noEndDate;
  switch (v.displayState) {
    case "auto_renew_on":
    case "price_change_pending":
    case "payment_needed":
      return [
        { label: f.autoRenewal, value: f.on },
        ...price(renewalPriceOf(v)),
        { label: f.renewsOn, value: end },
        ...(v.displayState === "payment_needed"
          ? [{ label: f.payBy, value: end }]
          : []),
      ];
    case "auto_renew_off":
      return [
        { label: f.autoRenewal, value: f.off },
        ...price(renewalPriceOf(v)),
        { label: f.ends, value: end },
      ];
    case "not_renewable":
      return [{ label: f.ends, value: end }];
    case "reserved":
      return [
        {
          label: f.reservedUntil,
          value: v.reservationEndsAt ? day(v.reservationEndsAt) : "",
        },
        ...price(v.currentPrice),
      ];
    case "ended":
      return [{ label: f.ended, value: endedDay(v) }];
  }
}

/** The line under the facts: the charge line while auto-renewal is on; payment_needed's helper once no try is left. */
function noteFor(v: RenewalView, on: boolean): string | null {
  if (on) return RENEWAL_COPY.chargeLine;
  if (
    v.displayState === "payment_needed" &&
    v.renewalNextAttemptAt === null &&
    v.endsAt
  ) {
    return RENEWAL_COPY.noMoreTries(day(v.endsAt));
  }
  return null;
}

/**
 * Every string a RenewalView shows (04 §9.37, §11.11). `timeZone` is the viewer's, for {respond_by}; a server render
 * names it in UTC until P22f passes the viewer's zone (no state that prints it is reachable before P22f).
 */
export function renewalDisplayCopy(
  v: RenewalView,
  { timeZone = "UTC" }: { timeZone?: string } = {},
): RenewalDisplayCopy {
  const on =
    v.displayState === "auto_renew_on" ||
    v.displayState === "price_change_pending";
  return {
    pill: RENEWAL_COPY.pills[v.displayState],
    statusLine: statusLineFor(v.displayState, v.endsAt),
    sentence: sentenceFor(v),
    reasonLine: reasonLineFor(v, timeZone),
    facts: factsFor(v),
    lockLine:
      on && v.lockedPrice && v.endsAt
        ? RENEWAL_COPY.priceLocked(totalOf(v.lockedPrice), day(v.endsAt))
        : null,
    note: noteFor(v, on),
    decreaseLine: decreaseLineFor(v),
    priceChange: priceChangeFor(v),
  };
}

function decreaseLineFor(v: RenewalView): string | null {
  const d = v.recentDecrease;
  if (!d || !v.autoRenew) return null;
  const total = totalOf(d.newPrice);
  return d.fromNextTerm
    ? RENEWAL_COPY.decrease.fromNextTerm(
        total,
        totalOf(v.lockedPrice ?? v.agreedPrice),
      )
    : RENEWAL_COPY.decrease.applied(total);
}

function priceChangeFor(v: RenewalView): PriceChangeCopy | null {
  const p = v.proposal;
  if (v.displayState !== "price_change_pending" || !p) return null;
  const c = RENEWAL_COPY.priceChange;
  const date = day(p.appliesOn);
  const total = totalOf(p.newPrice);
  const endDate = v.endsAt ? day(v.endsAt) : date;
  return {
    changed: c.changed(
      v.creatorHandle,
      priceWithBreakdown(p.newPrice),
      totalOf(p.oldPrice),
    ),
    applies: c.applies(date, total),
    extended: p.extended ? c.extended(endDate) : null,
    optOut: c.optOut(date, endDate),
    noticeBody: RENEWAL_COPY.declineNotice.body(total, endDate),
  };
}
