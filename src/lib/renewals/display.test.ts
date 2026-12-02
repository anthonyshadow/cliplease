import { describe, expect, it } from "vitest";
import type { RenewalDisplayState } from "@/lib/domain/values";
import {
  AGREED_PRICE,
  renewalView,
} from "../../../tests/helpers/renewal-view-fixtures";
import {
  creatorRenewalLabel,
  priceWithBreakdown,
  RENEWAL_COPY,
  type RenewalDisplayInput,
  type RenewalView,
  renewalDisplayCopy,
  renewalDisplayState,
  renewalHasPrimary,
  renewalIntervalLabel,
  renewalStatusLine,
  renewOfferOf,
} from "./display";
import type { RenewalPrice } from "./price";

// 01 §4.9; 04 §9.9, §9.37, §11.11, §11.12; 07 D117, D133, D134, D136, D138; the owner's Q-218 and Q-219. The worked
// example: an exclusive 1-year term from 20 Nov 2026 15:00 UTC to 20 Nov 2027 15:00 UTC, read on 15 Jan 2027.

const ENDS = new Date("2027-11-20T15:00:00Z");
const NOW = new Date("2027-01-15T12:00:00Z");

/** The worked example's chain, auto-renewal off, nothing open. */
const input = (
  over: Partial<RenewalDisplayInput> = {},
): RenewalDisplayInput => ({
  term: { termKey: "y1", exclusive: true, endsAt: ENDS, revokedAt: null },
  plan: { status: "active", autoRenew: false },
  openRenewal: null,
  openProposal: null,
  reservation: null,
  ...over,
});
const on = { status: "active", autoRenew: true } as const;

const INCREASED: RenewalPrice = {
  currency: "cad",
  licensePriceCents: 519_750,
  platformFeeCents: 51_975,
  totalCents: 571_725,
};

const AGREED = AGREED_PRICE;
const view = renewalView;

