import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cancel,
  capture,
  chargeRenewal,
  createRenewalCheckout,
  expireCheckout,
  refund,
  reverseTransfer,
  transfer,
} from "./index";
import { CurrencyNotEnabledError, paymentsDriver } from "./registry";

const ID = "6f4c8d7e-1a2b-4c3d-8e9f-0a1b2c3d4e5f";
/** An off-session renewal charge's input (the wrapper adds its key). */
const RENEWAL_CHARGE = {
  requestId: ID,
  renewsLicenseId: "lic",
  customerId: "cus_x",
  paymentMethodId: "pm_x",
  amountCents: 519_750,
};
const PI = `pi_fake_${ID}`;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("payments wrappers (02 §5.8, 07 D95)", () => {
  it("captures on the currency's driver under the claim's key", async () => {
    const spy = vi.spyOn(paymentsDriver("cad"), "capture");
    await expect(capture("cad", ID, PI, 2)).resolves.toEqual({ ok: true });
    expect(spy).toHaveBeenCalledWith(PI, `pi-capture:${ID}:2`);
  });

  it("cancels with Stripe's reason for the domain's, under a key naming both", async () => {
    const spy = vi.spyOn(paymentsDriver("cad"), "cancel");
    await cancel("cad", ID, PI, "decline", 1);
    expect(spy).toHaveBeenLastCalledWith(
      PI,
      "requested_by_customer",
      `pi-cancel:${ID}:decline:1`,
    );
    await cancel("cad", ID, PI, "expire", 3);
    expect(spy).toHaveBeenLastCalledWith(
      PI,
      "abandoned",
      `pi-cancel:${ID}:expire:3`,
    );
  });

  it("never throws: a thrown capture or cancel is a transient failure named after its class (07 D25)", async () => {
    const driver = paymentsDriver("cad");
    vi.spyOn(driver, "capture").mockRejectedValue(new TypeError("x"));
    vi.spyOn(driver, "cancel").mockRejectedValue(new RangeError("y"));
    await expect(capture("cad", ID, PI, 1)).resolves.toEqual({
      ok: false,
      kind: "transient",
      code: "TypeError",
    });
    expect(driver.capture).toHaveBeenCalledWith(PI, `pi-capture:${ID}:1`);
    await expect(cancel("cad", ID, PI, "decline", 2)).resolves.toEqual({
      ok: false,
      kind: "transient",
      code: "RangeError",
    });
  });

  it("transfers on the currency's driver under the claim's key, and a thrown transfer is a transient failure (07 D75)", async () => {
    const driver = paymentsDriver("cad");
    const spy = vi.spyOn(driver, "createTransfer");
    await expect(
      transfer("cad", ID, `ch_fake_${ID}`, "acct_fake_x", 157500, 1),
    ).resolves.toEqual({ ok: true, transferId: `tr_fake_${ID}` });
    expect(spy).toHaveBeenCalledWith({
      requestId: ID,
      chargeId: `ch_fake_${ID}`,
      destinationAccountId: "acct_fake_x",
      amountCents: 157500,
      idempotencyKey: `transfer:${ID}:1`,
    });
    spy.mockRejectedValue(new TypeError("x"));
    await expect(
      transfer("cad", ID, `ch_fake_${ID}`, "acct_fake_x", 157500, 2),
    ).resolves.toEqual({ ok: false, kind: "transient", code: "TypeError" });
    expect(spy).toHaveBeenLastCalledWith(
      expect.objectContaining({ idempotencyKey: `transfer:${ID}:2` }),
    );
  });

  it("refunds and takes back on the currency's driver under the claim's keys, and a thrown call is a transient failure (07 D86)", async () => {
    const driver = paymentsDriver("cad");
    const refunds = vi.spyOn(driver, "refund").mockResolvedValue({
      ok: true,
      refundId: `re_fake_${ID}`,
      status: "succeeded",
    });
    await expect(refund("cad", ID, PI, 1)).resolves.toEqual({
      ok: true,
      refundId: `re_fake_${ID}`,
      status: "succeeded",
    });
    expect(refunds).toHaveBeenCalledWith({
      requestId: ID,
      paymentIntentId: PI,
      idempotencyKey: `refund:${ID}:1`,
    });
    const reversals = vi
      .spyOn(driver, "reverseTransfer")
      .mockResolvedValue({ ok: true, reversalId: `trr_fake_${ID}` });
    await expect(
      reverseTransfer("cad", ID, `tr_fake_${ID}`, 2),
    ).resolves.toEqual({ ok: true, reversalId: `trr_fake_${ID}` });
    expect(reversals).toHaveBeenCalledWith({
      requestId: ID,
      transferId: `tr_fake_${ID}`,
      idempotencyKey: `transfer-reversal:${ID}:2`,
    });
    refunds.mockRejectedValue(new TypeError("x"));
    reversals.mockRejectedValue(new RangeError("y"));
    await expect(refund("cad", ID, PI, 2)).resolves.toEqual({
      ok: false,
      kind: "transient",
      code: "TypeError",
    });
    await expect(
      reverseTransfer("cad", ID, `tr_fake_${ID}`, 3),
    ).resolves.toEqual({ ok: false, kind: "transient", code: "RangeError" });
  });

  it("still throws for a currency that isn't enabled: a configuration error, not a Stripe one", async () => {
    await expect(capture("usd", ID, PI, 1)).rejects.toBeInstanceOf(
      CurrencyNotEnabledError,
    );
    await expect(cancel("usd", ID, PI, "expire", 1)).rejects.toBeInstanceOf(
      CurrencyNotEnabledError,
    );
    await expect(
      transfer("usd", ID, `ch_fake_${ID}`, "acct_fake_x", 157500, 1),
    ).rejects.toBeInstanceOf(CurrencyNotEnabledError);
    await expect(refund("usd", ID, PI, 1)).rejects.toBeInstanceOf(
      CurrencyNotEnabledError,
    );
    await expect(
      reverseTransfer("usd", ID, `tr_fake_${ID}`, 1),
    ).rejects.toBeInstanceOf(CurrencyNotEnabledError);
  });
});

