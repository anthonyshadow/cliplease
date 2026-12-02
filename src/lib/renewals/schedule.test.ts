import { describe, expect, it } from "vitest";
import type { RenewableTermKey } from "@/lib/domain/values";
import { computeEndsAt } from "@/lib/licensing/ends-at";
import {
  earliestEndChargedAtOrAfter,
  reminderDueAtsFor,
  renewalChargeSlot,
  renewalSchedule,
} from "./schedule";

// 07 D134, D135 and §10.3's worked timelines. The Verify step also runs this file under TZ=America/Los_Angeles (the
// 1-year window crosses the 7 Nov 2027 DST change) and TZ=Pacific/Auckland: nothing here depends on the process's zone.

const at = (iso: string) => new Date(iso);
const iso = (d: Date | undefined) => d?.toISOString();

describe("earliestEndChargedAtOrAfter (owner answer Q-249)", () => {
  it.each([
    // The 06:30 run itself counts; any later moment waits for the next day's.
    ["2027-11-20T06:30:00Z", "2027-11-20T09:30:00.000Z"],
    ["2027-11-20T06:30:00.001Z", "2027-11-21T09:30:00.000Z"],
    ["2027-11-30T15:00:00Z", "2027-12-01T09:30:00.000Z"],
    ["2027-11-30T00:00:00Z", "2027-11-30T09:30:00.000Z"],
  ])(
    "at or after %s: the end %s, charged at the run at or after it",
    (at, end) => {
      const e = earliestEndChargedAtOrAfter(new Date(at));
      expect(e.toISOString()).toBe(end);
      expect(renewalChargeSlot(e).getTime()).toBeGreaterThanOrEqual(
        new Date(at).getTime(),
      );
      // One minute earlier would charge before `at`.
      expect(
        renewalChargeSlot(new Date(e.getTime() - 60_000)).getTime(),
      ).toBeLessThan(new Date(at).getTime());
    },
  );
});

describe("renewalChargeSlot (07 D134)", () => {
  it.each([
    ["2027-11-20T15:00:00Z", "2027-11-20T06:30:00.000Z"],
    ["2027-11-20T09:30:00Z", "2027-11-20T06:30:00.000Z"],
    ["2027-11-20T09:29:00Z", "2027-11-19T06:30:00.000Z"],
    ["2026-12-20T15:00:00Z", "2026-12-20T06:30:00.000Z"],
    ["2027-05-20T15:00:00Z", "2027-05-20T06:30:00.000Z"],
    ["2028-02-29T10:00:00Z", "2028-02-29T06:30:00.000Z"],
  ])("ends %s → charged at %s", (endsAt, slot) => {
    expect(renewalChargeSlot(at(endsAt)).toISOString()).toBe(slot);
  });

  it("throws on an invalid date", () => {
    expect(() => renewalChargeSlot(new Date(Number.NaN))).toThrow(RangeError);
  });
});

type Golden = {
  name: string;
  startsAt: string;
  endsAt: string;
  termKey: RenewableTermKey;
  lockAt: string;
  dueAt: string;
  cutoffAt: string;
  reminders: Record<string, string>;
  reservationEndsAt: string;
};

const GOLDENS: Golden[] = [
  {
    name: "1 year",
    startsAt: "2026-11-20T15:00:00.000Z",
    endsAt: "2027-11-20T15:00:00.000Z",
    termKey: "y1",
    lockAt: "2027-10-06T15:00:00.000Z",
    dueAt: "2027-11-20T06:30:00.000Z",
    cutoffAt: "2027-11-20T14:30:00.000Z",
    reminders: {
      d30: "2027-10-21T06:30:00.000Z",
      d7: "2027-11-12T06:30:00.000Z",
      h48: "2027-11-18T06:30:00.000Z",
    },
    reservationEndsAt: "2027-12-20T15:00:00.000Z",
  },
  {
    name: "6 months",
    startsAt: "2026-11-20T15:00:00.000Z",
    endsAt: "2027-05-20T15:00:00.000Z",
    termKey: "m6",
    lockAt: "2027-04-05T15:00:00.000Z",
    dueAt: "2027-05-20T06:30:00.000Z",
    cutoffAt: "2027-05-20T14:30:00.000Z",
    reminders: {
      d30: "2027-04-20T06:30:00.000Z",
      d7: "2027-05-12T06:30:00.000Z",
      h48: "2027-05-18T06:30:00.000Z",
    },
    reservationEndsAt: "2027-06-19T15:00:00.000Z",
  },
  {
    name: "30 days: locked for the whole term, no 30-day reminder",
    startsAt: "2026-11-20T15:00:00.000Z",
    endsAt: "2026-12-20T15:00:00.000Z",
    termKey: "d30",
    lockAt: "2026-11-20T15:00:00.000Z",
    dueAt: "2026-12-20T06:30:00.000Z",
    cutoffAt: "2026-12-20T14:30:00.000Z",
    reminders: {
      d7: "2026-12-12T06:30:00.000Z",
      h48: "2026-12-18T06:30:00.000Z",
    },
    reservationEndsAt: "2027-01-19T15:00:00.000Z",
  },
  {
    name: "leap year, the end-of-month clamp",
    startsAt: "2027-08-31T10:00:00.000Z",
    endsAt: "2028-02-29T10:00:00.000Z",
    termKey: "m6",
    lockAt: "2028-01-15T10:00:00.000Z",
    dueAt: "2028-02-29T06:30:00.000Z",
    cutoffAt: "2028-02-29T09:30:00.000Z",
    reminders: {
      d30: "2028-01-30T06:30:00.000Z",
      d7: "2028-02-21T06:30:00.000Z",
      h48: "2028-02-27T06:30:00.000Z",
    },
    reservationEndsAt: "2028-03-30T10:00:00.000Z",
  },
];