describe("renewalDisplayState (01 §4.9, 03 §5.6)", () => {
  it.each<[string, Partial<RenewalDisplayInput>, RenewalDisplayState]>([
    ["auto-renewal on", { plan: on }, "auto_renew_on"],
    ["auto-renewal off (never on)", {}, "auto_renew_off"],
    [
      "a pending increase with auto-renewal on",
      {
        plan: on,
        openProposal: { status: "pending", direction: "increase" },
      },
      "price_change_pending",
    ],
    [
      "an auto renewal row waiting on the buyer",
      {
        plan: on,
        openRenewal: {
          origin: "auto_renewal",
          renewalBuyerActionAt: new Date("2027-01-10T06:30:00Z"),
          renewalLastDeclineCode: "authentication_required",
        },
      },
      "payment_needed",
    ],
    [
      "a reserved plan before its reservation ends",
      {
        plan: { status: "reserved", autoRenew: false },
        reservation: { endsAt: new Date("2027-02-01T00:00:00Z") },
      },
      "reserved",
    ],
    ["an ended plan", { plan: { status: "ended", autoRenew: false } }, "ended"],
    [
      "a revoked term",
      {
        term: { termKey: "y1", exclusive: true, endsAt: ENDS, revokedAt: NOW },
      },
      "ended",
    ],
    [
      "a standard 1-year license",
      {
        plan: null,
        term: {
          termKey: "y1",
          exclusive: false,
          endsAt: ENDS,
          revokedAt: null,
        },
      },
      "not_renewable",
    ],
    [
      "a standard perpetual license",
      {
        plan: null,
        term: {
          termKey: "perpetual",
          exclusive: false,
          endsAt: null,
          revokedAt: null,
        },
      },
      "not_renewable",
    ],
    [
      "a standard license that has ended",
      {
        plan: null,
        term: {
          termKey: "d30",
          exclusive: false,
          endsAt: new Date("2027-01-01T00:00:00Z"),
          revokedAt: null,
        },
      },
      "ended",
    ],
  ])("%s → %s", (_name, over, state) => {
    expect(renewalDisplayState(input(over), NOW)).toBe(state);
  });

  it("orders the states: revoked beats reserved", () => {
    expect(
      renewalDisplayState(
        input({
          term: {
            termKey: "y1",
            exclusive: true,
            endsAt: ENDS,
            revokedAt: NOW,
          },
          plan: { status: "reserved", autoRenew: false },
          reservation: { endsAt: new Date("2027-02-01T00:00:00Z") },
        }),
        NOW,
      ),
    ).toBe("ended");
  });

  it("orders the states: reserved beats payment_needed", () => {
    expect(
      renewalDisplayState(
        input({
          plan: { status: "reserved", autoRenew: true },
          reservation: { endsAt: new Date("2027-02-01T00:00:00Z") },
          openRenewal: {
            origin: "auto_renewal",
            renewalBuyerActionAt: NOW,
            renewalLastDeclineCode: null,
          },
        }),
        NOW,
      ),
    ).toBe("reserved");
  });

  it("orders the states: payment_needed beats price_change_pending", () => {
    expect(
      renewalDisplayState(
        input({
          plan: on,
          openRenewal: {
            origin: "auto_renewal",
            renewalBuyerActionAt: NOW,
            renewalLastDeclineCode: null,
          },
          openProposal: { status: "pending", direction: "increase" },
        }),
        NOW,
      ),
    ).toBe("payment_needed");
  });

  it("keeps a scheduled increase, a decrease and an off-chain pending increase out of price_change_pending", () => {
    expect(
      renewalDisplayState(
        input({
          plan: on,
          openProposal: { status: "scheduled", direction: "increase" },
        }),
        NOW,
      ),
    ).toBe("auto_renew_on");
    expect(
      renewalDisplayState(
        input({
          plan: on,
          openProposal: { status: "pending", direction: "decrease" },
        }),
        NOW,
      ),
    ).toBe("auto_renew_on");
    expect(
      renewalDisplayState(
        input({ openProposal: { status: "pending", direction: "increase" } }),
        NOW,
      ),
    ).toBe("auto_renew_off");
  });

  it("a manual renewal row never reads payment_needed", () => {
    expect(
      renewalDisplayState(
        input({
          openRenewal: {
            origin: "manual_renewal",
            renewalBuyerActionAt: NOW,
            renewalLastDeclineCode: null,
          },
        }),
        NOW,
      ),
    ).toBe("auto_renew_off");
  });

  it("is ended at the boundaries: now = ends_at, and now = the reservation's end", () => {
    expect(renewalDisplayState(input({ plan: on }), ENDS)).toBe("ended");
    const reservationEnds = new Date("2027-12-20T15:00:00Z");
    expect(
      renewalDisplayState(
        input({
          plan: { status: "reserved", autoRenew: false },
          reservation: { endsAt: reservationEnds },
        }),
        reservationEnds,
      ),
    ).toBe("ended");
  });
});

describe("renewalStatusLine (07 D134)", () => {
  it("reads the renewal date beside auto-renewal on", () => {
    expect(renewalStatusLine(input({ plan: on }), NOW)).toBe(
      "Renews on 20 Nov 2027 · Auto-renewal on",
    );
  });

  it("reads the end date beside auto-renewal off", () => {
    expect(renewalStatusLine(input(), NOW)).toBe(
      "Ends on 20 Nov 2027 · Auto-renewal off",
    );
  });

  it("is on for price_change_pending and payment_needed", () => {
    expect(
      renewalStatusLine(
        input({
          plan: on,
          openProposal: { status: "pending", direction: "increase" },
        }),
        NOW,
      ),
    ).toBe("Renews on 20 Nov 2027 · Auto-renewal on");
    expect(
      renewalStatusLine(
        input({
          plan: on,
          openRenewal: {
            origin: "auto_renewal",
            renewalBuyerActionAt: NOW,
            renewalLastDeclineCode: null,
          },
        }),
        NOW,
      ),
    ).toBe("Renews on 20 Nov 2027 · Auto-renewal on");
  });

  it("is null for a standard license, a reserved chain and an ended one", () => {
    expect(
      renewalStatusLine(
        input({
          plan: null,
          term: {
            termKey: "y1",
            exclusive: false,
            endsAt: ENDS,
            revokedAt: null,
          },
        }),
        NOW,
      ),
    ).toBeNull();
    expect(
      renewalStatusLine(
        input({
          plan: { status: "reserved", autoRenew: false },
          reservation: { endsAt: new Date("2027-12-20T15:00:00Z") },
        }),
        new Date("2027-12-01T00:00:00Z"),
      ),
    ).toBeNull();
    expect(renewalStatusLine(input(), ENDS)).toBeNull();
  });
});

