import Stripe from "stripe";
import { describe, expect, it } from "vitest";
import { captureLogEvents } from "../../../tests/helpers/logs";
import { SECOND_DETACH } from "../../../tests/helpers/stripe-account";
import {
  checkoutInput,
  list,
  lostConnection,
  OFFLINE_STRIPE_KEY,
  OFFLINE_WEBHOOK_SECRET,
  offlineStripeDriver,
  renewalCheckoutInput,
  type SeenStripeRequest,
  type StripeAnswer,
  signWebhook,
  stripeError,
  stripeFixture,
  v2Account,
  withValues,
} from "../../../tests/helpers/stripe-offline";
import {
  type CreateRenewalCheckoutInput,
  CustomerMissingError,
} from "./driver";
import { STRIPE_API_VERSION, stripeClient } from "./stripe-driver";

// The Stripe driver (P24's Connect half, P25's license checkout, P25b's refund and take-back, P25c's and P25d's renewals; 02 §5.8, 07 D74, D86,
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
      }),
    ).resolves.toBe(ACCT);
    expect(seen).toMatchObject([{ method: "POST", path: "/v2/core/accounts" }]);
    expect(seen[0]?.headers.get("idempotency-key")).toBe("connect-account:c1");
    // No display_name: it can change, and a retry under the same key must send the same body.
    expect(JSON.parse(seen[0]?.body ?? "")).toEqual({
      contact_email: "maya@example.com",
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

  it("answers a fake-driver account unsupported without a request (P24 Ask 4)", async () => {
    const { driver, seen } = driverAnswering(() => ({ json: {} }));
    await expect(
      driver.enableNegativeBalanceDebits("acct_fake_c1"),
    ).resolves.toEqual({ ok: false, kind: "permanent", code: "unsupported" });
    expect(seen).toEqual([]);
  });
});

const ID = "6f4c8d7e-1a2b-4c3d-8e9f-0a1b2c3d4e5f";
const piFixture = () => stripeFixture("pi-requires-capture");
/** Walk 7c's off-session renewal PaymentIntent as the create returned it (`latest_charge` expanded). */
const renewalPi = () => stripeFixture("pi-renewal-succeeded");

