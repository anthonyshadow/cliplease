// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Toaster } from "@/components/ui/toast";
import { renewalDisplayCopy } from "@/lib/renewals/display";
import { BARE_DOLLAR } from "../../../tests/helpers/money";
import {
  AGREED_PRICE,
  renewalView,
} from "../../../tests/helpers/renewal-view-fixtures";
import {
  answered,
  footer,
  inSheet,
  latestToast,
  noSheet,
  press,
} from "../../../tests/helpers/sheet-dom";
import { RenewalPanel } from "./renewal-panel";

const mocks = vi.hoisted(() => ({ declineRenewalPrice: vi.fn() }));
vi.mock("@/app/(buyer)/licenses/[licenseId]/actions", () => ({
  declineRenewalPrice: mocks.declineRenewalPrice,
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

// PriceChangeCard in the account RenewalPanel (04 §9.37, §11.11; 07 D137; owner answers Q-239, Q-240): the worked
// example's increase from CA$5,197.50 to CA$5,775.00, charged on 20 Nov 2027 unless the buyer declines.

const RAISED = {
  currency: "cad",
  licensePriceCents: 525_000,
  platformFeeCents: 52_500,
  totalCents: 577_500,
} as const;
const PROPOSAL_ID = "33333333-3333-4333-8333-333333333333";
const ENDS = "2027-11-20T15:00:00.000Z";

const pending = (declinableNow = true) =>
  renewalView({
    displayState: "price_change_pending",
    autoRenew: true,
    agreedPrice: RAISED,
    pendingChange: { newPrice: RAISED, respondBy: ENDS },
    proposal: {
      id: PROPOSAL_ID,
      newPrice: RAISED,
      oldPrice: AGREED_PRICE,
      appliesOn: ENDS,
      extended: false,
      declinableNow,
    },
  });

function renderPanel(view = pending(), mode: "account" | "token" = "account") {
  render(
    <>
      {mode === "account" ? (
        <RenewalPanel mode="account" view={view} />
      ) : (
        <RenewalPanel mode="token" view={view} manageHref="/sign-in" />
      )}
      <Toaster />
    </>,
  );
}

const card = () => document.querySelector("[data-price-change-card]");
const decline = () =>
  act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
  });

describe("PriceChangeCard (04 §9.37; Q-239, Q-240)", () => {
  it("says what changed, when it is charged and how to opt out, with the «New price» pill", () => {
    renderPanel();
    const copy = renewalDisplayCopy(pending()).priceChange;
    expect(screen.getByText("New price")).toBeTruthy();
    expect(screen.getByText("New renewal price")).toBeTruthy();
    expect(screen.getByText(copy?.changed ?? "")).toBeTruthy();
    expect(
      screen.getByText(
        "Your renewal on 20 Nov 2027 will be charged CA$5,775.00. You don't need to do anything.",
      ),
    ).toBeTruthy();
    expect(screen.getByText(copy?.optOut ?? "")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Accept/ })).toBeNull();
    expect(card()?.textContent).not.toMatch(BARE_DOLLAR);
  });

  it("has no Decline while the renewal is being charged, and no card on /l", () => {
    renderPanel(pending(false));
    expect(card()).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Decline" })).toBeNull();
    cleanup();
    renderPanel(pending(), "token");
    expect(card()).toBeNull();
  });

  it("opens the decline notice on Not now (the initial focus); Not now decides nothing", async () => {
    renderPanel();
    await decline();
    expect(inSheet().getByText("Decline the new renewal price?")).toBeTruthy();
    expect(footer()).toEqual([
      ["Decline and turn off auto-renewal", "destructive"],
      ["Not now", "secondary"],
    ]);
    expect(document.activeElement?.textContent).toBe("Not now");
    await press("Not now");
    expect(noSheet()).toBeNull();
    expect(mocks.declineRenewalPrice).not.toHaveBeenCalled();
  });

  it("declines with the acknowledgement, then toasts that auto-renewal is off", async () => {
    mocks.declineRenewalPrice.mockResolvedValue(answered(undefined));
    renderPanel();
    await decline();
    await press("Decline and turn off auto-renewal");
    expect(mocks.declineRenewalPrice).toHaveBeenCalledWith({
      licenseId: "22222222-2222-4222-8222-222222222222",
      proposalId: PROPOSAL_ID,
      acknowledgedAutoRenewOff: true,
    });
    expect(noSheet()).toBeNull();
    expect(latestToast()?.textContent).toContain(
      "New price declined. Auto-renewal is off.",
    );
  });

  it("toasts the not-actionable refusal when the change was already answered or replaced", async () => {
    mocks.declineRenewalPrice.mockResolvedValue({
      ok: false,
      error: {
        code: "not_actionable",
        message:
          "This price change was already answered or replaced. We've refreshed the page.",
      },
    });
    renderPanel();
    await decline();
    await press("Decline and turn off auto-renewal");
    expect(latestToast()?.textContent).toContain(
      "This price change was already answered or replaced. We've refreshed the page.",
    );
  });
});