describe("creatorRenewalLabel (01 §3.0, 04 §11.12)", () => {
  it.each<[string, Partial<RenewalDisplayInput>, Date, unknown]>([
    [
      "on",
      { plan: on },
      NOW,
      {
        label: "Auto-renew on · renews 20 Nov 2027",
        tone: "neutral",
        dot: "solid",
      },
    ],
    [
      "on with a pending increase",
      { plan: on, openProposal: { status: "pending", direction: "increase" } },
      NOW,
      {
        label: "Auto-renew on · renews 20 Nov 2027",
        tone: "neutral",
        dot: "solid",
      },
    ],
    [
      "off",
      {},
      NOW,
      { label: "Auto-renew off", tone: "neutral", dot: "hollow" },
    ],
    [
      "reserved",
      {
        plan: { status: "reserved", autoRenew: false },
        reservation: { endsAt: new Date("2027-12-20T15:00:00Z") },
      },
      new Date("2027-12-01T00:00:00Z"),
      { label: "Reserved until 20 Dec 2027", tone: "awaiting" },
    ],
    ["the term over", {}, ENDS, { label: "Ended", tone: "neutral" }],
    [
      "revoked",
      {
        term: { termKey: "y1", exclusive: true, endsAt: ENDS, revokedAt: NOW },
      },
      NOW,
      { label: "Ended", tone: "neutral" },
    ],
    [
      "a standard license",
      {
        plan: null,
        term: {
          termKey: "y1",
          exclusive: false,
          endsAt: ENDS,
          revokedAt: null,
        },
      },
      NOW,
      null,
    ],
  ])("%s", (_name, over, now, label) => {
    expect(creatorRenewalLabel(input(over), now)).toEqual(label);
  });
});

