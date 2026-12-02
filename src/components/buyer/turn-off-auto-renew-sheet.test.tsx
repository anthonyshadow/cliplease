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
import {
  answered,
  footer,
  inSheet,
  latestToast,
  noSheet,
  press,
} from "../../../tests/helpers/sheet-dom";
import { TurnOffAutoRenewSheet } from "./turn-off-auto-renew-sheet";

const mocks = vi.hoisted(() => ({ turnOffAutoRenew: vi.fn() }));
vi.mock("@/app/(buyer)/licenses/[licenseId]/actions", () => ({
  turnOffAutoRenew: mocks.turnOffAutoRenew,
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const LICENSE_ID = "22222222-2222-4222-8222-222222222222";
const WARNING =
  "Your license stays valid until 20 Nov 2027. After that, @maya.films can license this video to others right away. Because you're turning it off yourself, we won't hold the video for you after your license ends.";

function renderSheet() {
  render(
    <>
      <TurnOffAutoRenewSheet
        licenseId={LICENSE_ID}
        endDate="20 Nov 2027"
        handle="maya.films"
      />
      <Toaster />
    </>,
  );
}

const open = () =>
  act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: "Turn off auto-renewal" }),
    );
  });

describe("TurnOffAutoRenewSheet (04 §9.22, §11.11; 07 D121; OQ-47)", () => {
  it("shows the whole warning, Keep it on first and focused; Keep it on and Esc call nothing", async () => {
    renderSheet();
    await open();
    expect(inSheet().getByText("Turn off auto-renewal?")).toBeTruthy();
    expect(inSheet().getByText(WARNING)).toBeTruthy();
    expect(footer()).toEqual([
      ["Keep it on", "primary"],
      ["Turn off auto-renewal", "secondary"],
    ]);
    expect(document.activeElement?.textContent).toBe("Keep it on");
    await press("Keep it on");
    expect(noSheet()).toBeNull();
    await open();
    await act(async () => {
      fireEvent.keyDown(document.activeElement ?? document.body, {
        key: "Escape",
      });
    });
    expect(noSheet()).toBeNull();
    expect(mocks.turnOffAutoRenew).not.toHaveBeenCalled();
  });

  it("confirming sends the warning's confirmation and toasts the result", async () => {
    mocks.turnOffAutoRenew.mockResolvedValue(
      answered({
        message:
          "Auto-renewal is off. Your license stays valid until 20 Nov 2027.",
      }),
    );
    renderSheet();
    await open();
    await press("Turn off auto-renewal");
    expect(mocks.turnOffAutoRenew).toHaveBeenCalledWith({
      licenseId: LICENSE_ID,
      confirmedWarning: true,
    });
    expect(noSheet()).toBeNull();
    expect(latestToast()?.textContent).toContain(
      "Auto-renewal is off. Your license stays valid until 20 Nov 2027.",
    );
  });
});
