import { describe, expect, it } from "vitest";
import { parseDevShiftArgs, USAGE } from "../../scripts/dev-shift-license";
import { parseEndsIn, shiftRefusal } from "../../scripts/lib/shift-license";

// The renewal dev clock's pure checks (02 §8.7; 07 D124, D134): what refuses a run before the database is touched.

const ID = "6f4c8d7e-1a2b-4c3d-8e9f-0a1b2c3d4e5f";
const DAY = 86_400_000;
const HOUR = 3_600_000;

describe("shiftRefusal", () => {
  it.each(["development", "test"])("lets APP_ENV=%s run", (appEnv) => {
    expect(shiftRefusal(appEnv)).toBeNull();
  });

  it.each(["production", "preview", undefined])(
    "refuses APP_ENV=%s",
    (appEnv) => {
      expect(shiftRefusal(appEnv)).toMatch(/^refusing to run with APP_ENV=/);
    },
  );
});

describe("parseEndsIn", () => {
  it.each([
    ["44d", 44 * DAY],
    ["3h", 3 * HOUR],
    ["-1d", -DAY],
    ["0d", 0],
  ])("%s → %d ms", (s, ms) => {
    expect(parseEndsIn(s)).toBe(ms);
  });

  it.each(["44", "4w", "d", "1.5d", " 3h", "3h ", "+1d"])("rejects %j", (s) => {
    expect(parseEndsIn(s)).toBeNull();
  });
});

describe("parseDevShiftArgs", () => {
  it("takes one license id and --ends-in, in either order and either form", () => {
    const want = { licenseId: ID, endsInMs: 44 * DAY };
    expect(parseDevShiftArgs([ID, "--ends-in", "44d"])).toEqual(want);
    expect(parseDevShiftArgs(["--ends-in", "44d", ID])).toEqual(want);
    expect(parseDevShiftArgs([ID, "--ends-in=44d"])).toEqual(want);
  });

  it("reads a negative shift as the value, not a flag", () => {
    expect(parseDevShiftArgs([ID, "--ends-in", "-1d"])).toEqual({
      licenseId: ID,
      endsInMs: -DAY,
    });
  });

  it.each([
    [[ID]],
    [["--ends-in", "1d"]],
    [[ID, "--ends-in"]],
    [[ID, "--ends-in", "44"]],
    [[ID, "--ends-in", "4w"]],
    [["not-a-uuid", "--ends-in", "1d"]],
    [[ID, ID, "--ends-in", "1d"]],
    [[ID, "--ends-in", "1d", "--ends-in", "2d"]],
    [[ID, "--ends-in", "1d", "--cron"]],
  ])("refuses %j", (argv) => {
    expect(parseDevShiftArgs(argv)).toBeNull();
  });

  it("documents both units", () => {
    expect(USAGE).toContain("--ends-in <n>d|<n>h");
  });
});