describe("renewalDisplayCopy (04 §9.37, §11.11)", () => {
  it("auto_renew_off (never on): the pill and the status line, no repeated sentence (Q-218), the never-on line (Q-219)", () => {
    const copy = renewalDisplayCopy(view());
    expect(copy).toEqual({
      pill: { label: "Auto-renew off", tone: "neutral", dot: "hollow" },
      statusLine: "Ends on 20 Nov 2027 · Auto-renewal off",
      sentence: null,
      reasonLine: "You didn't turn on auto-renewal.",
      facts: [
        { label: "Auto-renewal", value: "Off" },
        {
          label: "Renewal price",
          value: "CA$5,197.50 (license CA$4,725.00 + service fee CA$472.50)",
        },
        { label: "Ends", value: "20 Nov 2027" },
      ],
      lockLine: null,
      note: null,
      decreaseLine: null,
      priceChange: null,
    });
  });

  it('auto_renew_off reads the same for a 30-day and a 6-month chain, never "It doesn\'t renew."', () => {
    for (const [termKey, endsAt] of [
      ["d30", "2026-12-20T15:00:00.000Z"],
      ["m6", "2027-05-20T15:00:00.000Z"],
    ] as const) {
      const copy = renewalDisplayCopy(
        view({ termKey, endsAt, renewalDate: endsAt }),
      );
      expect(copy.pill.label).toBe("Auto-renew off");
      expect(copy.statusLine).toBe(
        `Ends on ${termKey === "d30" ? "20 Dec 2026" : "20 May 2027"} · Auto-renewal off`,
      );
      expect(JSON.stringify(copy)).not.toMatch(/It doesn.t renew/);
    }
  });

  it("auto_renew_on: the renewal date and total, the agreed price and the charge line", () => {
    const copy = renewalDisplayCopy(
      view({ displayState: "auto_renew_on", autoRenew: true }),
    );
    expect(copy.pill).toEqual({
      label: "Auto-renew on",
      tone: "neutral",
      dot: "solid",
    });
    expect(copy.statusLine).toBe("Renews on 20 Nov 2027 · Auto-renewal on");
    expect(copy.sentence).toBe(
      "Renews automatically on 20 Nov 2027 for CA$5,197.50.",
    );
    expect(copy.reasonLine).toBeNull();
    expect(copy.facts).toEqual([
      { label: "Auto-renewal", value: "On" },
      {
        label: "Renewal price",
        value: "CA$5,197.50 (license CA$4,725.00 + service fee CA$472.50)",
      },
      { label: "Renews on", value: "20 Nov 2027" },
    ]);
    expect(copy.note).toBe(
      "We charge your card on the renewal date, before your current term ends (at most about a day before).",
    );
  });

  it("auto_renew_on before the lock: no lock line; after it: the locked price in the sentence, the row and the lock line (Q-227)", () => {
    expect(
      renewalDisplayCopy(
        view({ displayState: "auto_renew_on", autoRenew: true }),
      ).lockLine,
    ).toBeNull();
    // A higher agreed price after the lock (P22f's applied change) never moves the locked one (I37).
    const locked = renewalDisplayCopy(
      view({
        displayState: "auto_renew_on",
        autoRenew: true,
        agreedPrice: {
          currency: "cad",
          licensePriceCents: 525_000,
          platformFeeCents: 52_500,
          totalCents: 577_500,
        },
        lockedPrice: AGREED_PRICE,
      }),
    );
    expect(locked.sentence).toBe(
      "Renews automatically on 20 Nov 2027 for CA$5,197.50.",
    );
    expect(locked.facts[1]).toEqual({
      label: "Renewal price",
      value: "CA$5,197.50 (license CA$4,725.00 + service fee CA$472.50)",
    });
    expect(locked.lockLine).toBe(
      "Price locked: CA$5,197.50, renews on 20 Nov 2027.",
    );
  });

  it("no lock line once auto-renewal is off, even with a row still open", () => {
    expect(
      renewalDisplayCopy(
        view({ displayState: "auto_renew_off", lockedPrice: AGREED_PRICE }),
      ).lockLine,
    ).toBeNull();
  });

  it("price_change_pending: the renewal goes ahead at the new price on its date, nothing asked (owner answer Q-239)", () => {
    const copy = renewalDisplayCopy(
      view({
        displayState: "price_change_pending",
        autoRenew: true,
        pendingChange: {
          newPrice: INCREASED,
          respondBy: "2027-08-31T15:00:00.000Z",
        },
      }),
    );
    expect(copy.pill).toEqual({
      label: "New price",
      tone: "neutral",
      dot: "solid",
    });
    expect(copy.sentence).toBe(
      "Renews automatically on 31 Aug 2027 at the new price, CA$5,717.25.",
    );
    expect(copy.facts[1]?.value).toBe(
      "CA$5,197.50 (license CA$4,725.00 + service fee CA$472.50)",
    );
  });

  it("payment_needed: Pay by the end date, and 07 D136's variant", () => {
    const copy = renewalDisplayCopy(
      view({ displayState: "payment_needed", autoRenew: true }),
    );
    expect(copy.pill).toEqual({ label: "Payment needed", tone: "awaiting" });
    expect(copy.statusLine).toBe("Renews on 20 Nov 2027 · Auto-renewal on");
    expect(copy.sentence).toBe(
      "Your renewal payment didn't go through. Pay by 20 Nov 2027 to keep your license.",
    );
    expect(copy.facts.at(-1)).toEqual({
      label: "Pay by",
      value: "20 Nov 2027",
    });
    // No off-session attempt left (the fixture's renewalNextAttemptAt is null): 07 D136's helper.
    expect(copy.note).toBe(
      "We won't charge this card again automatically. Pay by 20 Nov 2027 to keep your license.",
    );
    expect(
      renewalDisplayCopy(
        view({
          displayState: "payment_needed",
          autoRenew: true,
          renewalLastDeclineCode: "insufficient_funds",
          renewalNextAttemptAt: "2027-11-20T08:30:00.000Z",
        }),
      ).note,
    ).toBeNull();
    for (const code of ["notice_guard", "accepted_after_charge_slot"]) {
      expect(
        renewalDisplayCopy(
          view({
            displayState: "payment_needed",
            autoRenew: true,
            renewalLastDeclineCode: code,
          }),
        ).sentence,
      ).toBe(
        "Your renewal wasn't charged automatically. Pay CA$5,197.50 by 20 Nov 2027 to keep your license.",
      );
    }
  });

  it.each<[string | null, string | null]>([
    ["authentication_required", "Your bank asked you to confirm this payment."],
    ["card_reconfirm_required", "Your bank asked you to confirm this payment."],
    ["expired_card", "This card can't be charged. Pay with another card."],
    ["stolen_card", "This card can't be charged. Pay with another card."],
    ["no_saved_card", "This card can't be charged. Pay with another card."],
    ["insufficient_funds", "Your bank declined this payment."],
    ["some_new_code", "Your bank declined this payment."],
    ["notice_guard", null],
    ["transient_error", null],
  ])(
    "payment_needed's reason line for %s (05 §4.10 callout 12)",
    (code, line) => {
      expect(
        renewalDisplayCopy(
          view({
            displayState: "payment_needed",
            autoRenew: true,
            renewalLastDeclineCode: code,
          }),
        ).reasonLine,
      ).toBe(line);
    },
  );

  it("reserved: until the reservation's end, at the price on offer", () => {
    const copy = renewalDisplayCopy(
      view({
        displayState: "reserved",
        autoRenewOffReason: "payment_failed",
        reservationEndsAt: "2027-12-20T15:00:00.000Z",
      }),
    );
    expect(copy.pill).toEqual({ label: "Reserved for you", tone: "awaiting" });
    expect(copy.statusLine).toBeNull();
    expect(copy.sentence).toBe("Reserved for you until 20 Dec 2027.");
    expect(copy.reasonLine).toBe("Your renewal payment didn't go through.");
    expect(copy.facts).toEqual([
      { label: "Reserved until", value: "20 Dec 2027" },
      {
        label: "Renewal price",
        value: "CA$5,197.50 (license CA$4,725.00 + service fee CA$472.50)",
      },
    ]);
  });

  it("ended: the end date, no status line, no reason line", () => {
    const copy = renewalDisplayCopy(view({ displayState: "ended" }));
    expect(copy.pill).toEqual({ label: "Ended", tone: "neutral" });
    expect(copy.statusLine).toBeNull();
    expect(copy.sentence).toBe("Ended on 20 Nov 2027.");
    expect(copy.reasonLine).toBeNull();
    expect(copy.facts).toEqual([{ label: "Ended", value: "20 Nov 2027" }]);
  });

  it("a revoked chain: «Ended» and 04's sentence, without the duplicate reason line", () => {
    const copy = renewalDisplayCopy(
      view({
        displayState: "ended",
        revokedAt: "2027-01-10T09:00:00.000Z",
        autoRenewOffReason: "license_revoked",
      }),
    );
    expect(copy.pill.label).toBe("Ended");
    expect(copy.sentence).toBe("This license was revoked, so it won't renew.");
    expect(copy.reasonLine).toBeNull();
  });

  it('a standard 1-year license: «Doesn\'t renew» "Ends on {end_date}.", no status line; perpetual "No end date."', () => {
    const standard = view({
      planId: null,
      displayState: "not_renewable",
      renewalDate: null,
      lockDate: null,
      agreedPrice: null,
      currentPrice: null,
    });
    const copy = renewalDisplayCopy(standard);
    expect(copy).toEqual({
      pill: { label: "Doesn't renew", tone: "neutral", dot: "hollow" },
      statusLine: null,
      sentence: "Ends on 20 Nov 2027.",
      reasonLine: null,
      facts: [{ label: "Ends", value: "20 Nov 2027" }],
      lockLine: null,
      note: null,
      decreaseLine: null,
      priceChange: null,
    });
    const perpetual = renewalDisplayCopy({
      ...standard,
      termKey: "perpetual",
      endsAt: null,
    });
    expect(perpetual.sentence).toBe("No end date.");
    expect(perpetual.facts).toEqual([{ label: "Ends", value: "No end date" }]);
  });

  it.each<[RenewalView["autoRenewOffReason"], Partial<RenewalView>, string]>([
    [
      "buyer_turned_off",
      { autoRenewChangedAt: "2027-01-02T10:00:00.000Z" },
      "You turned off auto-renewal on 2 Jan 2027.",
    ],
    [
      "price_increase_declined",
      { currentPrice: INCREASED },
      "You declined the new price, so auto-renewal turned off. You can still renew at CA$5,717.25.",
    ],
    [
      "price_increase_not_answered",
      {
        currentPrice: INCREASED,
        pendingChange: {
          newPrice: INCREASED,
          respondBy: "2027-08-31T15:00:00.000Z",
        },
      },
      "Auto-renewal turned off after a price change. You can still renew at CA$5,717.25.",
    ],
    ["payment_failed", {}, "Your renewal payment didn't go through."],
    [
      "creator_unavailable",
      {},
      "@maya.films can't receive payments right now, so this renewal didn't go through. You did nothing wrong.",
    ],
    [
      "video_unavailable",
      {},
      "This video isn't available for licensing anymore.",
    ],
    ["license_revoked", {}, "This license was revoked."],
  ])("the reason line for %s", (reason, over, line) => {
    expect(
      renewalDisplayCopy(view({ autoRenewOffReason: reason, ...over }))
        .reasonLine,
    ).toBe(line);
  });

  it("never prints a bare $", () => {
    const states: RenewalDisplayState[] = [
      "auto_renew_on",
      "price_change_pending",
      "payment_needed",
      "auto_renew_off",
      "not_renewable",
      "reserved",
      "ended",
    ];
    for (const displayState of states) {
      const copy = renewalDisplayCopy(
        view({
          displayState,
          pendingChange: { newPrice: INCREASED, respondBy: NOW.toISOString() },
          reservationEndsAt: "2027-12-20T15:00:00.000Z",
        }),
      );
      expect(JSON.stringify(copy)).not.toMatch(/(^|[^A-Z])\$\d/);
    }
  });
});

