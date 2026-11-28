import { describe, expect, it } from "vitest";
import { DAY_MS } from "@/lib/time";
import { publicStatus } from "./public-status";

const now = new Date("2026-10-30T12:00:00Z");
const at = (days: number) => new Date(now.getTime() + days * DAY_MS);
const STARTED = at(-30);

describe("publicStatus (research/license.md §6.2; 07 D117)", () => {
  it.each([
    { name: "no license", l: null, want: "not_found" },
    {
      name: "valid",
      l: { revokedAt: null, startsAt: STARTED, endsAt: at(10) },
      want: "valid",
    },
    {
      name: "perpetual",
      l: { revokedAt: null, startsAt: STARTED, endsAt: null },
      want: "valid",
    },
    {
      name: "now == endsAt",
      l: { revokedAt: null, startsAt: STARTED, endsAt: now },
      want: "expired",
    },
    {
      name: "revoked",
      l: { revokedAt: at(-1), startsAt: STARTED, endsAt: at(10) },
      want: "revoked",
    },
    {
      name: "revoked and expired",
      l: { revokedAt: at(-5), startsAt: STARTED, endsAt: at(-1) },
      want: "revoked",
    },
    {
      name: "upcoming",
      l: { revokedAt: null, startsAt: at(5), endsAt: at(35) },
      want: "upcoming",
    },
    {
      name: "now == startsAt",
      l: { revokedAt: null, startsAt: now, endsAt: at(30) },
      want: "valid",
    },
    {
      name: "revoked and upcoming",
      l: { revokedAt: at(-1), startsAt: at(5), endsAt: at(35) },
      want: "revoked",
    },
  ] as const)("$name → $want", ({ l, want }) => {
    expect(publicStatus(l, now)).toBe(want);
  });
});
