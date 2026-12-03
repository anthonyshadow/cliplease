import Stripe from "stripe";
import { describe, expect, it } from "vitest";
import {
  OFFLINE_STRIPE_KEY,
  offlineStripeDriver,
  type SeenStripeRequest,
  type StripeAnswer,
  stripeError,
  stripeFixture,
  v2Account,
} from "../../../tests/helpers/stripe-offline";
import {
  STRIPE_API_VERSION,
  stripeClient,
  stripeFailure,
} from "./stripe-driver";

// The Stripe driver's Connect half (P24; 02 §5.8, 07 D93, D95, D139) through a real client that never leaves the process.

const APP = "https://cliplease.test";
const ACCT = "acct_FIXTURE";

const driverAnswering = (answer: (r: SeenStripeRequest) => StripeAnswer) =>
  offlineStripeDriver(answer, APP);

describe("the client (07 D95)", () => {
  it("pins the API version of stripe@23.0.0", () => {
    expect(STRIPE_API_VERSION).toBe(Stripe.API_VERSION);
  });

  it("signs with the account's key, sends the pinned version and names ClipLease", async () => {
    const { driver, seen } = driverAnswering(() => v2Account(ACCT, "active"));
    await driver.fetchPayoutsStatus(ACCT);
    expect(seen[0]?.headers.get("authorization")).toBe(
      `Bearer ${OFFLINE_STRIPE_KEY}`,
    );
    expect(seen[0]?.headers.get("stripe-version")).toBe(STRIPE_API_VERSION);
    expect(seen[0]?.headers.get("user-agent")).toContain("ClipLease/0.1.0");
  });

  it("is built from STRIPE_SECRET_KEY_CAD: one client per key", () => {
    const keys = { STRIPE_SECRET_KEY_CAD: OFFLINE_STRIPE_KEY };
    expect(stripeClient("cad", keys)).toBe(stripeClient("cad", keys));
    expect(
      stripeClient("cad", { STRIPE_SECRET_KEY_CAD: "sk_test_other" }),
    ).not.toBe(stripeClient("cad", keys));
  });
});

describe("createConnectedAccount (07 D93, D95)", () => {
  it("creates an Express individual in Canada on the CAD account, once per creator", async () => {
    const { driver, seen } = driverAnswering(() => ({
      json: stripeFixture("account-new"),
    }));
    await expect(
      driver.createConnectedAccount({
        id: "c1",
        email: "maya@example.com",
        displayName: "Maya",
      }),
    ).resolves.toBe(ACCT);
    expect(seen).toMatchObject([{ method: "POST", path: "/v2/core/accounts" }]);
    expect(seen[0]?.headers.get("idempotency-key")).toBe("connect-account:c1");
    expect(JSON.parse(seen[0]?.body ?? "")).toEqual({
      contact_email: "maya@example.com",
      display_name: "Maya",
      dashboard: "express",
      identity: { country: "CA", entity_type: "individual" },
      defaults: {
        currency: "cad",
        responsibilities: {
          fees_collector: "application",
          losses_collector: "application",
        },
      },
      configuration: {
        recipient: {
          capabilities: {
            stripe_balance: { stripe_transfers: { requested: true } },
          },
        },
      },
      metadata: { creator_profile_id: "c1" },
    });
  });
});

