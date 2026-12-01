import { describe, expect, it } from "vitest";
import {
  type RenewalPriceSaved,
  renewalPriceInvalidMessage,
  renewalPriceSavedLine,
} from "./creator-copy";
import { renewalPriceFor } from "./price";

// 04 §11.12's result lines as owner answers Q-239 and Q-240 changed them, read from the view after the save.

const AGREED = renewalPriceFor(472_500, "cad", 1000);
const RAISED = renewalPriceFor(525_000, "cad", 1000);
const LOWERED = renewalPriceFor(400_000, "cad", 1000);
const RENEWAL = new Date("2027-11-20T15:00:00.000Z");

const saved = (over: Partial<RenewalPriceSaved>): RenewalPriceSaved => ({
  status: "applied",
  autoRenew: true,
  extendedTo: null,
  price: RAISED,
  renewalDate: RENEWAL,
  previousPrice: AGREED,
  ...over,
});

describe("renewalPriceSavedLine (04 §11.12; Q-239, Q-240)", () => {
  it("an increase with notice: the buyer pays it from the renewal date", () => {
    expect(renewalPriceSavedLine(saved({ status: "pending" }))).toBe(
      "Saved. The buyer pays CA$5,775.00 from their renewal on 20 Nov 2027. We've emailed them; they can turn auto-renewal off before then.",
    );
  });

  it("an increase with a free extension: the new end and the new price", () => {
    const end = new Date("2027-12-05T15:00:00.000Z");
    expect(
      renewalPriceSavedLine(
        saved({ status: "pending", extendedTo: end, renewalDate: end }),
      ),
    ).toBe(
      "Saved. The license now ends on 5 Dec 2027 and renews at CA$5,775.00. We've emailed the buyer.",
    );
  });

  it("auto-renewal off: the price of a manual renewal", () => {
    expect(renewalPriceSavedLine(saved({ autoRenew: false }))).toBe(
      "Saved. If the buyer renews, they pay CA$5,775.00. We've emailed them the new price.",
    );
  });

  it("a decrease before the lock: the next renewal", () => {
    expect(renewalPriceSavedLine(saved({ price: LOWERED }))).toBe(
      "Saved. The buyer pays CA$4,400.00 from their next renewal. We've told them.",
    );
  });

  it("a decrease inside the lock: the locked renewal stays, the next term pays less", () => {
    expect(
      renewalPriceSavedLine(saved({ status: "scheduled", price: LOWERED })),
    ).toBe(
      "Saved. The renewal on 20 Nov 2027 stays at CA$5,197.50; the buyer pays CA$4,400.00 from the term after it. We've told them.",
    );
  });
});

describe("renewalPriceInvalidMessage (04 §9.38)", () => {
  it.each([
    ["below_min", "cad", "Minimum is CA$10."],
    ["below_min", "usd", "Minimum is US$10."],
    ["not_whole", "cad", "Use whole dollars."],
    ["over_max", "cad", "Too high for one payment."],
  ] as const)("%s in %s → %s", (invalid, currency, message) => {
    expect(renewalPriceInvalidMessage(invalid, currency)).toBe(message);
  });
});
