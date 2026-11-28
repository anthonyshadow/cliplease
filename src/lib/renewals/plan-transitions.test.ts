import { describe, expect, it } from "vitest";
import {
  RENEWAL_PLAN_STATUSES,
  type RenewalPlanStatus,
} from "@/lib/domain/values";
import {
  isPlanTerminal,
  nextPlanStatus,
  RENEWAL_PLAN_EVENTS,
  RENEWAL_PLAN_TRANSITIONS,
  type RenewalPlanEvent,
} from "./plan-transitions";

type Row = Record<RenewalPlanEvent, RenewalPlanStatus | null>;
const row = (to: Partial<Row> = {}): Row => ({
  ...(Object.fromEntries(RENEWAL_PLAN_EVENTS.map((e) => [e, null])) as Row),
  ...to,
});

/** 02 §5.13, 03 §5.6 and 06 §13.6, written out pair by pair. */
const EXPECTED: Record<RenewalPlanStatus, Row> = {
  active: row({
    term_renewed: "active",
    reservation_started: "reserved",
    ended_without_renewal: "ended",
    revoked: "ended",
  }),
  reserved: row({
    reservation_converted: "active",
    reservation_expired: "ended",
    revoked: "ended",
  }),
  ended: row(),
};

const PAIRS = RENEWAL_PLAN_STATUSES.flatMap((from) =>
  RENEWAL_PLAN_EVENTS.map((event) => ({
    from,
    event,
    to: EXPECTED[from][event],
  })),
);

describe("RENEWAL_PLAN_TRANSITIONS (07 D117)", () => {
  it("is total: 3 statuses × 6 events, an entry for every status", () => {
    expect(PAIRS).toHaveLength(18);
    expect(Object.keys(RENEWAL_PLAN_TRANSITIONS).sort()).toEqual(
      [...RENEWAL_PLAN_STATUSES].sort(),
    );
  });

  it.each(PAIRS)("$from + $event → $to", ({ from, event, to }) => {
    expect(nextPlanStatus(from, event)).toBe(to);
  });

  it("ends a revoked chain from active and from reserved", () => {
    expect(nextPlanStatus("active", "revoked")).toBe("ended");
    expect(nextPlanStatus("reserved", "revoked")).toBe("ended");
  });
});

describe("isPlanTerminal", () => {
  it.each(RENEWAL_PLAN_STATUSES)("%s", (status) => {
    expect(isPlanTerminal(status)).toBe(status === "ended");
  });
});