/** getAuthorization on `pi`, after checking it asked for the charge's refunds and the payment method (AD-186, 07 D125). */
async function authorizationOf(pi: Record<string, unknown>) {
  const { driver, seen } = driverAnswering(() => ({ json: pi }));
  const auth = await driver.getAuthorization("pi_FIXTURE");
  expect([
    seen[0]?.query.get("expand[0]"),
    seen[0]?.query.get("expand[1]"),
  ]).toEqual(["latest_charge.refunds", "payment_method"]);
  return auth;
}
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

  it("refuses another currency's checkout before any request", async () => {
    const { driver, seen } = driverAnswering(() => ({ json: {} }));
    await expect(
      driver.createCheckout(input({ currency: "usd" })),
    ).rejects.toThrow("a usd checkout on the cad account");
    expect(seen).toEqual([]);
  });

  it("sends the auto-renewal opt-in's fields under the same key (07 D114, D125)", async () => {
    const { driver, seen } = driverAnswering(() => ({
      json: {
        id: "cs_test_1",
        object: "checkout.session",
        url: "https://checkout.stripe.com/c/pay/cs_test_1",
      },
    }));
    await driver.createCheckout(
      input({ saveCardForRenewal: true, renewalConsentLine: "Renews…" }),
    );
    expect(seen[0]?.headers.get("idempotency-key")).toBe(
      `checkout-session:${ID}`,
    );
    const sent = form(seen[0]);
    expect(sent.get("customer_creation")).toBe("always");
    expect(sent.get("customer_email")).toBe("buyer@example.com");
    expect(sent.has("customer")).toBe(false);
    expect(sent.get("payment_intent_data[setup_future_usage]")).toBe(
      "off_session",
    );
    expect(sent.get("payment_intent_data[metadata][auto_renew]")).toBe("1");
    expect(
      sent.get("consent_collection[payment_method_reuse_agreement][position]"),
    ).toBe("auto");
    expect(sent.get("custom_text[submit][message]")).toBe("Renews…");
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
      paymentMethodId: null,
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

  it("checks the mapped event's shape (AGENTS.md §8): a request id that isn't a UUID names none, a bad id makes it ignored", async () => {
    await expect(
      parse(
        event("payment_intent.succeeded", {
          id: "pi_1",
          object: "payment_intent",
          metadata: { ...metadata, license_request_id: "not-a-uuid" },
        }),
      ),
    ).resolves.toMatchObject({ paymentIntentId: "pi_1", requestId: null });

    const logs = captureLogEvents("stripe.webhook_malformed");
    await expect(
      parse(
        event("payment_intent.succeeded", {
          id: "ch_1",
          object: "payment_intent",
          metadata,
        }),
      ),
    ).resolves.toEqual({
      ...base,
      appUrl: null,
      type: "ignored",
      stripeType: "payment_intent.succeeded",
    });
    expect(logs().events).toEqual([
      expect.objectContaining({
        eventId: "evt_1",
        type: "payment_intent.succeeded",
      }),
    ]);
    expect(JSON.stringify(logs().events)).not.toContain(APP);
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

describe("getAuthorization's saved card (07 D115, D125; owner answer Q-273; spike R1, walk 7c)", () => {
  const savedCardPi = () => stripeFixture("pi-saved-card-requires-capture");
  const VISA = { brand: "visa", last4: "4242", expMonth: 12, expYear: 2034 };

  it("reads an opted-in hold's Customer, card and off-session use", async () => {
    await expect(authorizationOf(savedCardPi())).resolves.toMatchObject({
      status: "requires_capture",
      captureMethod: "manual",
      customerId: "cus_FIXTURE",
      paymentMethodId: "pm_FIXTURE",
      setupFutureUsage: "off_session",
      card: VISA,
    });
  });

  it("reads no saved card on P24's hold that didn't opt in", async () => {
    await expect(authorizationOf(piFixture())).resolves.toMatchObject({
      customerId: null,
      paymentMethodId: null,
      setupFutureUsage: null,
      card: null,
    });
  });

  it("reads the off-session renewal: paid, captured automatically, grouped for its transfer, its card unexpanded", async () => {
    await expect(authorizationOf(renewalPi())).resolves.toMatchObject({
      status: "succeeded",
      captureMethod: "automatic",
      chargeId: "ch_FIXTURE",
      transferGroup: "license-request:walk-7c",
      customerId: "cus_FIXTURE",
      paymentMethodId: "pm_FIXTURE",
      card: null,
    });
  });

  it("reads an expanded Customer by its id, and a bare payment method id with no card", async () => {
    await expect(
      authorizationOf(
        withValues(savedCardPi(), {
          customer: { id: "cus_FIXTURE", object: "customer" },
        }),
      ),
    ).resolves.toMatchObject({ customerId: "cus_FIXTURE", card: VISA });
    await expect(
      authorizationOf(
        withValues(savedCardPi(), { payment_method: "pm_FIXTURE" }),
      ),
    ).resolves.toMatchObject({ paymentMethodId: "pm_FIXTURE", card: null });
  });

  it("counts a card as saved only on a Customer: a drifted session's off-session use still shows", async () => {
    await expect(
      authorizationOf(withValues(savedCardPi(), { customer: null })),
    ).resolves.toMatchObject({
      customerId: null,
      paymentMethodId: null,
      card: null,
      setupFutureUsage: "off_session",
    });
  });
});

describe("chargeRenewal (02 §5.8; 07 D120, D125; walk 7c)", () => {
  const charge = {
    requestId: "r1",
    renewsLicenseId: "l1",
    customerId: "cus_FIXTURE",
    paymentMethodId: "pm_FIXTURE",
    amountCents: 519_750,
    idempotencyKey: "renewal-charge:r1:2",
  };

  it("sends one off-session, confirmed, automatically captured CAD charge under the wrapper's key", async () => {
    const { driver, seen } = driverAnswering(() => ({ json: renewalPi() }));
    await expect(driver.chargeRenewal(charge)).resolves.toEqual({
      ok: true,
      paymentIntentId: "pi_FIXTURE",
      chargeId: "ch_FIXTURE",
    });
    expect(seen).toMatchObject([
      { method: "POST", path: "/v1/payment_intents" },
    ]);
    expect(seen[0]?.headers.get("idempotency-key")).toBe("renewal-charge:r1:2");
    expect(Object.fromEntries(form(seen[0]))).toEqual({
      amount: "519750",
      currency: "cad",
      customer: "cus_FIXTURE",
      payment_method: "pm_FIXTURE",
      off_session: "true",
      confirm: "true",
      capture_method: "automatic",
      "allowed_payment_method_types[0]": "card",
      transfer_group: "license-request:r1",
      description: "ClipLease renewal r1",
      "metadata[license_request_id]": "r1",
      "metadata[renews_license_id]": "l1",
      "metadata[kind]": "auto_renewal",
      "metadata[app_url]": APP,
      "expand[0]": "latest_charge",
    });
  });

  it("answers a PaymentIntent Stripe is still processing as transient with its id (Q-272)", async () => {
    const { driver } = driverAnswering(() => ({
      json: withValues(renewalPi(), { status: "processing" }),
    }));
    await expect(driver.chargeRenewal(charge)).resolves.toEqual({
      ok: false,
      kind: "transient",
      code: "status_processing",
      declineCode: null,
      adviceCode: null,
      paymentIntentId: "pi_FIXTURE",
    });
  });

  it("classes a decline from Stripe's error body, with its codes and PaymentIntent, and logs no message", async () => {
    const declined = withValues(renewalPi(), {
      id: "pi_declined",
      status: "requires_payment_method",
    });
    const { driver, seen } = driverAnswering(() =>
      stripeError(402, "card_error", "card_declined", {
        decline_code: "insufficient_funds",
        advice_code: "try_again_later",
        payment_intent: declined,
      }),
    );
    const logs = captureLogEvents("payments.renewal_charge_failed");
    await expect(driver.chargeRenewal(charge)).resolves.toEqual({
      ok: false,
      kind: "retry_later",
      code: "card_declined",
      declineCode: "insufficient_funds",
      adviceCode: "try_again_later",
      paymentIntentId: "pi_declined",
    });
    expect(seen).toHaveLength(1);
    expect(logs().events).toEqual([
      expect.objectContaining({
        requestId: "r1",
        kind: "retry_later",
        stripeCode: "card_declined",
        declineCode: "insufficient_funds",
      }),
    ]);
  });

  it("needs a new card after an invalid request, and is transient after a 5xx or a rate limit, in one request each", async () => {
    for (const [answer, kind] of [
      [
        stripeError(400, "invalid_request_error", "resource_missing"),
        "needs_new_card",
      ],
      [stripeError(500, "api_error"), "transient"],
      [stripeError(429, "rate_limit_error", "rate_limit"), "transient"],
    ] as const) {
      const { driver, seen } = driverAnswering(() => answer);
      const logs = captureLogEvents("payments.renewal_charge_failed");
      await expect(driver.chargeRenewal(charge)).resolves.toMatchObject({
        ok: false,
        kind,
      });
      logs();
      expect(seen).toHaveLength(1);
    }
  });
});

describe("findRenewalPayments (02 §5.8; 07 D120; spike R12)", () => {
  const FIND = { customerId: "cus_FIXTURE", requestId: "walk-7c" };
  const page = list(
    [
      withValues(renewalPi(), {
        id: "pi_paid",
        latest_charge: { id: "ch_paid", object: "charge" },
      }),
      withValues(renewalPi(), {
        id: "pi_declined",
        status: "requires_payment_method",
        latest_charge: null,
        last_payment_error: {
          type: "card_error",
          code: "card_declined",
          decline_code: "insufficient_funds",
          advice_code: "",
        },
      }),
      stripeFixture("pi-saved-card-requires-capture"),
    ],
    "/v1/payment_intents",
  );

  it("lists the chain Customer's PaymentIntents (never search) and keeps the renewal row's, oldest first", async () => {
    // Stripe pages newest first: the decline came before the payment that went through.
    const { driver, seen } = driverAnswering(() => page);
    await expect(driver.findRenewalPayments(FIND)).resolves.toEqual([
      {
        paymentIntentId: "pi_declined",
        status: "requires_payment_method",
        amountCents: 519_750,
        currency: "cad",
        chargeId: null,
        // Its last try's decline (an empty advice code is none): what a payment that was processing finishes by.
        failure: {
          code: "card_declined",
          declineCode: "insufficient_funds",
          adviceCode: null,
        },
      },
      {
        paymentIntentId: "pi_paid",
        status: "succeeded",
        amountCents: 519_750,
        currency: "cad",
        chargeId: "ch_paid",
        failure: null,
      },
    ]);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.method).toBe("GET");
    expect(seen[0]?.path).toBe("/v1/payment_intents");
    expect(Object.fromEntries(seen[0]?.query ?? [])).toEqual({
      customer: "cus_FIXTURE",
      limit: "20",
    });
  });

  it("reads a string latest_charge as the charge id, and throws when Stripe can't be asked", async () => {
    await expect(
      driverAnswering(() =>
        list([renewalPi()], "/v1/payment_intents"),
      ).driver.findRenewalPayments(FIND),
    ).resolves.toMatchObject([{ chargeId: "ch_FIXTURE" }]);
    await expect(
      driverAnswering(() =>
        stripeError(500, "api_error"),
      ).driver.findRenewalPayments(FIND),
    ).rejects.toThrow();
  });

  it("names a Customer Stripe no longer has (resource_missing on customer): the chain starts fresh (Q-284)", async () => {
    const missing = driverAnswering(() =>
      stripeError(404, "invalid_request_error", "resource_missing", {
        param: "customer",
      }),
    ).driver.findRenewalPayments(FIND);
    await expect(missing).rejects.toBeInstanceOf(CustomerMissingError);
    await expect(missing).rejects.toMatchObject({ customerId: "cus_FIXTURE" });
  });
});

describe("detachPaymentMethod (07 D115, D125; spike R2)", () => {
  const detach = (
    answer: StripeAnswer | ((r: SeenStripeRequest) => StripeAnswer),
  ) => {
    const { driver, seen } = driverAnswering(
      typeof answer === "function" ? answer : () => answer,
    );
    return {
      seen,
      outcome: driver.detachPaymentMethod("pm_FIXTURE", "pm-detach:pm_FIXTURE"),
    };
  };

  it("detaches under the key it is given", async () => {
    const { seen, outcome } = detach({
      json: withValues(stripeFixture("payment-method-card"), {
        customer: null,
      }),
    });
    await expect(outcome).resolves.toEqual({ ok: true });
    expect(seen).toMatchObject([
      { method: "POST", path: "/v1/payment_methods/pm_FIXTURE/detach" },
    ]);
    expect(seen[0]?.headers.get("idempotency-key")).toBe(
      "pm-detach:pm_FIXTURE",
    );
  });

  it("calls every invalid request ok: R2's code-less refusal, resource_missing, any other (research §1.2)", async () => {
    for (const answer of [
      SECOND_DETACH,
      stripeError(404, "invalid_request_error", "resource_missing"),
      stripeError(400, "invalid_request_error", "parameter_invalid_empty"),
    ]) {
      await expect(detach(answer).outcome).resolves.toEqual({ ok: true });
    }
  });

  it("answers a permission refusal as permanent, a 5xx or a lost connection as transient, logging the kind and code only, never throwing", async () => {
    for (const [answer, kind, code] of [
      [
        stripeError(403, "invalid_request_error", "secret_key_required"),
        "permanent",
        "secret_key_required",
      ],
      [stripeError(500, "api_error"), "transient", "StripeAPIError"],
      [lostConnection, "transient", "StripeConnectionError"],
    ] as const) {
      const logs = captureLogEvents("payments.pm_detach_failed");
      await expect(detach(answer).outcome).resolves.toEqual({
        ok: false,
        kind,
        code,
      });
      expect(logs().events).toEqual([
        expect.objectContaining({ kind, stripeCode: code }),
      ]);
    }
  });

  it("reads the card back after a transient failure: one on no Customer is done, one still attached a failure", async () => {
    for (const [customer, outcome] of [
      [null, { ok: true }],
      ["cus_FIXTURE", { ok: false, kind: "transient", code: "StripeAPIError" }],
    ] as const) {
      const { seen, outcome: detached } = detach((r) =>
        r.method === "GET"
          ? {
              json: withValues(stripeFixture("payment-method-card"), {
                customer,
              }),
            }
          : stripeError(500, "api_error"),
      );
      await expect(detached).resolves.toEqual(outcome);
      const readBack = seen.filter((r) => r.method === "GET");
      expect(readBack).toMatchObject([
        { path: "/v1/payment_methods/pm_FIXTURE" },
      ]);
      expect(readBack[0]?.headers.get("idempotency-key")).toBeNull();
    }
  });
});

/** A spike's saved error (Task 1) as Stripe answers it: its statusCode as the status, the rest as the body. */
function savedError(name: string): StripeAnswer {
  const { statusCode, ...error } = stripeFixture(name);
  return {
    status: Number(statusCode),
    json: { error },
    headers: { "stripe-should-retry": "false" },
  };
}

describe("createRenewalCheckout (02 §5.8; 07 D120, D125; owner answer Q-282; spike R7, R9)", () => {
  const recovery = (over: Partial<CreateRenewalCheckoutInput> = {}) =>
    renewalCheckoutInput(APP, over);
  const created = {
    json: {
      id: "cs_test_1",
      object: "checkout.session",
      url: "https://checkout.stripe.com/c/pay/cs_test_1",
    },
  };

  it("sends one session for the saved Customer under the wrapper's key, in this account's currency, and returns its id and URL", async () => {
    const { driver, seen } = driverAnswering(() => created);
    await expect(driver.createRenewalCheckout(recovery())).resolves.toEqual({
      sessionId: "cs_test_1",
      url: "https://checkout.stripe.com/c/pay/cs_test_1",
    });
    expect(seen).toMatchObject([
      { method: "POST", path: "/v1/checkout/sessions" },
    ]);
    expect(seen[0]?.headers.get("idempotency-key")).toBe(
      "renewal-checkout:r1:2",
    );
    const sent = form(seen[0]);
    expect(sent.get("customer")).toBe("cus_FIXTURE");
    expect(sent.has("customer_email")).toBe(false);
    expect(sent.get("adaptive_pricing[enabled]")).toBe("false");
    expect(sent.get("line_items[0][price_data][currency]")).toBe("cad");
    expect(sent.get("line_items[0][price_data][unit_amount]")).toBe("472500");
    expect(sent.get("line_items[1][price_data][currency]")).toBe("cad");
    expect(sent.get("line_items[1][price_data][unit_amount]")).toBe("47250");
    expect(sent.get("payment_intent_data[capture_method]")).toBe("automatic");
    expect(sent.get("payment_intent_data[setup_future_usage]")).toBe(
      "off_session",
    );
    expect(sent.get("payment_intent_data[metadata][kind]")).toBe(
      "renewal_checkout",
    );
    expect(sent.get("success_url")).toBe(
      `${APP}/licenses/l1?session_id={CHECKOUT_SESSION_ID}`,
    );
  });

  it("logs Stripe's code without the buyer and rethrows a refusal or a session with no URL", async () => {
    for (const [answer, code] of [
      [
        stripeError(400, "invalid_request_error", "parameter_invalid_empty"),
        "parameter_invalid_empty",
      ],
      [{ json: { ...created.json, url: null } }, "Error"],
    ] as const) {
      const { driver } = driverAnswering(() => answer);
      const logs = captureLogEvents("payments.renewal_checkout_failed");
      await expect(driver.createRenewalCheckout(recovery())).rejects.toThrow();
      const { events } = logs();
      expect(events).toEqual([
        expect.objectContaining({ requestId: "r1", stripeCode: code }),
      ]);
      expect(JSON.stringify(events)).not.toContain("buyer@example.com");
    }
  });

  it("names a Customer Stripe no longer has, so the domain opens again with none (Q-284)", async () => {
    const { driver } = driverAnswering(() =>
      stripeError(400, "invalid_request_error", "resource_missing", {
        param: "customer",
      }),
    );
    await expect(
      driver.createRenewalCheckout(recovery()),
    ).rejects.toBeInstanceOf(CustomerMissingError);
  });
});

describe("expireCheckout (02 §5.8; 07 D120; spike R8)", () => {
  const KEY = "checkout-expire:cs_1";
  const session = (status: string): StripeAnswer => ({
    json: { id: "cs_1", object: "checkout.session", status },
  });
  const expire = (answer: (r: SeenStripeRequest) => StripeAnswer) => {
    const { driver, seen } = driverAnswering(answer);
    return { result: driver.expireCheckout("cs_1", KEY), seen };
  };
  const keysOf = (seen: SeenStripeRequest[]) =>
    seen
      .filter((r) => r.method === "POST")
      .map((r) => r.headers.get("idempotency-key"));
  /** R8's refusal, then the session read back as `status`. */
  const refusedThenReads = (status: string) =>
    refusedThen(savedError("error-expire-complete-session"), {
      "/v1/checkout/sessions/cs_1": session(status),
    });

  it("expires an open session under the wrapper's key", async () => {
    const { result, seen } = expire(() => session("expired"));
    await expect(result).resolves.toEqual({ ok: true, status: "expired" });
    expect(seen).toMatchObject([
      { method: "POST", path: "/v1/checkout/sessions/cs_1/expire" },
    ]);
    expect(keysOf(seen)).toEqual([KEY]);
  });

  it.each(["complete", "expired"] as const)(
    "reads the session back after R8's refusal: %s is settled",
    async (status) => {
      const { result, seen } = expire(refusedThenReads(status));
      await expect(result).resolves.toEqual({ ok: true, status });
      expect(seen.map((r) => r.method)).toEqual(["POST", "GET"]);
      expect(keysOf(seen)).toEqual([KEY]);
    },
  );

  it("stays transient, logged by id and code, while the session still reads open", async () => {
    const logs = captureLogEvents("payments.checkout_expire_failed");
    const { result } = expire(refusedThenReads("open"));
    await expect(result).resolves.toEqual({
      ok: false,
      kind: "transient",
      code: "StripeInvalidRequestError",
    });
    expect(logs().events).toEqual([
      {
        event: "payments.checkout_expire_failed",
        level: "warn",
        sessionId: "cs_1",
        stripeCode: "StripeInvalidRequestError",
        ts: expect.any(String),
      },
    ]);
  });

  it("is transient when Stripe can't be reached at all, every retry under the same key", async () => {
    const logs = captureLogEvents("payments.checkout_expire_failed");
    const { result, seen } = expire(lostConnection);
    await expect(result).resolves.toMatchObject({
      ok: false,
      kind: "transient",
    });
    logs();
    expect(seen.some((r) => r.method === "GET")).toBe(true);
    expect(new Set(keysOf(seen))).toEqual(new Set([KEY]));
  });
});

describe("the recovery Checkout's session and payment (02 §5.8; spike R7, R8)", () => {
  it("reads R7's completed session with its PaymentIntent and R8's expired one, neither with a URL or an expiry", async () => {
    await expect(
      driverAnswering(() => ({
        json: stripeFixture("checkout-session-renewal-complete"),
      })).driver.retrieveCheckout("cs_FIXTURE"),
    ).resolves.toEqual({
      sessionId: "cs_FIXTURE",
      requestId: "spike-r7",
      paymentIntentId: "pi_FIXTURE",
      amountTotalCents: 519_750,
      currency: "cad",
      status: "complete",
      url: null,
      expiresAt: null,
    });
    await expect(
      driverAnswering(() => ({
        json: stripeFixture("checkout-session-expired"),
      })).driver.retrieveCheckout("cs_FIXTURE_expired"),
    ).resolves.toMatchObject({
      status: "expired",
      paymentIntentId: null,
      expiresAt: null,
    });
  });

  it("reads the recovery payment: paid now, captured automatically, the new card saved on the Customer", async () => {
    await expect(
      authorizationOf(stripeFixture("pi-renewal-checkout-succeeded")),
    ).resolves.toMatchObject({
      status: "succeeded",
      captureMethod: "automatic",
      setupFutureUsage: "off_session",
      customerId: "cus_FIXTURE",
      paymentMethodId: "pm_FIXTURE_new",
      card: { brand: "visa", last4: "3184", expMonth: 12, expYear: 2034 },
      captureBefore: null,
    });
  });
});

describe("chargeRenewal's declines as Stripe sent them (07 D120; spike R5, R6)", () => {
  const charge = {
    requestId: "r1",
    renewsLicenseId: "l1",
    customerId: "cus_FIXTURE",
    paymentMethodId: "pm_FIXTURE_old",
    amountCents: 519_750,
    idempotencyKey: "renewal-charge:r1:1",
  };

  it("asks the buyer to authenticate after R5's 3184 refusal, with its PaymentIntent", async () => {
    const { driver, seen } = driverAnswering(() =>
      savedError("error-authentication-required"),
    );
    const logs = captureLogEvents("payments.renewal_charge_failed");
    await expect(driver.chargeRenewal(charge)).resolves.toEqual({
      ok: false,
      kind: "needs_authentication",
      code: "authentication_required",
      declineCode: "authentication_required",
      adviceCode: null,
      paymentIntentId: "pi_FIXTURE_auth",
    });
    logs();
    expect(seen).toHaveLength(1);
  });

  it("tries R6's generic decline again later", async () => {
    const { driver } = driverAnswering(() =>
      savedError("error-charge-customer-fail"),
    );
    const logs = captureLogEvents("payments.renewal_charge_failed");
    await expect(driver.chargeRenewal(charge)).resolves.toEqual({
      ok: false,
      kind: "retry_later",
      code: "card_declined",
      declineCode: "generic_decline",
      adviceCode: "try_again_later",
      paymentIntentId: "pi_FIXTURE_fail",
    });
    logs();
  });
});

describe("parseWebhook on a card update (07 D125; owner answer Q-278; spike R11)", () => {
  const payload = JSON.stringify(
    stripeFixture("evt-payment-method-automatically-updated"),
  );

  it("verifies the signature and reads the updated card with no app", async () => {
    const { driver } = driverAnswering(() => ({ json: {} }));
    await expect(
      driver.parseWebhook(payload, await signWebhook(payload)),
    ).resolves.toMatchObject({
      type: "payment_method.automatically_updated",
      appUrl: null,
      paymentMethodId: "pm_FIXTURE_new",
      customerId: "cus_FIXTURE",
      previousBrand: "visa",
      card: { brand: "mastercard", last4: "4444" },
    });
  });

  it("rejects the same body signed with another account's secret", async () => {
    const { driver } = driverAnswering(() => ({ json: {} }));
    await expect(
      driver.parseWebhook(payload, await signWebhook(payload, "whsec_other")),
    ).rejects.toThrow();
  });

  it("ignores a card update whose card facts aren't a card's (last 4, expiry month)", async () => {
    const { driver } = driverAnswering(() => ({ json: {} }));
    for (const edits of [
      { "data.object.card.last4": "42" },
      { "data.object.card.exp_month": 13 },
    ]) {
      const bad = JSON.stringify(
        withValues(
          stripeFixture("evt-payment-method-automatically-updated"),
          edits,
        ),
      );
      await expect(
        driver.parseWebhook(bad, await signWebhook(bad)),
      ).resolves.toMatchObject({
        type: "ignored",
        stripeType: "payment_method.automatically_updated",
      });
    }
  });
});
