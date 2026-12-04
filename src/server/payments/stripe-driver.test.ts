import Stripe from "stripe";
import { describe, expect, it } from "vitest";
import { captureLogEvents } from "../../../tests/helpers/logs";
import {
  checkoutInput,
  list,
  OFFLINE_STRIPE_KEY,
  OFFLINE_WEBHOOK_SECRET,
  offlineStripeDriver,
  type SeenStripeRequest,
  type StripeAnswer,
  signWebhook,
  stripeError,
  stripeFixture,
  v2Account,
  withValues,
} from "../../../tests/helpers/stripe-offline";
import { STRIPE_API_VERSION, stripeClient } from "./stripe-driver";

// The Stripe driver (P24's Connect half, P25's license checkout, P25b's refund and take-back; 02 §5.8, 07 D74, D86,
// D93, D95, D96, D107, D139) through a real client that never leaves the process.

const APP = "https://cliplease.test";
const ACCT = "acct_FIXTURE";

const driverAnswering = (answer: (r: SeenStripeRequest) => StripeAnswer) =>
  offlineStripeDriver(answer, APP);

/** Refuses every POST with `refusal`, then answers each read by its path from `reads` (any other: 404). */
const refusedThen =
  (refusal: StripeAnswer, reads: Record<string, StripeAnswer>) =>
  (r: SeenStripeRequest): StripeAnswer =>
    r.method === "POST"
      ? refusal
      : (reads[r.path] ?? stripeError(404, "invalid_request_error"));

