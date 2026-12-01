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
  inSheet,
  latestToast,
  noSheet,
  press,
} from "../../../tests/helpers/sheet-dom";
import { RenewalPriceEditor } from "./renewal-price-editor";

const mocks = vi.hoisted(() => ({ proposeRenewalPrice: vi.fn() }));
vi.mock("@/app/(dashboard)/dashboard/licenses/[licenseId]/actions", () => ({
  proposeRenewalPrice: mocks.proposeRenewalPrice,
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const LICENSE_ID = "5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e2f";

function renderEditor() {
  render(
    <>
      <RenewalPriceEditor licenseId={LICENSE_ID} currency="cad" feeBps={1000} />
      <Toaster />
    </>,
  );
}

const field = () => screen.getByLabelText("New renewal price");
/** The editor's own result line (the Toaster has a status region too). */
const resultLine = () =>
  document.querySelector('[data-renewal-price-editor] [role="status"]')
    ?.textContent;
const type = (value: string) =>
  fireEvent.change(field(), { target: { value } });
const save = () =>
  act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save renewal price" }));
  });

describe("RenewalPriceEditor (04 §9.38)", () => {
  it("previews what the buyer pays and the creator gets, with the helper and the buyer-only line", () => {
    renderEditor();
    expect(
      screen.getByText(
        "The license price for the next renewal. The buyer pays the service fee on top.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText("Only the buyer can turn auto-renewal off."),
    ).toBeTruthy();
    type("5250");
    expect(
      screen.getByText(
        "Buyer pays CA$5,775.00 (incl. CA$525.00 service fee) · You get CA$5,250.00",
      ),
    ).toBeTruthy();
  });

  it.each([
    ["9", "Minimum is CA$10."],
    ["5250.50", "Use whole dollars."],
    ["99999999", "Too high for one payment."],
  ])(
    "refuses %s on submit with “%s”, never calling the server",
    async (value, message) => {
      renderEditor();
      type(value);
      expect(screen.queryByText(message)).toBeNull();
      await save();
      expect(screen.getByText(message)).toBeTruthy();
      expect(field().getAttribute("aria-invalid")).toBe("true");
      expect(mocks.proposeRenewalPrice).not.toHaveBeenCalled();
    },
  );

  it("puts the server's field refusal under the field", async () => {
    mocks.proposeRenewalPrice.mockResolvedValue({
      ok: false,
      error: {
        code: "same_price",
        message: "That's already the renewal price.",
        fields: { licensePriceCents: ["That's already the renewal price."] },
      },
    });
    renderEditor();
    type("4725");
    await save();
    expect(mocks.proposeRenewalPrice).toHaveBeenCalledWith({
      licenseId: LICENSE_ID,
      licensePriceCents: 472_500,
    });
    expect(screen.getByText("That's already the renewal price.")).toBeTruthy();
  });

  it("says a failed save in its own words", async () => {
    mocks.proposeRenewalPrice.mockRejectedValue(new Error("offline"));
    renderEditor();
    type("5250");
    await save();
    expect(
      screen.getByText("Couldn't save the renewal price. Try again."),
    ).toBeTruthy();
  });

  it("replaces the helper with the server's result line, repeats it as a toast and clears the field", async () => {
    const line =
      "Saved. The buyer pays CA$5,775.00 from their renewal on 20 Nov 2027. We've emailed them; they can turn auto-renewal off before then.";
    mocks.proposeRenewalPrice.mockResolvedValue(
      answered({ kind: "saved", line }),
    );
    renderEditor();
    type("5250");
    await save();
    expect(resultLine()).toBe(line);
    expect(latestToast()?.textContent).toContain(line);
    expect(
      screen.queryByText(
        "The license price for the next renewal. The buyer pays the service fee on top.",
      ),
    ).toBeNull();
    expect((field() as HTMLInputElement).value).toBe("");
  });

  it("asks before a free extension and saves with the confirmation; Not now saves nothing", async () => {
    mocks.proposeRenewalPrice.mockResolvedValue(
      answered({
        kind: "confirm_extension",
        renewalDate: "20 Nov 2027",
        extendTo: "30 Nov 2027",
        total: "CA$5,775.00",
      }),
    );
    renderEditor();
    type("5250");
    await save();
    expect(inSheet().getByText("Extend this license for free?")).toBeTruthy();
    expect(
      inSheet().getByText(
        "The renewal on 20 Nov 2027 is less than 45 days away. To give the buyer 45 days' notice, their current term is extended to 30 Nov 2027 at no charge, and then renews at CA$5,775.00.",
      ),
    ).toBeTruthy();
    await press("Not now");
    expect(noSheet()).toBeNull();
    expect(mocks.proposeRenewalPrice).toHaveBeenCalledTimes(1);

    await save();
    mocks.proposeRenewalPrice.mockResolvedValue(
      answered({
        kind: "saved",
        line: "Saved. The license now ends on 30 Nov 2027 and renews at CA$5,775.00. We've emailed the buyer.",
      }),
    );
    await press("Save and extend");
    expect(mocks.proposeRenewalPrice).toHaveBeenLastCalledWith({
      licenseId: LICENSE_ID,
      licensePriceCents: 525_000,
      confirmExtension: true,
    });
    expect(noSheet()).toBeNull();
    expect(resultLine()).toBe(
      "Saved. The license now ends on 30 Nov 2027 and renews at CA$5,775.00. We've emailed the buyer.",
    );
  });
});
