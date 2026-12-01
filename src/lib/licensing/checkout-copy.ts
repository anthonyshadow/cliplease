import { APP_NAME } from "@/lib/app-name";

// The checkout's words (05 §10 S28): the dev fake checkout's page, and from P25 the Stripe Checkout line items (05 §4.2
// "ClipLease service fee"). Pure.

export const CHECKOUT_COPY = {
  /** 05 §10 callout 2 *(proposed)*; dev and test only. */
  fakeBanner: "Fake checkout. Development only. No card is used.",
  fakeTitle: "Fake checkout",
  license: "License",
  serviceFee: `${APP_NAME} service fee`,
  total: "Total",
  /** `total` is formatMoney's: "Pay CA$1,732.50". */
  pay: (total: string) => `Pay ${total}`,
  cancel: "Cancel",
  /** 02 §5.8, 07 D35: the session ends unpaid. */
  letItExpire: "Let it expire",
  /** The unpaid hold (owner answer Q-176): the same words on standard and exclusive rows. `time` is formatDuration's. */
  holdClock: (time: string) => `Reserved for you · ${time}`,
  holdEnding: "Your reservation ends in 1 minute.",
  holdExtend: "Extend 10 minutes",
  holdExtending: "Extending…",
  holdEnded: "Your reservation ended. Extend it to keep going.",
  holdTaken: "Someone else has reserved this video. Nothing was charged.",
  sessionEnded: "This checkout has ended. Nothing was charged.",
  /** The dev card update (owner answer Q-231): development and test only, like the fake checkout. */
  cardUpdate: {
    title: "Fake card update",
    banner: "Fake card update. Development only. No card is used.",
    /** `card` is cardLabel's: "Visa •••• 4242". */
    saved: (card: string) => `Saved card: ${card}`,
    brand: "New card brand",
    send: "Send card update",
    sent: "Card update sent.",
  },
  /** A renewal's recovery Checkout (owner answer Q-230: 05 §8's renewal mode; 07 D120). */
  renewal: {
    /** The page's heading (`name` the video's title) and Stripe's line item (`name` licenseLineLabel's). */
    label: (name: string) => `Renewal · ${name}`,
    /** Under the heading: every renewal is exclusive (07 D133). `scope` is scopeLabel's. */
    line: (scope: string) => `Exclusive license · ${scope}`,
    /** `code` is the renewed term's. */
    noHold: (code: string) => `Charged now, no hold. Renews ${code}.`,
  },
} as const;