/** A refund Stripe made but failed: it gave nothing back. */
const failedRefund = withValues(stripeFixture("refund-succeeded"), {
  id: "re_failed",
  status: "failed",
});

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
    const keys = {
      STRIPE_SECRET_KEY_CAD: OFFLINE_STRIPE_KEY,
      STRIPE_WEBHOOK_SECRET_CAD: OFFLINE_WEBHOOK_SECRET,
    };
    expect(stripeClient("cad", keys)).toBe(stripeClient("cad", keys));
    expect(
      stripeClient("cad", { ...keys, STRIPE_SECRET_KEY_CAD: "sk_test_other" }),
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

const ID = "6f4c8d7e-1a2b-4c3d-8e9f-0a1b2c3d4e5f";
const piFixture = () => stripeFixture("pi-requires-capture");
const form = (r: SeenStripeRequest | undefined) => new URLSearchParams(r?.body);

describe("createCheckout (02 §5.8; 07 D74, D95)", () => {
  const input = (over: Parameters<typeof checkoutInput>[1] = {}) =>
    checkoutInput(ID, over);

  it("sends the built session once per request and returns Stripe's id and hosted URL", async () => {
    const { driver, seen } = driverAnswering(() => ({
      json: {
        id: "cs_test_1",
        object: "checkout.session",
        url: "https://checkout.stripe.com/c/pay/cs_test_1",
      },
    }));
    await expect(driver.createCheckout(input())).resolves.toEqual({
      sessionId: "cs_test_1",
      url: "https://checkout.stripe.com/c/pay/cs_test_1",
    });
    expect(seen).toMatchObject([
      { method: "POST", path: "/v1/checkout/sessions" },
    ]);
    expect(seen[0]?.headers.get("idempotency-key")).toBe(
      `checkout-session:${ID}`,
    );
    const sent = form(seen[0]);
    expect(sent.get("line_items[0][price_data][currency]")).toBe("cad");
    expect(sent.get("line_items[1][price_data][currency]")).toBe("cad");
    expect(sent.get("payment_intent_data[capture_method]")).toBe("manual");
    expect(sent.get("success_url")).toContain(
      "session_id={CHECKOUT_SESSION_ID}",
    );
  });

  it("refuses another currency's checkout and an auto-renewal one before any request", async () => {
    const { driver, seen } = driverAnswering(() => ({ json: {} }));
    await expect(
      driver.createCheckout(input({ currency: "usd" })),
    ).rejects.toThrow("a usd checkout on the cad account");
    await expect(
      driver.createCheckout(
        input({ saveCardForRenewal: true, renewalConsentLine: "Renews…" }),
      ),
    ).rejects.toThrow("auto-renewal arrives in P25c");
    expect(seen).toEqual([]);
  });
});

describe("retrieveCheckout (02 §5.8, §8.3)", () => {
  const session = (status: string) => ({
    json: {
      id: "cs_test_1",
      object: "checkout.session",
      status,
      client_reference_id: ID,
      payment_intent: status === "open" ? null : "pi_1",
      amount_total: 173_250,
      currency: "cad",
      url:
        status === "open"
          ? "https://checkout.stripe.com/c/pay/cs_test_1"
          : null,
      expires_at: 1_796_925_000,
    },
  });

  it("reads an open session with its URL and expiry, and a completed one with its PaymentIntent", async () => {
    await expect(
      driverAnswering(() => session("open")).driver.retrieveCheckout(
        "cs_test_1",
      ),
    ).resolves.toEqual({
      sessionId: "cs_test_1",
      requestId: ID,
      paymentIntentId: null,
      amountTotalCents: 173_250,
      currency: "cad",
      status: "open",
      url: "https://checkout.stripe.com/c/pay/cs_test_1",
      expiresAt: new Date(1_796_925_000_000),
    });
    await expect(
      driverAnswering(() => session("complete")).driver.retrieveCheckout(
        "cs_test_1",
      ),
    ).resolves.toMatchObject({
      status: "complete",
      paymentIntentId: "pi_1",
      url: null,
      expiresAt: null,
    });
  });
});

describe("getAuthorization (07 D74, D76; spike S3)", () => {
  const authorizationOf = async (pi: Record<string, unknown>) => {
    const { driver, seen } = driverAnswering(() => ({ json: pi }));
    const auth = await driver.getAuthorization("pi_FIXTURE");
    expect(seen[0]?.query.get("expand[0]")).toBe("latest_charge.refunds");
    return auth;
  };

  it("maps the spike's held PaymentIntent: CAD, the hold's deadline, Radar's level, a platform charge", async () => {
    await expect(authorizationOf(piFixture())).resolves.toEqual({
      paymentIntentId: "pi_FIXTURE",
      status: "requires_capture",
      amountCents: 1_200,
      currency: "cad",
      applicationFeeCents: null,
      destination: null,
      transferGroup: "license-request:spike-1",
      onBehalfOf: null,
      chargeId: "ch_FIXTURE",
      riskLevel: "normal",
      amountRefundedCents: 0,
      refundId: null,
      captureMethod: "manual",
      metadataRequestId: "spike-1",
      authorizedAt: new Date(1_796_320_193_000),
      captureBefore: new Date(1_796_924_993_000),
      requestId: "spike-1",
      customerId: null,
      paymentMethodId: "pm_FIXTURE",
      setupFutureUsage: null,
      card: null,
    });
  });

  it("leaves a missing capture_before null (computeExpiresAt's fallback) and reads other Radar levels", async () => {
    await expect(
      authorizationOf(
        withValues(piFixture(), {
          "latest_charge.payment_method_details.card.capture_before": null,
        }),
      ),
    ).resolves.toMatchObject({ captureBefore: null });
    await expect(
      authorizationOf(
        withValues(piFixture(), {
          "latest_charge.outcome.risk_level": "elevated",
        }),
      ),
    ).resolves.toMatchObject({ riskLevel: "elevated" });
    await expect(
      authorizationOf(
        withValues(piFixture(), { "latest_charge.outcome": null }),
      ),
    ).resolves.toMatchObject({ riskLevel: null });
  });

  it("reads a payment refunded in full: spike S6's amount, and the newest refund that gave it back (Q-206)", async () => {
    const refunded = stripeFixture("pi-refunded");
    await expect(authorizationOf(refunded)).resolves.toMatchObject({
      status: "succeeded",
      amountRefundedCents: 1_200,
      refundId: null,
    });
    await expect(
      authorizationOf(
        withValues(refunded, {
          "latest_charge.refunds": list(
            [failedRefund, stripeFixture("refund-succeeded")],
            "/v1/refunds",
          ).json,
        }),
      ),
    ).resolves.toMatchObject({
      amountRefundedCents: 1_200,
      refundId: "re_FIXTURE",
    });
  });

  it("reads nothing refunded on a held payment or one with no charge", async () => {
    await expect(authorizationOf(piFixture())).resolves.toMatchObject({
      amountRefundedCents: 0,
      refundId: null,
    });
    await expect(
      authorizationOf(withValues(piFixture(), { latest_charge: null })),
    ).resolves.toMatchObject({
      amountRefundedCents: 0,
      refundId: null,
      chargeId: null,
    });
  });

  it("refuses a status this code doesn't know instead of guessing", async () => {
    await expect(
      authorizationOf(withValues(piFixture(), { status: "requires_sorcery" })),
    ).rejects.toThrow('unexpected status "requires_sorcery"');
  });
});

describe("capture and cancel (07 D24, D30)", () => {
  it("captures with the domain's key", async () => {
    const { driver, seen } = driverAnswering(() => ({
      json: { id: "pi_1", object: "payment_intent", status: "succeeded" },
    }));
    await expect(driver.capture("pi_1", `pi-capture:${ID}:1`)).resolves.toEqual(
      { ok: true },
    );
    expect(seen).toMatchObject([
      { method: "POST", path: "/v1/payment_intents/pi_1/capture" },
    ]);
    expect(seen[0]?.headers.get("idempotency-key")).toBe(`pi-capture:${ID}:1`);
  });

  it("answers a refused capture by its class", async () => {
    const { driver } = driverAnswering(() =>
      stripeError(400, "invalid_request_error", "charge_expired_for_capture"),
    );
    await expect(driver.capture("pi_1", "k")).resolves.toEqual({
      ok: false,
      kind: "permanent",
      code: "charge_expired_for_capture",
    });
  });

  it("cancels with Stripe's reason and the key, and calls an already canceled PaymentIntent done", async () => {
    const { driver, seen } = driverAnswering(() => ({
      json: { id: "pi_1", object: "payment_intent", status: "canceled" },
    }));
    await expect(
      driver.cancel(
        "pi_1",
        "requested_by_customer",
        `pi-cancel:${ID}:decline:1`,
      ),
    ).resolves.toEqual({ ok: true });
    expect(form(seen[0]).get("cancellation_reason")).toBe(
      "requested_by_customer",
    );
    expect(seen[0]?.headers.get("idempotency-key")).toBe(
      `pi-cancel:${ID}:decline:1`,
    );

    // Stripe's refusal names the PaymentIntent's state: already canceled is done, captured is not.
    const refusedAt = (status: string) =>
      driverAnswering(() =>
        stripeError(
          400,
          "invalid_request_error",
          "payment_intent_unexpected_state",
          { payment_intent: { id: "pi_1", object: "payment_intent", status } },
        ),
      ).driver.cancel("pi_1", "abandoned", "k");
    await expect(refusedAt("canceled")).resolves.toEqual({ ok: true });
    await expect(refusedAt("succeeded")).resolves.toEqual({
      ok: false,
      kind: "permanent",
      code: "payment_intent_unexpected_state",
    });
  });
});

describe("transfers (07 D74, D75, D95)", () => {
  const transfer = {
    requestId: ID,
    chargeId: "ch_1",
    destinationAccountId: "acct_creator",
    amountCents: 157_500,
  };

  it("sends exactly the license price in CAD from the charge, in its own group, with the domain's key", async () => {
    const { driver, seen } = driverAnswering(() => ({
      json: stripeFixture("transfer"),
    }));
    await expect(
      driver.createTransfer({
        ...transfer,
        idempotencyKey: `transfer:${ID}:1`,
      }),
    ).resolves.toEqual({ ok: true, transferId: "tr_FIXTURE" });
    expect(seen[0]?.path).toBe("/v1/transfers");
    expect(Object.fromEntries(form(seen[0]))).toEqual({
      amount: "157500",
      currency: "cad",
      destination: "acct_creator",
      source_transaction: "ch_1",
      transfer_group: `license-request:${ID}`,
      "metadata[license_request_id]": ID,
    });
    expect(seen[0]?.headers.get("idempotency-key")).toBe(`transfer:${ID}:1`);
  });

  it("answers a creator who can't receive transfers yet with spike S5's permanent code", async () => {
    const { driver } = driverAnswering(() =>
      stripeError(
        400,
        "invalid_request_error",
        "insufficient_capabilities_for_transfer",
      ),
    );
    await expect(
      driver.createTransfer({ ...transfer, idempotencyKey: "k" }),
    ).resolves.toEqual({
      ok: false,
      kind: "permanent",
      code: "insufficient_capabilities_for_transfer",
    });
  });

  it("lists a request's transfers by its group", async () => {
    const { driver, seen } = driverAnswering(() =>
      list([stripeFixture("transfer")], "/v1/transfers"),
    );
    await expect(driver.findTransfers(ID)).resolves.toEqual([
      {
        transferId: "tr_FIXTURE",
        amountCents: 1_000,
        amountReversedCents: 0,
        reversalId: null,
        destinationAccountId: "acct_FIXTURE",
      },
    ]);
    expect(seen[0]?.query.get("transfer_group")).toBe(`license-request:${ID}`);
  });

  it("reads spike S6's reversed transfer: all of it taken back, its reversal, the same creator when expanded", async () => {
    const reversed = stripeFixture("transfer-reversed");
    const listOf = (transfer: Record<string, unknown>) =>
      driverAnswering(() =>
        list([transfer], "/v1/transfers"),
      ).driver.findTransfers(ID);
    const read = {
      transferId: "tr_FIXTURE",
      amountCents: 1_000,
      amountReversedCents: 1_000,
      reversalId: "trr_FIXTURE",
      destinationAccountId: "acct_FIXTURE",
    };
    await expect(listOf(reversed)).resolves.toEqual([read]);
    await expect(
      listOf(
        withValues(reversed, {
          destination: { id: "acct_FIXTURE", object: "account" },
        }),
      ),
    ).resolves.toEqual([read]);
  });
});

describe("refund (07 D86; owner answer OQ-13)", () => {
  const refund = { requestId: "r1", paymentIntentId: "pi_1" };
  /** Refuses the refund as already made, then answers the refunds read with `listed`. */
  const refusedAsRefunded = (listed: StripeAnswer) =>
    refusedThen(
      stripeError(400, "invalid_request_error", "charge_already_refunded"),
      { "/v1/refunds": listed },
    );

  it("refunds the whole payment once, under the domain's key as given", async () => {
    const { driver, seen } = driverAnswering(() => ({
      json: stripeFixture("refund-succeeded"),
    }));
    await expect(
      driver.refund({ ...refund, idempotencyKey: "refund:r1:3" }),
    ).resolves.toEqual({
      ok: true,
      refundId: "re_FIXTURE",
      status: "succeeded",
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.method).toBe("POST");
    expect(seen[0]?.path).toBe("/v1/refunds");
    expect(seen[0]?.headers.get("idempotency-key")).toBe("refund:r1:3");
    expect(Object.fromEntries(form(seen[0]))).toEqual({
      payment_intent: "pi_1",
      "metadata[license_request_id]": "r1",
      "metadata[cause]": "admin_revoke",
      "metadata[app_url]": APP,
    });
  });

  it("answers a refund Stripe made but failed as Stripe's no, logged by code and kind only", async () => {
    const { driver } = driverAnswering(() => ({
      json: withValues(stripeFixture("refund-succeeded"), { status: "failed" }),
    }));
    const logs = captureLogEvents("payments.refund_failed");
    await expect(
      driver.refund({ ...refund, idempotencyKey: "k" }),
    ).resolves.toEqual({ ok: false, kind: "permanent", code: "refund_failed" });
    const { events, written } = logs();
    expect(events).toEqual([
      expect.objectContaining({
        event: "payments.refund_failed",
        requestId: "r1",
        stripeCode: "refund_failed",
        kind: "permanent",
      }),
    ]);
    expect(written).not.toContain("pi_1");
    expect(written).not.toContain("re_FIXTURE");
  });

  it("finishes a payment refunded already with Stripe's newest given-back refund, never a second one", async () => {
    const { driver, seen } = driverAnswering(
      refusedAsRefunded(
        list([failedRefund, stripeFixture("refund-succeeded")], "/v1/refunds"),
      ),
    );
    await expect(
      driver.refund({ ...refund, idempotencyKey: "refund:r1:1" }),
    ).resolves.toEqual({
      ok: true,
      refundId: "re_FIXTURE",
      status: "succeeded",
    });
    expect(seen.map((r) => `${r.method} ${r.path}`)).toEqual([
      "POST /v1/refunds",
      "GET /v1/refunds",
    ]);
    expect(Object.fromEntries(seen[1]?.query ?? [])).toEqual({
      payment_intent: "pi_1",
      limit: "10",
    });
  });

  it("lets the claim go when Stripe calls it refunded but lists no refund that gave it back, or can't be read", async () => {
    for (const listed of [
      list(
        [withValues(stripeFixture("refund-succeeded"), { status: "canceled" })],
        "/v1/refunds",
      ),
      stripeError(503, "api_error"),
    ]) {
      const { driver } = driverAnswering(refusedAsRefunded(listed));
      const logs = captureLogEvents("payments.refund_failed");
      const outcome = await driver.refund({ ...refund, idempotencyKey: "k" });
      logs();
      expect(outcome).toMatchObject({ ok: false, kind: "transient" });
    }
  });

  it("answers a disputed charge as permanent and a 5xx as transient, each in one request", async () => {
    for (const [answer, kind, code] of [
      [
        stripeError(400, "invalid_request_error", "charge_disputed"),
        "permanent",
        "charge_disputed",
      ],
      [stripeError(500, "api_error"), "transient", "StripeAPIError"],
    ] as const) {
      const { driver, seen } = driverAnswering(() => answer);
      const logs = captureLogEvents("payments.refund_failed");
      await expect(
        driver.refund({ ...refund, idempotencyKey: "k" }),
      ).resolves.toEqual({ ok: false, kind, code });
      expect(logs().events).toHaveLength(1);
      expect(seen).toHaveLength(1);
    }
  });
});

describe("reverseTransfer (07 D86; spike S6)", () => {
  const reversal = { requestId: "r1", transferId: "tr_1" };
  const reversalList = (...reversals: Record<string, unknown>[]) =>
    list(reversals, "/v1/transfers/tr_1/reversals");
  const secondReversal = stripeError(400, "invalid_request_error");
  const reversedTransfer = { json: stripeFixture("transfer-reversed") };

  it("takes the whole transfer back once, under the domain's key as given", async () => {
    const { driver, seen } = driverAnswering(() => ({
      json: stripeFixture("transfer-reversal"),
    }));
    await expect(
      driver.reverseTransfer({
        ...reversal,
        idempotencyKey: "transfer-reversal:r1:2",
      }),
    ).resolves.toEqual({ ok: true, reversalId: "trr_FIXTURE" });
    expect(seen).toHaveLength(1);
    expect(`${seen[0]?.method} ${seen[0]?.path}`).toBe(
      "POST /v1/transfers/tr_1/reversals",
    );
    expect(seen[0]?.headers.get("idempotency-key")).toBe(
      "transfer-reversal:r1:2",
    );
    expect(Object.fromEntries(form(seen[0]))).toEqual({
      "metadata[license_request_id]": "r1",
      "metadata[cause]": "admin_revoke",
      "metadata[app_url]": APP,
    });
  });

  it("finishes a transfer Stripe reads as reversed with its newest reversal, never a second one", async () => {
    const { driver, seen } = driverAnswering(
      refusedThen(secondReversal, {
        "/v1/transfers/tr_1": reversedTransfer,
        "/v1/transfers/tr_1/reversals": reversalList(
          stripeFixture("transfer-reversal"),
        ),
      }),
    );
    await expect(
      driver.reverseTransfer({ ...reversal, idempotencyKey: "k" }),
    ).resolves.toEqual({ ok: true, reversalId: "trr_FIXTURE" });
    expect(seen.map((r) => `${r.method} ${r.path}`)).toEqual([
      "POST /v1/transfers/tr_1/reversals",
      "GET /v1/transfers/tr_1",
      "GET /v1/transfers/tr_1/reversals",
    ]);
    expect(seen[2]?.query.get("limit")).toBe("10");
  });

  it("answers a refusal on a transfer still out as permanent with its code (balance_insufficient: S6 recorded none)", async () => {
    const { driver, seen } = driverAnswering(
      refusedThen(
        stripeError(400, "invalid_request_error", "balance_insufficient"),
        {
          "/v1/transfers/tr_1": { json: stripeFixture("transfer") },
        },
      ),
    );
    const logs = captureLogEvents("payments.reversal_failed");
    await expect(
      driver.reverseTransfer({ ...reversal, idempotencyKey: "k" }),
    ).resolves.toEqual({
      ok: false,
      kind: "permanent",
      code: "balance_insufficient",
    });
    expect(logs().events).toEqual([
      expect.objectContaining({
        requestId: "r1",
        stripeCode: "balance_insufficient",
        kind: "permanent",
      }),
    ]);
    expect(seen).toHaveLength(2);
  });

  it("lets the claim go when the transfer or its reversals can't be read, or none is listed", async () => {
    const unreadable: Record<string, StripeAnswer>[] = [
      { "/v1/transfers/tr_1": stripeError(503, "api_error") },
      {
        "/v1/transfers/tr_1": reversedTransfer,
        "/v1/transfers/tr_1/reversals": stripeError(503, "api_error"),
      },
      {
        "/v1/transfers/tr_1": reversedTransfer,
        "/v1/transfers/tr_1/reversals": reversalList(),
      },
    ];
    for (const reads of unreadable) {
      const { driver } = driverAnswering(refusedThen(secondReversal, reads));
      const logs = captureLogEvents("payments.reversal_failed");
      const outcome = await driver.reverseTransfer({
        ...reversal,
        idempotencyKey: "k",
      });
      logs();
      expect(outcome).toMatchObject({ ok: false, kind: "transient" });
    }
  });

  it("answers a 5xx as transient without reading the transfer", async () => {
    const { driver, seen } = driverAnswering(() =>
      stripeError(502, "api_error"),
    );
    const logs = captureLogEvents("payments.reversal_failed");
    await expect(
      driver.reverseTransfer({ ...reversal, idempotencyKey: "k" }),
    ).resolves.toEqual({
      ok: false,
      kind: "transient",
      code: "StripeAPIError",
    });
    logs();
    expect(seen).toHaveLength(1);
  });
});

describe("parseWebhook (02 §8.1; 07 D96, D107)", () => {
  const event = (type: string, object: Record<string, unknown>) =>
    JSON.stringify({
      id: "evt_1",
      object: "event",
      type,
      livemode: false,
      created: 1,
      data: { object },
    });
  const parse = async (payload: string, secret?: string) => {
    const { driver } = driverAnswering(() => ({ json: {} }));
    return driver.parseWebhook(payload, await signWebhook(payload, secret));
  };
  const metadata = { license_request_id: ID, app_url: APP };
  /** What every parsed test-mode event carries: its id and livemode. */
  const base = { id: "evt_1", livemode: false };

  it("maps a completed session with its request, PaymentIntent and app", async () => {
    await expect(
      parse(
        event("checkout.session.completed", {
          id: "cs_1",
          object: "checkout.session",
          metadata,
          client_reference_id: ID,
          payment_intent: "pi_1",
        }),
      ),
    ).resolves.toEqual({
      ...base,
      appUrl: APP,
      type: "checkout.session.completed",
      sessionId: "cs_1",
      requestId: ID,
      paymentIntentId: "pi_1",
    });
  });

  it("takes an expired session's request from client_reference_id when its metadata has none", async () => {
    await expect(
      parse(
        event("checkout.session.expired", {
          id: "cs_1",
          object: "checkout.session",
          metadata: {},
          client_reference_id: ID,
        }),
      ),
    ).resolves.toEqual({
      ...base,
      appUrl: null,
      type: "checkout.session.expired",
      sessionId: "cs_1",
      requestId: ID,
    });
  });

  it.each([
    "payment_intent.amount_capturable_updated",
    "payment_intent.succeeded",
    "payment_intent.canceled",
    "payment_intent.payment_failed",
  ])("maps %s by its PaymentIntent", async (type) => {
    await expect(
      parse(event(type, { id: "pi_1", object: "payment_intent", metadata })),
    ).resolves.toEqual({
      ...base,
      appUrl: APP,
      type,
      paymentIntentId: "pi_1",
      requestId: ID,
    });
  });

  it("ignores any other event, transfers included (ADR-20)", async () => {
    await expect(
      parse(event("transfer.created", { id: "tr_1", object: "transfer" })),
    ).resolves.toEqual({
      ...base,
      appUrl: null,
      type: "ignored",
      stripeType: "transfer.created",
    });
  });

  it("rejects a bad signature and one made with another account's secret", async () => {
    const { driver } = driverAnswering(() => ({ json: {} }));
    const payload = event("payment_intent.succeeded", {
      id: "pi_1",
      object: "payment_intent",
      metadata,
    });
    await expect(driver.parseWebhook(payload, "t=1,v1=bad")).rejects.toThrow();
    await expect(parse(payload, "whsec_another_account")).rejects.toThrow();
  });
});

describe("what later prompts build", () => {
  it("throws until P25c and P25d", async () => {
    const { driver, seen } = driverAnswering(() => ({ json: {} }));
    await expect(
      driver.detachPaymentMethod("pm_1", "pm-detach:pm_1"),
    ).rejects.toThrow("Stripe renewal charges arrive in P25c");
    await expect(
      driver.expireCheckout("cs_1", "checkout-expire:cs_1"),
    ).rejects.toThrow("Stripe renewal Checkout arrives in P25d");
    expect(seen).toEqual([]);
  });
});
