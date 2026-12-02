import { describe, expect, it } from "vitest";
import { formatMoney } from "@/lib/format";
import { MAX_TOTAL_CENTS } from "@/lib/pricing/presets";
import {
  decideRenewalPriceChange,
  isOpenIncrease,
  isUnclaimedRenewalRow,
  type ProposalAmounts,
  type ProposalPrice,
  planRenewalPrice,
  proposalNewPrice,
  proposalOldPrice,
  type RenewalPlanPrice,
  renewalPriceFor,
  validateRenewalPrice,
} from "./price";

// 07 D119, D138; the 1-year worked example: license CA$4,725.00 + service fee CA$472.50 = CA$5,197.50.
const PLAN: RenewalPlanPrice = {
  currency: "cad",
  renewalLicensePriceCents: 472_500,
  renewalPlatformFeeCents: 47_250,
  renewalAmountTotalCents: 519_750,
};
const AGREED = {
  currency: "cad",
  licensePriceCents: 472_500,
  platformFeeCents: 47_250,
  totalCents: 519_750,
};
/** An increase to a CA$5,197.50 license at its own fee snapshot (10 %, the CA$2.00 floor): total CA$5,717.25. */
const PROPOSAL: ProposalAmounts = {
  currency: "cad",
  oldLicensePriceCents: 472_500,
  newLicensePriceCents: 519_750,
  newPlatformFeeCents: 51_975,
  newAmountTotalCents: 571_725,
  platformFeeBps: 1000,
  platformFeeMinCents: 200,
};

describe("planRenewalPrice and a proposal's prices (07 D119; Q-239)", () => {
  it("is the plan's agreed price: CA$5,197.50, in the plan's currency", () => {
    const price = planRenewalPrice(PLAN);
    expect(price).toEqual(AGREED);
    expect(formatMoney(price.totalCents, price.currency)).toBe("CA$5,197.50");
    expect(planRenewalPrice({ ...PLAN, currency: "usd" }).currency).toBe("usd");
  });

  it("reads a proposal's new price as stored, and its old one at the proposal's own fee snapshot", () => {
    expect(proposalNewPrice(PROPOSAL)).toEqual({
      currency: "cad",
      licensePriceCents: 519_750,
      platformFeeCents: 51_975,
      totalCents: 571_725,
    });
    expect(proposalOldPrice(PROPOSAL)).toEqual(AGREED);
    // A floor above 10 % shows: the snapshot's, not today's.
    expect(
      proposalOldPrice({
        ...PROPOSAL,
        oldLicensePriceCents: 1_000,
        platformFeeMinCents: 500,
      }).platformFeeCents,
    ).toBe(500);
  });

  it.each<[ProposalPrice["status"], boolean]>([
    ["pending", true],
    ["expired", true],
    ["declined", false],
    ["scheduled", false],
    ["applied", false],
    ["superseded", false],
  ])("isOpenIncrease for a %s increase: %s", (status, open) => {
    expect(isOpenIncrease({ status, direction: "increase" })).toBe(open);
    expect(isOpenIncrease({ status, direction: "decrease" })).toBe(false);
  });
});

describe("renewalPriceFor and validateRenewalPrice (07 D119; P12's rules)", () => {
  it("adds the service fee at 10 % with its CA$2.00 floor", () => {
    expect(renewalPriceFor(525_000, "cad", 1000)).toEqual({
      currency: "cad",
      licensePriceCents: 525_000,
      platformFeeCents: 52_500,
      totalCents: 577_500,
    });
    expect(renewalPriceFor(400_000, "cad", 1000).totalCents).toBe(440_000);
    expect(renewalPriceFor(1000, "cad", 1000)).toMatchObject({
      platformFeeCents: 200,
      totalCents: 1200,
    });
  });

  it("refuses part of a dollar, less than the minimum and a total over one payment", () => {
    expect(validateRenewalPrice(999, "cad", 1000)).toEqual({
      ok: false,
      reason: "below_min",
    });
    expect(validateRenewalPrice(900, "cad", 1000)).toEqual({
      ok: false,
      reason: "below_min",
    });
    expect(validateRenewalPrice(525_050, "cad", 1000)).toEqual({
      ok: false,
      reason: "not_whole",
    });
    // The largest whole-dollar price whose total fits, and the next dollar up.
    const fits = Math.floor(MAX_TOTAL_CENTS.cad / 1.1 / 100) * 100;
    expect(validateRenewalPrice(fits, "cad", 1000).ok).toBe(true);
    expect(validateRenewalPrice(fits + 100, "cad", 1000)).toEqual({
      ok: false,
      reason: "over_max",
    });
    expect(validateRenewalPrice(525_000, "cad", 1000)).toMatchObject({
      ok: true,
      price: { totalCents: 577_500 },
    });
  });
});