describe("renewalIntervalLabel (07 D133)", () => {
  it.each([
    ["d30", "every 30 days"],
    ["m6", "every 6 months"],
    ["y1", "every year"],
  ] as const)("%s → %s", (termKey, label) => {
    expect(renewalIntervalLabel(termKey)).toBe(label);
  });
});

describe("priceWithBreakdown", () => {
  it("is the total with the license and the service fee", () => {
    expect(priceWithBreakdown(AGREED)).toBe(
      "CA$5,197.50 (license CA$4,725.00 + service fee CA$472.50)",
    );
  });

  it("names every pill the gallery shows", () => {
    expect(Object.values(RENEWAL_COPY.pills).map((p) => p.label)).toEqual([
      "Auto-renew on",
      "New price",
      "Payment needed",
      "Auto-renew off",
      "Doesn't renew",
      "Reserved for you",
      "Ended",
    ]);
  });
});

describe("renewalHasPrimary (05 WF-15)", () => {
  it("is Pay now's state with a locked amount, and nothing else yet", () => {
    expect(
      renewalHasPrimary(
        renewalView({
          displayState: "payment_needed",
          lockedPrice: AGREED_PRICE,
        }),
      ),
    ).toBe(true);
    expect(
      renewalHasPrimary(
        renewalView({ displayState: "payment_needed", lockedPrice: null }),
      ),
    ).toBe(false);
    expect(
      renewalHasPrimary(
        renewalView({
          displayState: "auto_renew_on",
          lockedPrice: AGREED_PRICE,
        }),
      ),
    ).toBe(false);
  });
});