describe("renewal wrappers (02 §5.8, 07 D120, D125)", () => {
  const SESSION = `cs_fake_${ID}_r2`;

  it("charges under `renewal-charge:<id>:<attempt>`, the row's amount on the plan's Customer and card", async () => {
    const spy = vi
      .spyOn(paymentsDriver("cad"), "chargeRenewal")
      .mockResolvedValue({
        ok: true,
        paymentIntentId: PI,
        chargeId: `ch_fake_${ID}`,
      });
    await chargeRenewal("cad", RENEWAL_CHARGE, 2);
    expect(spy).toHaveBeenCalledWith({
      requestId: ID,
      renewsLicenseId: "lic",
      customerId: "cus_x",
      paymentMethodId: "pm_x",
      amountCents: 519_750,
      idempotencyKey: `renewal-charge:${ID}:2`,
    });
  });

  it("opens a Checkout under `renewal-checkout:<id>:<attempt>` and expires one under `checkout-expire:<session>`", async () => {
    const driver = paymentsDriver("cad");
    const create = vi
      .spyOn(driver, "createRenewalCheckout")
      .mockResolvedValue({ sessionId: SESSION, url: "u" });
    const expire = vi
      .spyOn(driver, "expireCheckout")
      .mockResolvedValue({ ok: true, status: "expired" });
    const input = {
      requestId: ID,
      renewsLicenseId: "lic",
      customerId: "cus_x",
      buyerEmail: "b@example.com",
      licensePriceCents: 472_500,
      platformFeeCents: 47_250,
      licenseLabel: "Renewal · …",
      saveCard: true,
      expiresAt: new Date("2027-11-20T15:00:00Z"),
      successUrl: "s",
      cancelUrl: "c",
    };
    await createRenewalCheckout("cad", input, 3);
    expect(create).toHaveBeenCalledWith({
      ...input,
      idempotencyKey: `renewal-checkout:${ID}:3`,
    });
    await expireCheckout("cad", SESSION);
    expect(expire).toHaveBeenCalledWith(SESSION, `checkout-expire:${SESSION}`);
  });

  it("never throws a charge or an expiry: a throw is a transient failure (D30: the next claim reconciles first)", async () => {
    const driver = paymentsDriver("cad");
    vi.spyOn(driver, "chargeRenewal").mockRejectedValue(new TypeError("x"));
    vi.spyOn(driver, "expireCheckout").mockRejectedValue(new RangeError("y"));
    await expect(chargeRenewal("cad", RENEWAL_CHARGE, 1)).resolves.toEqual({
      ok: false,
      kind: "transient",
      code: "TypeError",
      declineCode: null,
      adviceCode: null,
      paymentIntentId: null,
    });
    await expect(expireCheckout("cad", SESSION)).resolves.toEqual({
      ok: false,
      kind: "transient",
      code: "RangeError",
    });
  });
});