describe("decideRenewalPriceChange (owner answers Q-239, Q-240; 07 D119 rules 1, 3, 4)", () => {
  // The worked chain: a 1-year term ending Sat 20 Nov 2027 15:00 UTC, locked from 6 Oct 2027 15:00 UTC, agreed 472500.
  const TERM = {
    startsAt: new Date("2026-11-20T15:00:00Z"),
    endsAt: new Date("2027-11-20T15:00:00Z"),
    termKey: "y1",
  } as const;
  const decide = (
    next: number,
    now: string,
    o: {
      autoRenew?: boolean;
      planStatus?: "active" | "reserved" | "ended";
      rowOpen?: boolean;
      currentTerm?: {
        startsAt: Date;
        endsAt: Date;
        termKey: "d30" | "m6" | "y1";
      };
    } = {},
  ) =>
    decideRenewalPriceChange({
      planStatus: o.planStatus ?? "active",
      autoRenew: o.autoRenew ?? true,
      agreedLicensePriceCents: 472_500,
      nextLicensePriceCents: next,
      currentTerm: o.currentTerm ?? TERM,
      rowOpen: o.rowOpen ?? false,
      now: new Date(now),
    });

  it("an increase with 45 days' notice or more is pending until the renewal, with no extension", () => {
    expect(decide(525_000, "2027-07-01T15:00:00Z")).toEqual({
      ok: true,
      status: "pending",
      direction: "increase",
      insideLock: false,
      windowStartsAt: new Date("2027-07-01T15:00:00Z"),
      respondBy: TERM.endsAt,
      extendTo: null,
      email: "renewal-price-proposed",
    });
    // Exactly 45 days before the charge (renewalChargeSlot: Sat 20 Nov 2027 06:30 UTC): still enough notice (Q-249).
    expect(decide(525_000, "2027-10-06T06:30:00Z")).toMatchObject({
      status: "pending",
      extendTo: null,
      respondBy: TERM.endsAt,
    });
  });

  it("an increase with less notice extends the term to the earliest end charged 45 days out (the owner's 35-days-left example; Q-240, Q-249)", () => {
    // now + 45 days is Tue 30 Nov 15:00; the first charge slot after it is Wed 1 Dec 06:30, so the end is 09:30 that day.
    expect(decide(525_000, "2027-10-16T15:00:00Z")).toMatchObject({
      status: "pending",
      insideLock: true,
      extendTo: new Date("2027-12-01T09:30:00Z"),
      respondBy: new Date("2027-12-01T09:30:00Z"),
    });
    // One millisecond inside the 45 days before the charge, still before the lock: the charge moves a day.
    expect(decide(525_000, "2027-10-06T06:30:00.001Z")).toMatchObject({
      insideLock: false,
      extendTo: new Date("2027-11-21T09:30:00Z"),
    });
    // 45 days before the end itself is already inside: the charge comes 8.5 hours earlier.
    expect(decide(525_000, "2027-10-06T15:00:00Z")).toMatchObject({
      extendTo: new Date("2027-11-21T09:30:00Z"),
    });
  });

  it("a 30-day term is always inside: any increase extends it to the earliest end charged 45 days out", () => {
    const d30 = {
      startsAt: new Date("2026-11-20T15:00:00Z"),
      endsAt: new Date("2026-12-20T15:00:00Z"),
      termKey: "d30",
    } as const;
    expect(
      decide(525_000, "2026-11-20T15:00:00Z", { currentTerm: d30 }),
    ).toMatchObject({
      status: "pending",
      insideLock: true,
      extendTo: new Date("2027-01-05T09:30:00Z"),
    });
  });

  it("a decrease applies at once before the lock, and from the next term inside it", () => {
    expect(decide(400_000, "2027-07-01T15:00:00Z")).toEqual({
      ok: true,
      status: "applied",
      direction: "decrease",
      insideLock: false,
      windowStartsAt: null,
      respondBy: null,
      extendTo: null,
      email: "renewal-price-decreased",
    });
    expect(decide(400_000, "2027-10-25T15:00:00Z")).toMatchObject({
      status: "scheduled",
      insideLock: true,
      extendTo: null,
    });
  });

  it("a renewal row a free extension reopened before its moved lock locks the price as the lock date does", () => {
    // The 35-days-left extension's end, 1 Dec 2027 09:30: its lock (17 Oct 09:30) is hours away, its row already open.
    const extended = { ...TERM, endsAt: new Date("2027-12-01T09:30:00Z") };
    const at = "2027-10-16T15:00:00.001Z";
    expect(
      decide(400_000, at, { currentTerm: extended, rowOpen: true }),
    ).toMatchObject({ status: "scheduled", insideLock: true });
    expect(decide(400_000, at, { currentTerm: extended })).toMatchObject({
      status: "applied",
      insideLock: false,
    });
    // A second increase with its 45 days still before the charge: pending at the end, no new extension (the caller
    // reopens the row at the new price).
    expect(
      decide(560_000, at, { currentTerm: extended, rowOpen: true }),
    ).toMatchObject({
      status: "pending",
      insideLock: true,
      extendTo: null,
      respondBy: extended.endsAt,
    });
  });

  it("with auto-renewal off, any change applies at once, inside the lock too", () => {
    expect(
      decide(525_000, "2027-10-25T15:00:00Z", { autoRenew: false }),
    ).toMatchObject({
      status: "applied",
      insideLock: true,
      extendTo: null,
      email: "renewal-price-proposed",
    });
    expect(
      decide(400_000, "2027-07-01T15:00:00Z", { autoRenew: false }),
    ).toMatchObject({ status: "applied", email: "renewal-price-decreased" });
  });

  it("refuses a reserved or ended chain first, then the same price", () => {
    expect(
      decide(472_500, "2027-07-01T15:00:00Z", { planStatus: "reserved" }),
    ).toEqual({ ok: false, reason: "plan_reserved" });
    expect(
      decide(525_000, "2027-07-01T15:00:00Z", { planStatus: "ended" }),
    ).toEqual({ ok: false, reason: "plan_ended" });
    expect(decide(472_500, "2027-07-01T15:00:00Z")).toEqual({
      ok: false,
      reason: "same_price",
    });
  });
});

describe("isUnclaimedRenewalRow (owner answer Q-236)", () => {
  const row = {
    stripeAttempt: 0,
    paymentAction: null,
    stripeCheckoutSessionId: null,
  };
  it("is true with no row yet, or a row no payment started on", () => {
    expect(isUnclaimedRenewalRow(null)).toBe(true);
    expect(isUnclaimedRenewalRow(row)).toBe(true);
  });
  it("is false after an attempt, under a claim, or with a Checkout stored", () => {
    expect(isUnclaimedRenewalRow({ ...row, stripeAttempt: 1 })).toBe(false);
    expect(
      isUnclaimedRenewalRow({ ...row, paymentAction: "renewal_charge" }),
    ).toBe(false);
    expect(
      isUnclaimedRenewalRow({ ...row, stripeCheckoutSessionId: "cs_x" }),
    ).toBe(false);
  });
});
