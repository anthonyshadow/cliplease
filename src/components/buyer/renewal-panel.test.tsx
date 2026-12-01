// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { RenewalView } from "@/lib/renewals/display";
import { BARE_DOLLAR } from "../../../tests/helpers/money";
import {
  AGREED_PRICE,
  renewalView,
} from "../../../tests/helpers/renewal-view-fixtures";
import { RenewalPanel } from "./renewal-panel";

// The panel's lock (P22d; owner answer Q-227; 07 D134, I37) on the 1-year worked example (ends and renews 20 Nov 2027):
// /licenses/[licenseId]'s account mode shows the lock line once the term's renewal row is open; /l's token mode never.

afterEach(cleanup);

const ON = renewalView({ autoRenew: true, displayState: "auto_renew_on" });
const LOCKED = { ...ON, lockedPrice: AGREED_PRICE };
const LOCK_LINE = "Price locked: CA$5,197.50, renews on 20 Nov 2027.";

const panel = (view: RenewalView, mode: "account" | "token" = "account") =>
  render(
    mode === "account" ? (
      <RenewalPanel mode="account" view={view} />
    ) : (
      <RenewalPanel mode="token" view={view} manageHref="/sign-in" />
    ),
  );

describe("RenewalPanel's lock (04 §9.37; Q-227)", () => {
  it("after the lock: the sentence, the locked price row and the lock line", () => {
    panel(LOCKED);
    expect(
      screen.getByText("Renews automatically on 20 Nov 2027 for CA$5,197.50."),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "CA$5,197.50 (license CA$4,725.00 + service fee CA$472.50)",
      ),
    ).toBeTruthy();
    expect(screen.getByText(LOCK_LINE)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(BARE_DOLLAR);
  });

  it("before the lock: no lock line", () => {
    panel(ON);
    expect(screen.queryByText(/^Price locked/)).toBeNull();
  });

  it("a 30-day term, locked from its start: the lock line at once", () => {
    panel({
      ...LOCKED,
      termKey: "d30",
      startsAt: "2026-11-20T15:00:00.000Z",
      endsAt: "2026-12-20T15:00:00.000Z",
      renewalDate: "2026-12-20T15:00:00.000Z",
      lockDate: "2026-11-20T15:00:00.000Z",
    });
    expect(
      screen.getByText("Price locked: CA$5,197.50, renews on 20 Dec 2026."),
    ).toBeTruthy();
  });

  it("never on /l (token mode)", () => {
    panel(LOCKED, "token");
    expect(screen.queryByText(/^Price locked/)).toBeNull();
  });

  it("an ended chain reads Ended on {date}, with no lock line", () => {
    panel(
      renewalView({
        displayState: "ended",
        endsAt: "2026-11-20T15:00:00.000Z",
      }),
    );
    expect(screen.getByText("Ended on 20 Nov 2026.")).toBeTruthy();
    expect(screen.queryByText(/^Price locked/)).toBeNull();
  });
});