describe("createOnboardingLink (02 §6.2; owner answer Q-94)", () => {
  const linkAnswer = () => ({
    json: {
      object: "v2.core.account_link",
      account: ACCT,
      url: "https://connect.stripe.com/setup/e/x",
    },
  });

  it("returns a fresh hosted link back to Settings, with the setup route as refresh_url and no configurations", async () => {
    const { driver, seen } = driverAnswering(linkAnswer);
    await expect(driver.createOnboardingLink(ACCT)).resolves.toBe(
      "https://connect.stripe.com/setup/e/x",
    );
    expect(seen).toMatchObject([
      { method: "POST", path: "/v2/core/account_links" },
    ]);
    expect(JSON.parse(seen[0]?.body ?? "")).toEqual({
      account: ACCT,
      use_case: {
        type: "account_onboarding",
        account_onboarding: {
          refresh_url: `${APP}/api/stripe/onboarding`,
          return_url: `${APP}/dashboard/settings?payouts=returned`,
        },
      },
    });
  });

  it("carries a checked returnTo into both URLs", async () => {
    const { driver, seen } = driverAnswering(linkAnswer);
    await driver.createOnboardingLink(ACCT, {
      returnTo: "/dashboard/videos/v1?step=review",
    });
    const onboarding = JSON.parse(seen[0]?.body ?? "").use_case
      .account_onboarding;
    expect(onboarding).toEqual({
      refresh_url: `${APP}/api/stripe/onboarding?returnTo=%2Fdashboard%2Fvideos%2Fv1%3Fstep%3Dreview`,
      return_url: `${APP}/dashboard/videos/v1?step=review&payouts=returned`,
    });
  });
});

describe("fetchPayoutsStatus and its mapping (research stripe.md §4.4)", () => {
  async function statusOf(answer: ReturnType<typeof v2Account>) {
    const { driver, seen } = driverAnswering(() => answer);
    const result = await driver.fetchPayoutsStatus(ACCT);
    expect(seen[0]?.path).toBe(`/v2/core/accounts/${ACCT}`);
    expect([...(seen[0]?.query ?? [])]).toEqual([
      ["include[0]", "configuration.recipient"],
      ["include[1]", "requirements"],
    ]);
    return result;
  }

  it("reads the spike's accounts: active after onboarding, checking right after the return, needing info before", async () => {
    await expect(
      statusOf({ json: stripeFixture("account-active-ca") }),
    ).resolves.toEqual({
      status: "active",
      payoutsActive: true,
      needsInfo: false,
    });
    // Spike S2: restricted with a stale "past due" detail but nothing left to give is Stripe still verifying.
    await expect(
      statusOf({ json: stripeFixture("account-verifying-ca") }),
    ).resolves.toEqual({
      status: "pending",
      payoutsActive: false,
      needsInfo: false,
    });
    await expect(
      statusOf({ json: stripeFixture("account-new") }),
    ).resolves.toEqual({
      status: "restricted",
      payoutsActive: false,
      needsInfo: true,
    });
  });

  it.each([
    ["pending", "pending"],
    ["rejected", "rejected"],
    ["unsupported", "unsupported"],
    ["active", "active"],
  ] as const)("maps stripe_transfers %s to %s", async (transfers, status) => {
    await expect(statusOf(v2Account(ACCT, transfers))).resolves.toMatchObject({
      status,
    });
  });

  it("is not_started without the capability, and checking while restricted with nothing due now", async () => {
    await expect(statusOf(v2Account(ACCT))).resolves.toEqual({
      status: "not_started",
      payoutsActive: false,
      needsInfo: false,
    });
    await expect(
      statusOf(
        v2Account(ACCT, "restricted", {
          deadline: "eventually_due",
          entries: 1,
        }),
      ),
    ).resolves.toEqual({
      status: "pending",
      payoutsActive: false,
      needsInfo: false,
    });
  });

  it("reads a fake-driver account as unavailable without a request (P24 Ask 4)", async () => {
    const { driver, seen } = driverAnswering(() => v2Account(ACCT, "active"));
    await expect(driver.fetchPayoutsStatus("acct_fake_c1")).resolves.toEqual({
      status: "unsupported",
      payoutsActive: false,
      needsInfo: false,
    });
    expect(seen).toEqual([]);
  });

  it.each(["currently_due", "past_due"])(
    "needs info when the earliest deadline is %s",
    async (deadline) => {
      await expect(
        statusOf(v2Account(ACCT, "restricted", { deadline })),
      ).resolves.toEqual({
        status: "restricted",
        payoutsActive: false,
        needsInfo: true,
      });
    },
  );

  it("does not need info for an eventually-due requirement", async () => {
    await expect(
      statusOf(
        v2Account(ACCT, "active", { deadline: "eventually_due", entries: 1 }),
      ),
    ).resolves.toMatchObject({ status: "active", needsInfo: false });
  });
});