describe("the new price and decrease lines (04 §11.11; owner answers Q-239, Q-240)", () => {
  const RAISED = {
    currency: "cad",
    licensePriceCents: 525_000,
    platformFeeCents: 52_500,
    totalCents: 577_500,
  } as const;
  const LOWERED = {
    currency: "cad",
    licensePriceCents: 400_000,
    platformFeeCents: 40_000,
    totalCents: 440_000,
  } as const;
  const pending = (extended: boolean, endsAt = "2027-11-20T15:00:00.000Z") =>
    view({
      displayState: "price_change_pending",
      autoRenew: true,
      endsAt,
      renewalDate: endsAt,
      agreedPrice: RAISED,
      pendingChange: { newPrice: RAISED, respondBy: endsAt },
      proposal: {
        id: "33333333-3333-4333-8333-333333333333",
        newPrice: RAISED,
        oldPrice: AGREED_PRICE,
        appliesOn: endsAt,
        extended,
        declinableNow: true,
      },
    });

  it("a notified increase: the card's lines, no extension, and the decline notice's body", () => {
    const copy = renewalDisplayCopy(pending(false));
    expect(copy.pill).toEqual({
      label: "New price",
      tone: "neutral",
      dot: "solid",
    });
    expect(copy.sentence).toBe(
      "Renews automatically on 20 Nov 2027 at the new price, CA$5,775.00.",
    );
    expect(copy.priceChange).toEqual({
      changed:
        "@maya.films changed the renewal price to CA$5,775.00 (license CA$5,250.00 + service fee CA$525.00), up from CA$5,197.50.",
      applies:
        "Your renewal on 20 Nov 2027 will be charged CA$5,775.00. You don't need to do anything.",
      extended: null,
      optOut:
        "Don't want to renew at this price? Decline before 20 Nov 2027 and auto-renewal turns off. Your license stays valid until 20 Nov 2027.",
      noticeBody:
        "Declining turns off auto-renewal right away, so we won't renew your license or charge you CA$5,775.00. Your license stays valid until 20 Nov 2027. Until then you can still renew at CA$5,775.00 from this page. After it ends, @maya.films can license this video to others.",
    });
  });

  it("after a free extension: the extension line with the new end", () => {
    const copy = renewalDisplayCopy(pending(true, "2027-12-05T15:00:00.000Z"));
    expect(copy.priceChange?.extended).toBe(
      "To give you 45 days' notice, we extended your current term to 5 Dec 2027 at no charge.",
    );
  });

  it("a decrease: applied, or from the next term with the locked renewal named", () => {
    const on = { displayState: "auto_renew_on", autoRenew: true } as const;
    expect(
      renewalDisplayCopy(
        view({
          ...on,
          agreedPrice: LOWERED,
          recentDecrease: { newPrice: LOWERED, fromNextTerm: false },
        }),
      ).decreaseLine,
    ).toBe("Good news: your renewal price went down to CA$4,400.00.");
    expect(
      renewalDisplayCopy(
        view({
          ...on,
          lockedPrice: AGREED_PRICE,
          recentDecrease: { newPrice: LOWERED, fromNextTerm: true },
        }),
      ).decreaseLine,
    ).toBe(
      "Your renewal price goes down to CA$4,400.00 from your next term. Your upcoming renewal stays at CA$5,197.50.",
    );
    expect(
      renewalDisplayCopy(
        view({ recentDecrease: { newPrice: LOWERED, fromNextTerm: false } }),
      ).decreaseLine,
    ).toBeNull();
  });
});

