import { describe, expect, it } from "vitest";
import type { RenewableTermKey } from "@/lib/domain/values";
import { DAY_MS, HOUR_MS } from "@/lib/time";
import {
  dueRenewalReminder,
  RENEWAL_REMINDER_MODES,
  reminderTarget,
  renewalReminderMode,
} from "./reminders";

// 07 D135 and §10.3's worked timelines (UTC). The Verify step also runs this file under TZ=America/Los_Angeles (the
// 1-year window crosses the 7 Nov 2027 DST change) and TZ=Pacific/Auckland: nothing here depends on the process's zone.

const at = (iso: string) => new Date(iso);
const justBefore = (iso: string) => new Date(at(iso).getTime() - 1);

const YEAR = {
  startsAt: at("2026-11-20T15:00:00Z"),
  endsAt: at("2027-11-20T15:00:00Z"),
  termKey: "y1" as RenewableTermKey,
};
const SIX_MONTHS = {
  startsAt: at("2026-11-20T15:00:00Z"),
  endsAt: at("2027-05-20T15:00:00Z"),
  termKey: "m6" as RenewableTermKey,
};
const THIRTY_DAYS = {
  startsAt: at("2026-11-20T15:00:00Z"),
  endsAt: at("2026-12-20T15:00:00Z"),
  termKey: "d30" as RenewableTermKey,
};

const slotAt = (
  term: typeof YEAR,
  now: string | Date,
  renewalDueAt: Date | null = null,
) =>
  dueRenewalReminder(
    { ...term, renewalDueAt },
    typeof now === "string" ? at(now) : now,
  )?.slot ?? null;

describe("renewalReminderMode (07 D123, D133)", () => {
  it.each([
    [true, false, "renews_automatically"],
    [true, true, "confirm_card"],
    [false, false, "renew_manually"],
    [false, true, "renew_manually"],
  ] as const)(
    "auto-renewal %s, reconfirm %s → %s",
    (autoRenew, reconfirm, mode) => {
      expect(
        renewalReminderMode({ autoRenew, cardReconfirmRequired: reconfirm }),
      ).toBe(mode);
    },
  );

  it("has the three modes and no 'ends' mode", () => {
    expect(RENEWAL_REMINDER_MODES).toEqual([
      "renews_automatically",
      "renew_manually",
      "confirm_card",
    ]);
  });
});

describe("reminderTarget (07 D135: one anchor)", () => {
  it("is the open row's renewal_due_at, else the term's charge slot", () => {
    const due = at("2027-11-20T06:30:00Z");
    expect(reminderTarget({ endsAt: YEAR.endsAt, renewalDueAt: due })).toBe(
      due,
    );
    expect(
      reminderTarget({ endsAt: YEAR.endsAt, renewalDueAt: null }).toISOString(),
    ).toBe("2027-11-20T06:30:00.000Z");
  });
});

describe("dueRenewalReminder (07 D135, §10.3)", () => {
  const ROW_DUE = at("2027-11-20T06:30:00Z");

  it.each([
    ["auto mode (the open row's renewal_due_at)", ROW_DUE],
    ["manual mode (no renewal row: the charge slot)", null],
  ])(
    "1 year, %s: d30, d7, h48 at the worked instants, none from the charge slot",
    (_mode, renewalDueAt) => {
      expect(
        slotAt(YEAR, justBefore("2027-10-21T06:30:00Z"), renewalDueAt),
      ).toBe(null);
      expect(slotAt(YEAR, "2027-10-21T06:30:00Z", renewalDueAt)).toBe("d30");
      expect(
        slotAt(YEAR, justBefore("2027-11-12T06:30:00Z"), renewalDueAt),
      ).toBe("d30");
      expect(slotAt(YEAR, "2027-11-12T06:30:00Z", renewalDueAt)).toBe("d7");
      expect(slotAt(YEAR, "2027-11-18T06:30:00Z", renewalDueAt)).toBe("h48");
      expect(
        slotAt(YEAR, justBefore("2027-11-20T06:30:00Z"), renewalDueAt),
      ).toBe("h48");
      expect(slotAt(YEAR, "2027-11-20T06:30:00Z", renewalDueAt)).toBe(null);
      expect(slotAt(YEAR, "2027-11-20T15:00:00Z", renewalDueAt)).toBe(null);
    },
  );

  it("returns the slot, its due time and the target", () => {
    expect(
      dueRenewalReminder(
        { ...YEAR, renewalDueAt: ROW_DUE },
        at("2027-11-13T07:30:00Z"),
      ),
    ).toEqual({
      slot: "d7",
      target: ROW_DUE,
      dueAt: at("2027-11-12T06:30:00Z"),
    });
  });

  it("catches up with the latest due slot only (owner answer Q-228)", () => {
    expect(slotAt(YEAR, "2027-11-19T00:00:00Z", ROW_DUE)).toBe("h48");
  });

  it("6 months: all three slots", () => {
    expect(slotAt(SIX_MONTHS, justBefore("2027-04-20T06:30:00Z"))).toBe(null);
    expect(slotAt(SIX_MONTHS, "2027-04-20T06:30:00Z")).toBe("d30");
    expect(slotAt(SIX_MONTHS, "2027-05-12T06:30:00Z")).toBe("d7");
    expect(slotAt(SIX_MONTHS, "2027-05-18T06:30:00Z")).toBe("h48");
    expect(slotAt(SIX_MONTHS, "2027-05-20T06:30:00Z")).toBe(null);
  });

  it("30 days: d7 and h48 only, never d30, nothing right after the start", () => {
    expect(slotAt(THIRTY_DAYS, "2026-11-21T07:30:00Z")).toBe(null);
    expect(slotAt(THIRTY_DAYS, justBefore("2026-12-12T06:30:00Z"))).toBe(null);
    expect(slotAt(THIRTY_DAYS, "2026-12-12T06:30:00Z")).toBe("d7");
    expect(slotAt(THIRTY_DAYS, "2026-12-18T06:30:00Z")).toBe("h48");
    expect(slotAt(THIRTY_DAYS, "2026-12-20T06:30:00Z")).toBe(null);
    const start = THIRTY_DAYS.startsAt.getTime();
    for (let t = start; t < THIRTY_DAYS.endsAt.getTime(); t += HOUR_MS) {
      expect(slotAt(THIRTY_DAYS, new Date(t))).not.toBe("d30");
    }
  });

  it("never returns a slot due before the term's start", () => {
    for (const term of [YEAR, SIX_MONTHS, THIRTY_DAYS]) {
      const start = term.startsAt.getTime();
      for (let t = start; t < term.endsAt.getTime(); t += DAY_MS / 4) {
        const due = dueRenewalReminder(
          { ...term, renewalDueAt: null },
          new Date(t),
        );
        if (due) expect(due.dueAt.getTime()).toBeGreaterThanOrEqual(start);
      }
    }
    // A contrived term starting after its d7 slot: d7 is dropped, h48 still comes.
    const late = {
      startsAt: at("2026-12-13T00:00:00Z"),
      endsAt: at("2026-12-20T15:00:00Z"),
      termKey: "d30" as RenewableTermKey,
    };
    expect(slotAt(late, "2026-12-13T00:00:00Z")).toBe(null);
    expect(slotAt(late, "2026-12-17T00:00:00Z")).toBe(null);
    expect(slotAt(late, "2026-12-18T06:30:00Z")).toBe("h48");
  });

  it("throws on an invalid now", () => {
    expect(() =>
      dueRenewalReminder({ ...YEAR, renewalDueAt: null }, new Date(Number.NaN)),
    ).toThrow(RangeError);
  });
});