describe("enableNegativeBalanceDebits (07 D139; owner answer Q-259)", () => {
  it("turns the setting on for the connected account, each try under a new key", async () => {
    const { driver, seen } = driverAnswering(() => ({
      json: {
        object: "balance_settings",
        payments: { debit_negative_balances: true },
      },
    }));
    await expect(driver.enableNegativeBalanceDebits(ACCT)).resolves.toEqual({
      ok: true,
    });
    expect(seen).toMatchObject([
      { method: "POST", path: "/v1/balance_settings" },
    ]);
    expect(
      new URLSearchParams(seen[0]?.body).get(
        "payments[debit_negative_balances]",
      ),
    ).toBe("true");
    expect(seen[0]?.headers.get("stripe-account")).toBe(ACCT);
    expect(seen[0]?.headers.get("idempotency-key")).toMatch(
      /^connect-balance-settings:acct_FIXTURE:[0-9a-f-]{36}$/,
    );
  });

  it("answers Stripe's refusal as a permanent failure with its code", async () => {
    const { driver } = driverAnswering(() =>
      stripeError(400, "invalid_request_error", "setting_not_supported"),
    );
    await expect(driver.enableNegativeBalanceDebits(ACCT)).resolves.toEqual({
      ok: false,
      kind: "permanent",
      code: "setting_not_supported",
    });
  });
});

describe("stripeFailure", () => {
  it("classifies a lost connection, a rate limit and a 5xx as transient, Stripe's other answers as permanent", () => {
    const raw = { message: "offline" };
    expect(
      stripeFailure(new Stripe.errors.StripeConnectionError(raw)),
    ).toMatchObject({ kind: "transient" });
    expect(
      stripeFailure(new Stripe.errors.StripeRateLimitError(raw)),
    ).toMatchObject({ kind: "transient" });
    expect(
      stripeFailure(
        new Stripe.errors.StripeAPIError({ ...raw, statusCode: 503 }),
      ),
    ).toMatchObject({ kind: "transient" });
    expect(
      stripeFailure(
        new Stripe.errors.StripeInvalidRequestError({
          ...raw,
          statusCode: 400,
          code: "charge_already_refunded",
        }),
      ),
    ).toEqual({
      ok: false,
      kind: "permanent",
      code: "charge_already_refunded",
    });
    expect(stripeFailure(new TypeError("boom"))).toEqual({
      ok: false,
      kind: "transient",
      code: "TypeError",
    });
  });
});

describe("what later prompts build", () => {
  it("throws until P25, P25b, P25c and P25d", async () => {
    const { driver, seen } = driverAnswering(() => ({ json: {} }));
    await expect(driver.getAuthorization("pi_1")).rejects.toThrow(
      "Stripe checkout arrives in P25",
    );
    await expect(driver.parseWebhook("", "")).rejects.toThrow("arrives in P25");
    await expect(driver.findTransfers("r1")).rejects.toThrow("arrives in P25");
    await expect(
      driver.refund({
        requestId: "r1",
        paymentIntentId: "pi_1",
        idempotencyKey: "refund:r1:1",
      }),
    ).rejects.toThrow("Stripe refunds arrive in P25b");
    await expect(
      driver.detachPaymentMethod("pm_1", "pm-detach:pm_1"),
    ).rejects.toThrow("Stripe renewal charges arrive in P25c");
    await expect(
      driver.expireCheckout("cs_1", "checkout-expire:cs_1"),
    ).rejects.toThrow("Stripe renewal Checkout arrives in P25d");
    expect(seen).toEqual([]);
  });
});
