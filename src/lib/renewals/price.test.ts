import { describe, expect, it } from "vitest";
import type { AutoRenewOffReason } from "@/lib/domain/values";
import { formatMoney } from "@/lib/format";
import {
  currentRenewalPrice,
  type ProposalPrice,
  type RenewalPlanPrice,
} from "./price";

// 07 D119, D138; the 1-year worked example: license CA$4,725.00 + service fee CA$472.50 = CA$5,197.50.
const PLAN: RenewalPlanPrice = {
  currency: "cad",
  renewalLicensePriceCents: 472_500,
  renewalPlatformFeeCents: 47_250,
  renewalAmountTotalCents: 519_750,
};
/** An increase to a CA$5,197.50 license: its own fee snapshot CA$519.75, total CA$5,717.25. */
const increase = (status: ProposalPrice["status"]): ProposalPrice => ({
  status,
  direction: "increase",
  newLicensePriceCents: 519_750,
  newPlatformFeeCents: 51_975,
  newAmountTotalCents: 571_725,
});
const AGREED = {
  currency: "cad",
  licensePriceCents: 472_500,
  platformFeeCents: 47_250,
  totalCents: 519_750,
};
const INCREASED = {
  currency: "cad",
  licensePriceCents: 519_750,
  platformFeeCents: 51_975,
  totalCents: 571_725,
};

describe("currentRenewalPrice (07 D119, D138)", () => {
  it("is the plan's agreed price with no proposal: CA$5,197.50", () => {
    const price = currentRenewalPrice(PLAN, null, null);
    expect(price).toEqual(AGREED);
    expect(formatMoney(price.totalCents, price.currency)).toBe("CA$5,197.50");
  });

  it("is a pending increase's price: CA$5,717.25", () => {
    const price = currentRenewalPrice(PLAN, increase("pending"), null);
    expect(price).toEqual(INCREASED);
    expect(formatMoney(price.totalCents, price.currency)).toBe("CA$5,717.25");
  });

  it.each<AutoRenewOffReason | null>(["price_increase_not_answered", null])(
    "is an unanswered (expired, still open) increase's price, reason %s",
    (reason) => {
      expect(currentRenewalPrice(PLAN, increase("expired"), reason)).toEqual(
        INCREASED,
      );
    },
  );

  it("is a declined increase's price when the decline turned auto-renewal off", () => {
    expect(
      currentRenewalPrice(
        PLAN,
        increase("declined"),
        "price_increase_declined",
      ),
    ).toEqual(INCREASED);
  });

  it.each<[ProposalPrice["status"], AutoRenewOffReason | null]>([
    ["declined", null],
    ["declined", "buyer_turned_off"],
    ["scheduled", null],
    ["accepted", null],
    ["applied", null],
    ["superseded", null],
  ])(
    "stays the plan's price for a %s increase (reason %s)",
    (status, reason) => {
      expect(currentRenewalPrice(PLAN, increase(status), reason)).toEqual(
        AGREED,
      );
    },
  );

  it("stays the plan's price for a decrease, even pending", () => {
    const decrease: ProposalPrice = {
      status: "pending",
      direction: "decrease",
      newLicensePriceCents: 400_000,
      newPlatformFeeCents: 40_000,
      newAmountTotalCents: 440_000,
    };
    expect(currentRenewalPrice(PLAN, decrease, null)).toEqual(AGREED);
  });

  it("carries the plan's currency", () => {
    expect(
      currentRenewalPrice(
        { ...PLAN, currency: "usd" },
        increase("pending"),
        null,
      ).currency,
    ).toBe("usd");
  });
});
