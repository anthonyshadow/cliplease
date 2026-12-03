import { describe, expect, it } from "vitest";
import {
  OFFLINE_STRIPE_KEY,
  OFFLINE_WEBHOOK_SECRET,
} from "../../../tests/helpers/stripe-offline";
import {
  CURRENCY_ACCOUNT_COUNTRY,
  CurrencyNotEnabledError,
  createPaymentsRegistry,
  paymentsDriver,
} from "./registry";

// Injected env: env.ts itself refuses PAYMENTS_DRIVER=fake outside development and test, so the refusal can only be
// tested here.
const testEnv: Parameters<typeof createPaymentsRegistry>[0] = {
  APP_ENV: "test",
  PAYMENTS_DRIVER: "fake",
  ENABLED_CURRENCIES: ["cad"],
  APP_URL: "http://fake.test",
};

describe("paymentsDriver registry (07 D95)", () => {
  it("gives each currency its own memoized driver", () => {
    const registry = createPaymentsRegistry({
      ...testEnv,
      ENABLED_CURRENCIES: ["cad", "usd"],
    });
    expect(registry("cad")).toBe(registry("cad"));
    expect(registry("cad").currency).toBe("cad");
    expect(registry("usd").currency).toBe("usd");
    expect(registry("usd")).not.toBe(registry("cad"));
  });

  it("refuses a currency outside ENABLED_CURRENCIES", () => {
    const registry = createPaymentsRegistry(testEnv);
    expect(() => registry("usd")).toThrow(CurrencyNotEnabledError);
  });

  it("refuses the fake driver outside development and test", () => {
    for (const APP_ENV of ["preview", "production"] as const) {
      const registry = createPaymentsRegistry({ ...testEnv, APP_ENV });
      expect(() => registry("cad")).toThrow(/development or test/);
    }
  });

  it("builds the Stripe driver from the currency's key, in any APP_ENV (P24)", () => {
    for (const APP_ENV of ["test", "production"] as const) {
      const registry = createPaymentsRegistry({
        ...testEnv,
        APP_ENV,
        PAYMENTS_DRIVER: "stripe",
        STRIPE_SECRET_KEY_CAD: OFFLINE_STRIPE_KEY,
        STRIPE_WEBHOOK_SECRET_CAD: OFFLINE_WEBHOOK_SECRET,
      });
      expect(registry("cad")).toMatchObject({
        name: "stripe",
        currency: "cad",
      });
      expect(registry("cad")).toBe(registry("cad"));
      expect(() => registry("usd")).toThrow(CurrencyNotEnabledError);
    }
  });

  it("uses the app's env: the fake CAD driver in test", () => {
    expect(paymentsDriver("cad").name).toBe("fake");
    expect(paymentsDriver("cad").currency).toBe("cad");
    expect(paymentsDriver("cad")).toBe(paymentsDriver("cad"));
    expect(CURRENCY_ACCOUNT_COUNTRY).toEqual({ cad: "CA", usd: "US" });
  });
});

const REQUEST = "6f4c8d7e-1a2b-4c3d-8e9f-0a1b2c3d4e5f";

describe("the fake driver (07 D35)", () => {
  const fake = createPaymentsRegistry(testEnv)("cad");

  it("turns payouts on without Stripe", async () => {
    await expect(
      fake.createConnectedAccount({
        id: "c1",
        email: "maya@example.com",
        displayName: "Maya R.",
      }),
    ).resolves.toBe("acct_fake_c1");
    // The injected APP_URL, not the process env's.
    await expect(fake.createOnboardingLink("acct_fake_c1")).resolves.toBe(
      "http://fake.test/dashboard/settings?payouts=returned",
    );
    // Back to where the creator started (owner answer Q-94 a), keeping its own query.
    await expect(
      fake.createOnboardingLink("acct_fake_c1", {
        returnTo: "/dashboard/videos/v1?step=review",
      }),
    ).resolves.toBe(
      "http://fake.test/dashboard/videos/v1?step=review&payouts=returned",
    );
    await expect(fake.fetchPayoutsStatus("acct_fake_c1")).resolves.toEqual({
      status: "active",
      payoutsActive: true,
      needsInfo: false,
    });
  });

  it("opens a checkout for its own currency only, at the dev page, with no key or email in the URL (07 D35, D95)", async () => {
    const input = {
      currency: "cad" as const,
      requestId: REQUEST,
      buyerToken: "t".repeat(43),
      buyerEmail: "sam@dailylaughs.com",
      licensePriceCents: 157500,
      platformFeeCents: 15750,
      licenseLabel: "First snow · Paid social ads · 1 year · Worldwide",
      checkoutExpiresAt: new Date(),
      saveCardForRenewal: false,
      renewalConsentLine: null,
    };
    await expect(fake.createCheckout(input)).resolves.toEqual({
      sessionId: `cs_fake_${REQUEST}`,
      url: `http://fake.test/dev/fake-checkout/${REQUEST}`,
    });
    await expect(
      fake.createCheckout({ ...input, currency: "usd" }),
    ).rejects.toThrow("a usd checkout on the cad account");
  });

  it("captures and cancels a fake PaymentIntent, and refuses any other id before reading anything", async () => {
    await expect(fake.capture(`pi_fake_${REQUEST}`, "k")).resolves.toEqual({
      ok: true,
    });
    await expect(
      fake.cancel(`pi_fake_${REQUEST}`, "abandoned", "k"),
    ).resolves.toEqual({ ok: true });
    for (const id of ["pi_1", `cs_fake_${REQUEST}`, "pi_fake_x"]) {
      await expect(fake.getAuthorization(id)).rejects.toThrow(
        "unknown pi_fake id",
      );
      await expect(fake.capture(id, "k")).rejects.toThrow("unknown pi_fake id");
    }
    await expect(fake.retrieveCheckout(`pi_fake_${REQUEST}`)).rejects.toThrow(
      "unknown cs_fake id",
    );
  });

  it("refuses a refund or a reversal that isn't the request's before reading anything, and every webhook", async () => {
    await expect(
      fake.reverseTransfer({
        requestId: "r1",
        transferId: "tr_1",
        idempotencyKey: "k",
      }),
    ).rejects.toThrow("not a request id");
    await expect(
      fake.refund({
        requestId: "r1",
        paymentIntentId: "pi_1",
        idempotencyKey: "k",
      }),
    ).rejects.toThrow("unknown pi_fake id");
    await expect(fake.parseWebhook("{}", "sig")).rejects.toThrow();
  });
});