describe("renewOfferOf (07 D121, D122, D133)", () => {
  const off = view({ displayState: "auto_renew_off" });

  it("Renew now with auto-renewal off: not open before the lock, open at it, closed once a Checkout can't get 30 minutes", () => {
    expect(renewOfferOf(off, new Date("2027-10-06T14:59:59Z"))?.window).toBe(
      "not_open",
    );
    const open = renewOfferOf(off, new Date("2027-10-06T15:00:00Z"));
    expect(open).toMatchObject({
      kind: "manual",
      window: "open",
      opensOn: "6 Oct 2027",
      termStartsAt: "2027-11-20T15:00:00.000Z",
      termEndsAt: "2028-11-20T15:00:00.000Z",
    });
    expect(renewOfferOf(off, new Date("2027-11-20T14:30:00Z"))?.window).toBe(
      "open",
    );
    expect(renewOfferOf(off, new Date("2027-11-20T14:30:01Z"))?.window).toBe(
      "closed",
    );
  });

  it("none for a video no longer available, a revoked license, auto-renewal on or a standard license", () => {
    const now = new Date("2027-10-20T15:00:00Z");
    for (const v of [
      view({
        displayState: "auto_renew_off",
        autoRenewOffReason: "video_unavailable",
      }),
      view({
        displayState: "auto_renew_off",
        autoRenewOffReason: "license_revoked",
      }),
      view({ displayState: "auto_renew_on", autoRenew: true }),
      view({ displayState: "not_renewable" }),
    ]) {
      expect(renewOfferOf(v, now)).toBeNull();
    }
  });

  it("Renew for during the reservation: open until 30 minutes before its end, the new term from now", () => {
    const now = new Date("2027-11-25T15:00:00Z");
    const offer = renewOfferOf(
      view({
        displayState: "reserved",
        reservationEndsAt: "2027-12-20T15:00:00.000Z",
      }),
      now,
    );
    expect(offer).toMatchObject({
      kind: "reservation",
      window: "open",
      opensOn: "20 Nov 2027",
      reservedUntil: "20 Dec 2027",
      termStartsAt: now.toISOString(),
      termEndsAt: "2028-11-25T15:00:00.000Z",
    });
  });
});
