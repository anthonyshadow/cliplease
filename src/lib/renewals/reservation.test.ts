import { describe, expect, it } from "vitest";
import {
  AUTO_RENEW_OFF_REASONS,
  type AutoRenewOffReason,
} from "@/lib/domain/values";
import {
  buyerRenewalOf,
  estimateRenewalDate,
  RESERVATION_ELIGIBLE_OFF_REASONS,
  renewalCheckoutWindow,
  reservationReasonFor,
} from "./reservation";
import { renewalSchedule } from "./schedule";

// The reservation rule and the buyer's renewal window (07 D121, D122, D133, D134; OQ-47, Q-242) on the 1-year worked
// example: a term from Sat 20 Nov 2026 15:00 UTC to Sat 20 Nov 2027 15:00 UTC, locked Wed 6 Oct 2027 15:00 UTC. The Verify
// step runs this file under TZ=America/Los_Angeles and TZ=Pacific/Auckland too: nothing here reads the process zone.

const at = (iso: string) => new Date(iso);
const MS = 1;

describe("reservationReasonFor (03 §5.6; OQ-47, Q-242)", () => {
  it("auto-renewal still on at the end: the renewal never ran → payment_failed, whatever the stale reason", () => {
    for (const offReason of [null, ...AUTO_RENEW_OFF_REASONS]) {
      expect(reservationReasonFor({ autoRenew: true, offReason })).toBe(
        "payment_failed",
      );
    }
  });

  it.each<[AutoRenewOffReason | null, string | null]>([
    ["payment_failed", "payment_failed"],
    ["creator_unavailable", "creator_unavailable"],
    ["buyer_turned_off", null],
    ["price_increase_declined", null],
    ["price_increase_not_answered", null],
    ["video_unavailable", null],
    ["license_revoked", null],
    [null, null],
  ])("off for %s → %s", (offReason, reason) => {
    expect(reservationReasonFor({ autoRenew: false, offReason })).toBe(reason);
  });

  it("lists exactly the reasons that get one", () => {
    expect(RESERVATION_ELIGIBLE_OFF_REASONS).toEqual([
      "payment_failed",
      "creator_unavailable",
    ]);
    for (const offReason of AUTO_RENEW_OFF_REASONS) {
      expect(
        reservationReasonFor({ autoRenew: false, offReason }) !== null,
      ).toBe(
        (RESERVATION_ELIGIBLE_OFF_REASONS as readonly string[]).includes(
          offReason,
        ),
      );
    }
  });
});

describe("renewalCheckoutWindow (07 D121, D122)", () => {
  const term = {
    startsAt: at("2026-11-20T15:00:00Z"),
    endsAt: at("2027-11-20T15:00:00Z"),
    termKey: "y1",
  } as const;
  const manual = {
    opensAt: renewalSchedule(term).lockAt,
    deadline: term.endsAt,
  };

  it("Renew now opens at the lock (Wed 6 Oct 2027 15:00 UTC) and closes once a Checkout can't get its 30 minutes", () => {
    expect(manual.opensAt.toISOString()).toBe("2027-10-06T15:00:00.000Z");
    const lock = manual.opensAt.getTime();
    expect(renewalCheckoutWindow(manual, new Date(lock - MS))).toBe("not_open");
    expect(renewalCheckoutWindow(manual, new Date(lock))).toBe("open");
    const close = at("2027-11-20T14:30:00Z").getTime();
    expect(renewalCheckoutWindow(manual, new Date(close))).toBe("open");
    expect(renewalCheckoutWindow(manual, new Date(close + MS))).toBe("closed");
  });

  it("a reservation from 20 Nov to Mon 20 Dec 2027 15:00 UTC closes after 14:30 that day", () => {
    const hold = {
      opensAt: at("2027-11-20T15:00:00Z"),
      deadline: at("2027-12-20T15:00:00Z"),
    };
    const close = at("2027-12-20T14:30:00Z").getTime();
    expect(renewalCheckoutWindow(hold, new Date(close))).toBe("open");
    expect(renewalCheckoutWindow(hold, new Date(close + MS))).toBe("closed");
  });

  it("a 30-day term is open from its start (its lock is its start)", () => {
    const d30 = {
      startsAt: at("2026-11-20T15:00:00Z"),
      endsAt: at("2026-12-20T15:00:00Z"),
      termKey: "d30",
    } as const;
    const window = {
      opensAt: renewalSchedule(d30).lockAt,
      deadline: d30.endsAt,
    };
    expect(window.opensAt.toISOString()).toBe(d30.startsAt.toISOString());
    expect(renewalCheckoutWindow(window, d30.startsAt)).toBe("open");
  });
});

describe("buyerRenewalOf (07 D121, D122)", () => {
  const endsAt = at("2027-11-20T15:00:00Z");
  const lockAt = at("2027-10-06T15:00:00Z");
  const now = at("2027-11-01T09:00:00Z");

  it("Renew now: from the lock to the end; the new term starts at the end", () => {
    expect(
      buyerRenewalOf({ kind: "manual", lockAt, endsAt, offReason: null }, now),
    ).toEqual({
      kind: "manual",
      opensAt: lockAt,
      deadline: endsAt,
      termStartsAt: endsAt,
    });
  });

  it.each<AutoRenewOffReason>(["video_unavailable", "license_revoked"])(
    "none when %s ended the chain",
    (offReason) => {
      expect(
        buyerRenewalOf({ kind: "manual", lockAt, endsAt, offReason }, now),
      ).toBeNull();
    },
  );

  it("Renew for: the reservation's window; the new term starts at the payment", () => {
    const hold = { startsAt: endsAt, endsAt: at("2027-12-20T15:00:00Z") };
    const paying = at("2027-12-01T09:00:00Z");
    expect(buyerRenewalOf({ kind: "reservation", ...hold }, paying)).toEqual({
      kind: "reservation",
      opensAt: hold.startsAt,
      deadline: hold.endsAt,
      termStartsAt: paying,
    });
  });
});

describe("estimateRenewalDate (07 D133, D134)", () => {
  it("a 1-year term from the end: ends and renews on 20 Nov 2028", () => {
    expect(
      estimateRenewalDate(at("2027-11-20T15:00:00Z"), "y1").toISOString(),
    ).toBe("2028-11-20T15:00:00.000Z");
  });

  it("a 30-day term from 20 Dec 2026: ends and renews on 19 Jan 2027", () => {
    expect(
      estimateRenewalDate(at("2026-12-20T15:00:00Z"), "d30").toISOString(),
    ).toBe("2027-01-19T15:00:00.000Z");
  });
});