describe("renewalSchedule (07 D134, D135, §10.3)", () => {
  it.each(GOLDENS)("$name", (g) => {
    const startsAt = at(g.startsAt);
    const endsAt = at(g.endsAt);
    const s = renewalSchedule({ startsAt, endsAt, termKey: g.termKey });
    expect(iso(s.lockAt)).toBe(g.lockAt);
    expect(iso(s.dueAt)).toBe(g.dueAt);
    expect(iso(s.cutoffAt)).toBe(g.cutoffAt);
    expect(iso(s.deadlineAt)).toBe(g.endsAt);
    expect(
      Object.fromEntries(
        Object.entries(s.reminderDueAt).map(([k, v]) => [k, iso(v)]),
      ),
    ).toEqual(g.reminders);
    expect(iso(s.reservationEndsAt)).toBe(g.reservationEndsAt);
    // Fresh dates: the input is never mutated, and nothing returned aliases it.
    expect(startsAt.toISOString()).toBe(g.startsAt);
    expect(endsAt.toISOString()).toBe(g.endsAt);
    expect(s.deadlineAt).not.toBe(endsAt);
    expect(s.lockAt).not.toBe(startsAt);
  });

  it("never reminds before the term starts (a guard case, not a real term length)", () => {
    const s = renewalSchedule({
      startsAt: at("2026-12-15T15:00:00Z"),
      endsAt: at("2026-12-20T15:00:00Z"),
      termKey: "d30",
    });
    expect(Object.keys(s.reminderDueAt)).toEqual(["h48"]);
    expect(iso(s.reminderDueAt.h48)).toBe("2026-12-18T06:30:00.000Z");
    expect(iso(s.lockAt)).toBe("2026-12-15T15:00:00.000Z");
  });

  it("throws on an invalid date", () => {
    expect(() =>
      renewalSchedule({
        startsAt: new Date(Number.NaN),
        endsAt: at("2026-12-20T15:00:00Z"),
        termKey: "d30",
      }),
    ).toThrow(RangeError);
  });

  it.each<[string, RenewableTermKey, string]>([
    ["2026-11-20T15:00:00Z", "y1", "2027-11-20T15:00:00.000Z"],
    ["2026-11-20T15:00:00Z", "m6", "2027-05-20T15:00:00.000Z"],
    ["2026-11-20T15:00:00Z", "d30", "2026-12-20T15:00:00.000Z"],
    ["2027-08-31T10:00:00Z", "m6", "2028-02-29T10:00:00.000Z"],
  ])(
    "the first term from %s (%s) ends %s and feeds the schedule",
    (starts, termKey, ends) => {
      const startsAt = at(starts);
      const endsAt = computeEndsAt(startsAt, termKey);
      expect(endsAt?.toISOString()).toBe(ends);
      if (endsAt === null) throw new Error("an exclusive term always ends");
      const golden = GOLDENS.find(
        (g) => g.endsAt === ends && g.termKey === termKey,
      );
      expect(iso(renewalSchedule({ startsAt, endsAt, termKey }).dueAt)).toBe(
        golden?.dueAt,
      );
    },
  );
});

describe("reminderDueAtsFor (07 D135: one anchor)", () => {
  it("counts every slot back from the target", () => {
    const due = reminderDueAtsFor(at("2027-11-20T06:30:00Z"));
    expect(
      Object.fromEntries(Object.entries(due).map(([k, v]) => [k, iso(v)])),
    ).toEqual({
      d30: "2027-10-21T06:30:00.000Z",
      d7: "2027-11-12T06:30:00.000Z",
      h48: "2027-11-18T06:30:00.000Z",
    });
  });
});
