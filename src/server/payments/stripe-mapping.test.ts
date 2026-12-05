import Stripe from "stripe";
import { describe, expect, it } from "vitest";
import {
  checkoutInput,
  renewalCheckoutInput,
  stripeFixture,
  withValues,
} from "../../../tests/helpers/stripe-offline";
import {
  buildCheckoutSessionParams,
  buildRefundParams,
  buildRenewalChargeParams,
  buildRenewalCheckoutParams,
  buildReversalParams,
  classifyCardError,
  classifyMoneyError,
  classifyRenewalChargeError,
  classifyStripeError,
  newestGivenBack,
  toPaymentMethodUpdatedEvent,
  toRefundResult,
} from "./stripe-mapping";

// The pure maps the Stripe driver sends and reads (P25, P25b, P25c, P25d; 02 §5.8; 07 D25, D74, D86, D94, D95, D120, D125).

const APP = "https://cliplease.test";
const ID = "6f4c8d7e-1a2b-4c3d-8e9f-0a1b2c3d4e5f";

/** None of `keys` appears anywhere in the params Stripe would get. */
function expectNoKeys(params: object, keys: readonly string[]) {
  const sent = JSON.stringify(params);
  for (const key of keys) expect(sent).not.toContain(`"${key}"`);
}

const input = (over: Parameters<typeof checkoutInput>[1] = {}) =>
  checkoutInput(ID, over);

describe("buildCheckoutSessionParams (02 §5.8; 07 D74, D94, D95)", () => {
  it("is a held platform charge in the request's currency, grouped for the transfer, with no destination or fee", () => {
    const params = buildCheckoutSessionParams(input(), APP);
    expect(params).toMatchObject({
      mode: "payment",
      allowed_payment_method_types: ["card"],
      payment_intent_data: {
        capture_method: "manual",
        transfer_group: `license-request:${ID}`,
        description: `ClipLease license request ${ID}`,
        metadata: { license_request_id: ID, app_url: APP },
      },
      metadata: { license_request_id: ID, app_url: APP },
      client_reference_id: ID,
      customer_email: "buyer@example.com",
      expires_at: Date.parse("2026-12-03T20:00:00Z") / 1000,
      branding_settings: {
        display_name: "ClipLease",
        background_color: "#FFFFFF",
        button_color: "#111111",
        border_style: "pill",
        font_family: "default",
      },
    });
    expectNoKeys(params, [
      "payment_method_types",
      "transfer_data",
      "application_fee_amount",
      "on_behalf_of",
      "adaptive_pricing",
    ]);
  });

  it.each(["cad", "usd"] as const)(
    "prices both lines in %s, the license then the service fee, summing to the total",
    (currency) => {
      const { line_items: lines } = buildCheckoutSessionParams(
        input({ currency }),
        APP,
      );
      expect(lines).toEqual([
        {
          quantity: 1,
          price_data: {
            currency,
            unit_amount: 157_500,
            product_data: {
              name: "First snow · Paid social ads · 1 year · Worldwide",
            },
          },
        },
        {
          quantity: 1,
          price_data: {
            currency,
            unit_amount: 15_750,
            product_data: { name: "ClipLease service fee" },
          },
        },
      ]);
    },
  );

  it("charges the CA$2.00 floor as the fee line when 10 % is less (07 D79)", () => {
    const { line_items: lines } = buildCheckoutSessionParams(
      input({ licensePriceCents: 1_500, platformFeeCents: 200 }),
      APP,
    );
    expect(lines?.map((l) => l.price_data?.unit_amount)).toEqual([1_500, 200]);
  });

  it("returns to the buyer's status page with Stripe's placeholder as written, or the canceled flag", () => {
    const params = buildCheckoutSessionParams(input(), APP);
    expect(params.success_url).toBe(
      `${APP}/r/${ID}?t=tok_AbC-123_xyz&session_id={CHECKOUT_SESSION_ID}`,
    );
    expect(params.cancel_url).toBe(
      `${APP}/r/${ID}?t=tok_AbC-123_xyz&checkout=canceled`,
    );
  });
});

describe("buildCheckoutSessionParams with the auto-renewal opt-in (02 §5.8; 07 D114, D125)", () => {
  const CONSENT =
    "Auto-renewal is on: CA$5,197.50 every year from 20 Nov 2027. Turn it off any time at cliplease.test/licenses.";
  const optedIn = (over: Parameters<typeof checkoutInput>[1] = {}) =>
    buildCheckoutSessionParams(
      input({
        licenseLabel:
          "Exclusive license · Paid social ads · 1 year · Worldwide",
        licensePriceCents: 472_500,
        platformFeeCents: 47_250,
        saveCardForRenewal: true,
        renewalConsentLine: CONSENT,
        ...over,
      }),
      APP,
    );

  it("adds exactly the five opt-in fields, keeps the email and the manual capture, and never sends a Customer", () => {
    const params = optedIn();
    expect(params).toMatchObject({
      customer_email: "buyer@example.com",
      customer_creation: "always",
      consent_collection: {
        payment_method_reuse_agreement: { position: "auto" },
      },
      custom_text: { submit: { message: CONSENT } },
      payment_intent_data: {
        capture_method: "manual",
        setup_future_usage: "off_session",
        transfer_group: `license-request:${ID}`,
      },
    });
    expect(params).not.toHaveProperty("customer");
    expect(params.payment_intent_data?.metadata).toEqual({
      license_request_id: ID,
      app_url: APP,
      auto_renew: "1",
    });
    expect(params.metadata).toEqual({ license_request_id: ID, app_url: APP });
    expectNoKeys(params, [
      "payment_method_types",
      "setup_credential_usage",
      "stored_credential_usage",
      "adaptive_pricing",
    ]);
  });

  it("prices the worked example's two CAD lines at CA$5,197.50", () => {
    const lines = optedIn().line_items ?? [];
    expect(
      lines.map((l) => [
        l.price_data?.product_data?.name,
        l.price_data?.unit_amount,
      ]),
    ).toEqual([
      ["Exclusive license · Paid social ads · 1 year · Worldwide", 472_500],
      ["ClipLease service fee", 47_250],
    ]);
    expect(
      lines.reduce((sum, l) => sum + (l.price_data?.unit_amount ?? 0), 0),
    ).toBe(519_750);
  });

  it("sends none of them without the opt-in", () => {
    expectNoKeys(buildCheckoutSessionParams(input(), APP), [
      "customer_creation",
      "setup_future_usage",
      "consent_collection",
      "custom_text",
      "auto_renew",
    ]);
  });

  it("throws when the opt-in and the consent line disagree, or the line is over Stripe's 1,200 characters", () => {
    expect(() => optedIn({ renewalConsentLine: null })).toThrow(
      "saveCardForRenewal needs a renewal consent line",
    );
    expect(() =>
      buildCheckoutSessionParams(input({ renewalConsentLine: CONSENT }), APP),
    ).toThrow("saveCardForRenewal needs a renewal consent line");
    expect(() => optedIn({ renewalConsentLine: "x".repeat(1_201) })).toThrow(
      "over 1200 characters",
    );
    expect(optedIn({ renewalConsentLine: "x".repeat(1_200) })).toMatchObject({
      custom_text: { submit: { message: "x".repeat(1_200) } },
    });
  });
});

describe("buildRenewalCheckoutParams (02 §5.8; 07 D120, D125; spike R7, R9)", () => {
  const NOW = new Date("2027-11-20T12:00:00Z");
  const MINUTE = 60_000;
  const ctx = { currency: "cad" as const, appUrl: APP };
  const RETURN = `${APP}/licenses/l1`;
  const recovery = (
    over: Partial<Parameters<typeof buildRenewalCheckoutParams>[0]> = {},
  ) =>
    buildRenewalCheckoutParams(
      renewalCheckoutInput(APP, {
        expiresAt: new Date(NOW.getTime() + 24 * 60 * MINUTE),
        ...over,
      }),
      ctx,
    );
  const metadata = { license_request_id: "r1", app_url: APP };

  it("charges the saved Customer now, in the plan's currency, saving the new card, with no destination or fee", () => {
    const params = recovery();
    expect(params).toEqual({
      mode: "payment",
      allowed_payment_method_types: ["card"],
      client_reference_id: "r1",
      customer: "cus_FIXTURE",
      adaptive_pricing: { enabled: false },
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: "cad",
            unit_amount: 472_500,
            product_data: { name: "Renewal · Exclusive license · First snow" },
          },
        },
        {
          quantity: 1,
          price_data: {
            currency: "cad",
            unit_amount: 47_250,
            product_data: { name: "ClipLease service fee" },
          },
        },
      ],
      payment_intent_data: {
        capture_method: "automatic",
        transfer_group: "license-request:r1",
        description: "ClipLease renewal r1",
        metadata: {
          ...metadata,
          renews_license_id: "l1",
          kind: "renewal_checkout",
        },
        setup_future_usage: "off_session",
      },
      metadata,
      expires_at: NOW.getTime() / 1000 + 24 * 60 * 60,
      success_url: `${RETURN}?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${RETURN}?checkout=canceled`,
      branding_settings: expect.objectContaining({ display_name: "ClipLease" }),
    });
    expectNoKeys(params, [
      "customer_email",
      "customer_creation",
      "payment_method_types",
      "transfer_data",
      "application_fee_amount",
      "on_behalf_of",
    ]);
    expect(params.success_url?.split("{CHECKOUT_SESSION_ID}")).toHaveLength(2);
  });

  it("saves nothing when auto-renewal is off", () => {
    const params = recovery({ saveCard: false });
    expect(params.customer).toBe("cus_FIXTURE");
    expectNoKeys(params, ["setup_future_usage", "customer_creation"]);
  });

  it("without a Customer, pre-fills the email and creates one only to save the card (R9: never both)", () => {
    const saving = recovery({ customerId: null });
    expect(saving).toMatchObject({
      customer_email: "buyer@example.com",
      customer_creation: "always",
      payment_intent_data: { setup_future_usage: "off_session" },
    });
    expectNoKeys(saving, ["customer"]);
    const once = recovery({ customerId: null, saveCard: false });
    expect(once.customer_email).toBe("buyer@example.com");
    expectNoKeys(once, ["customer", "customer_creation", "setup_future_usage"]);
  });

  it("closes the session at the domain's expiry, in whole seconds", () => {
    expect(
      recovery({ expiresAt: new Date(NOW.getTime() + 45 * MINUTE + 999) })
        .expires_at,
    ).toBe(NOW.getTime() / 1000 + 45 * 60);
  });
});

describe("toPaymentMethodUpdatedEvent (07 D125; owner answer Q-278; spike R11)", () => {
  const r11 = () => stripeFixture("evt-payment-method-automatically-updated");
  const toEvent = (fixture: Record<string, unknown>) =>
    toPaymentMethodUpdatedEvent(
      fixture as unknown as Stripe.PaymentMethodAutomaticallyUpdatedEvent,
    );

  it("reads the updated card, its Customer and the brand it had, with no app", () => {
    expect(toEvent(r11())).toEqual({
      id: "evt_constructed_r11",
      livemode: false,
      appUrl: null,
      type: "payment_method.automatically_updated",
      paymentMethodId: "pm_FIXTURE_new",
      customerId: "cus_FIXTURE",
      card: { brand: "mastercard", last4: "4444", expMonth: 12, expYear: 2031 },
      previousBrand: "visa",
    });
  });

  it("has no previous brand when only the expiry or number changed", () => {
    expect(
      toEvent(
        withValues(r11(), {
          "data.previous_attributes.card": { exp_year: 2029 },
        }),
      ),
    ).toMatchObject({ previousBrand: null, card: { brand: "mastercard" } });
  });

  it("ignores a payment method that isn't a card", () => {
    expect(toEvent(withValues(r11(), { "data.object.card": null }))).toEqual({
      id: "evt_constructed_r11",
      livemode: false,
      appUrl: null,
      type: "ignored",
      stripeType: "payment_method.automatically_updated",
    });
  });
});

describe("buildRenewalChargeParams (02 §5.8; 07 D120, D125)", () => {
  const charge = {
    requestId: "r1",
    renewsLicenseId: "l1",
    customerId: "cus_FIXTURE",
    paymentMethodId: "pm_FIXTURE",
    amountCents: 519_750,
  };

  it("is an off-session, confirmed, automatically captured card charge of the locked amount, grouped for the transfer", () => {
    expect(buildRenewalChargeParams(charge, "cad", APP)).toEqual({
      amount: 519_750,
      currency: "cad",
      customer: "cus_FIXTURE",
      payment_method: "pm_FIXTURE",
      off_session: true,
      confirm: true,
      capture_method: "automatic",
      allowed_payment_method_types: ["card"],
      transfer_group: "license-request:r1",
      description: "ClipLease renewal r1",
      metadata: {
        license_request_id: "r1",
        renews_license_id: "l1",
        kind: "auto_renewal",
        app_url: APP,
      },
      expand: ["latest_charge"],
    });
  });

  it("sends no destination, fee, on-behalf-of account, setup or card-on-file option", () => {
    expectNoKeys(buildRenewalChargeParams(charge, "cad", APP), [
      "transfer_data",
      "application_fee_amount",
      "on_behalf_of",
      "setup_future_usage",
      "payment_method_types",
      "statement_descriptor_suffix",
      "setup_credential_usage",
      "stored_credential_usage",
    ]);
  });
});

describe("classifyCardError (07 D120; research stripe-renewals §2.3, §2.4)", () => {
  const cardError = (fields: {
    code?: string;
    decline_code?: string;
    advice_code?: string;
  }) =>
    new Stripe.errors.StripeCardError({
      message: "offline",
      statusCode: 402,
      ...fields,
    });

  it("asks for authentication when the code or the decline code says so: never retried off-session", () => {
    for (const fields of [
      { code: "authentication_required" },
      { code: "card_declined", decline_code: "authentication_required" },
    ]) {
      expect(classifyCardError(cardError(fields)).kind).toBe(
        "needs_authentication",
      );
    }
  });

  it.each([
    [{ code: "expired_card" }],
    [{ code: "card_declined", decline_code: "lost_card" }],
    [{ code: "card_declined", decline_code: "stolen_card" }],
    [{ code: "card_declined", decline_code: "fraudulent" }],
    [{ code: "card_declined", decline_code: "revocation_of_authorization" }],
    [{ code: "card_declined", decline_code: "stop_payment_order" }],
    [
      {
        code: "card_declined",
        decline_code: "generic_decline",
        advice_code: "do_not_try_again",
      },
    ],
  ])("needs a new card for %o", (fields) => {
    expect(classifyCardError(cardError(fields)).kind).toBe("needs_new_card");
  });

  it.each([
    "insufficient_funds",
    "generic_decline",
    "do_not_honor",
    "try_again_later",
    "processing_error",
    "issuer_not_available",
    "a_code_nobody_listed",
  ])("tries %s again later", (declineCode) => {
    expect(
      classifyCardError(
        cardError({ code: "card_declined", decline_code: declineCode }),
      ).kind,
    ).toBe("retry_later");
  });

  it("carries Stripe's codes (the declined PaymentIntent's id: the driver's test, from Stripe's error body)", () => {
    expect(
      classifyCardError(
        cardError({
          code: "card_declined",
          decline_code: "insufficient_funds",
          advice_code: "try_again_later",
        }),
      ),
    ).toEqual({
      ok: false,
      kind: "retry_later",
      code: "card_declined",
      declineCode: "insufficient_funds",
      adviceCode: "try_again_later",
      paymentIntentId: null,
    });
    expect(classifyCardError(cardError({}))).toMatchObject({
      code: "card_declined",
      declineCode: null,
      adviceCode: null,
    });
  });
});

describe("classifyRenewalChargeError (07 D120; research §2.4)", () => {
  const raw = { message: "offline" };

  it("needs a new card after an invalid request: a detached card, and a deleted Customer coded customer_missing (Q-284)", () => {
    const missing = (param: string) =>
      classifyRenewalChargeError(
        new Stripe.errors.StripeInvalidRequestError({
          ...raw,
          statusCode: 400,
          code: "resource_missing",
          param,
        }),
      );
    const newCard = {
      ok: false,
      kind: "needs_new_card",
      declineCode: null,
      adviceCode: null,
      paymentIntentId: null,
    };
    expect(missing("payment_method")).toEqual({
      ...newCard,
      code: "resource_missing",
    });
    expect(missing("customer")).toEqual({
      ...newCard,
      code: "customer_missing",
    });
  });

  it("calls a lost connection, a 5xx, a rate limit or a non-Stripe error transient: the next claim reconciles", () => {
    for (const [error, code] of [
      [new Stripe.errors.StripeConnectionError(raw), "StripeConnectionError"],
      [
        new Stripe.errors.StripeAPIError({ ...raw, statusCode: 500 }),
        "StripeAPIError",
      ],
      [
        new Stripe.errors.StripeRateLimitError({
          ...raw,
          statusCode: 429,
          code: "rate_limit",
        }),
        "rate_limit",
      ],
      [new TypeError("boom"), "TypeError"],
    ] as const) {
      expect(classifyRenewalChargeError(error)).toEqual({
        ok: false,
        kind: "transient",
        code,
        declineCode: null,
        adviceCode: null,
        paymentIntentId: null,
      });
    }
  });
});

describe("classifyStripeError (07 D25)", () => {
  const raw = { message: "offline" };

  it("calls a lost connection, a rate limit and a 5xx transient: Stripe may have acted, so the caller reconciles", () => {
    for (const error of [
      new Stripe.errors.StripeConnectionError(raw),
      new Stripe.errors.StripeRateLimitError(raw),
      new Stripe.errors.StripeAPIError({ ...raw, statusCode: 503 }),
    ]) {
      expect(classifyStripeError(error)).toMatchObject({
        ok: false,
        kind: "transient",
      });
    }
  });

  it("calls a 409 and an answer the SDK couldn't parse transient: the first try may still act", () => {
    expect(
      classifyStripeError(
        new Stripe.errors.StripeAPIError({
          ...raw,
          statusCode: 409,
          code: "idempotency_key_in_use",
        }),
      ),
    ).toEqual({ ok: false, kind: "transient", code: "idempotency_key_in_use" });
    expect(
      classifyStripeError(
        new Stripe.errors.StripeInvalidRequestError({
          ...raw,
          statusCode: 409,
        }),
      ),
    ).toMatchObject({ ok: false, kind: "transient" });
    // stripe@23's "Invalid JSON received from the Stripe API": no status at all.
    expect(
      classifyStripeError(
        new Stripe.errors.StripeAPIError({
          message: "Invalid JSON received from the Stripe API",
        }),
      ),
    ).toMatchObject({ ok: false, kind: "transient" });
  });

  it("calls an invalid request or a card error permanent, with Stripe's code", () => {
    expect(
      classifyStripeError(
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
    expect(
      classifyStripeError(
        new Stripe.errors.StripeCardError({
          ...raw,
          statusCode: 402,
          code: "card_declined",
        }),
      ),
    ).toEqual({ ok: false, kind: "permanent", code: "card_declined" });
  });

  it("calls anything that isn't a Stripe error transient, by its name", () => {
    expect(classifyStripeError(new TypeError("boom"))).toEqual({
      ok: false,
      kind: "transient",
      code: "TypeError",
    });
  });
});

describe("the revoke's refund and take-back (07 D86; owner answer OQ-13)", () => {
  const metadata = {
    license_request_id: ID,
    cause: "admin_revoke",
    app_url: APP,
  };

  it("refunds the whole payment: the PaymentIntent and the revoke's metadata, nothing else", () => {
    const params = buildRefundParams(
      { requestId: ID, paymentIntentId: "pi_1" },
      APP,
    );
    expect(params).toEqual({ payment_intent: "pi_1", metadata });
    expect(Object.keys(params).sort()).toEqual(["metadata", "payment_intent"]);
    expect(Object.keys(params.metadata ?? {}).sort()).toEqual([
      "app_url",
      "cause",
      "license_request_id",
    ]);
  });

  it("takes the whole transfer back with the same metadata and no amount", () => {
    const params = buildReversalParams({ requestId: ID }, APP);
    expect(params).toEqual({ metadata });
    expect(Object.keys(params)).toEqual(["metadata"]);
  });
});

describe("toRefundResult and newestGivenBack (02 §5.8; spike S6)", () => {
  type Refund = Parameters<typeof toRefundResult>[0];
  const refundFixture = () =>
    stripeFixture("refund-succeeded") as unknown as Refund;
  const withStatus = (status: string, id = "re_FIXTURE"): Refund => ({
    ...refundFixture(),
    id,
    status,
  });

  it("is done when Stripe calls the refund succeeded or pending", () => {
    expect(toRefundResult(refundFixture())).toEqual({
      ok: true,
      refundId: "re_FIXTURE",
      status: "succeeded",
    });
    expect(toRefundResult(withStatus("pending"))).toEqual({
      ok: true,
      refundId: "re_FIXTURE",
      status: "pending",
    });
  });

  it.each(["failed", "canceled", "requires_action"])(
    "is Stripe's no when the refund is %s",
    (status) => {
      expect(toRefundResult(withStatus(status))).toEqual({
        ok: false,
        kind: "permanent",
        code: `refund_${status}`,
      });
    },
  );

  it("finds the newest refund that gives money back, skipping failed and canceled ones", () => {
    expect(
      newestGivenBack([
        withStatus("failed", "re_failed"),
        withStatus("pending", "re_pending"),
        withStatus("succeeded", "re_older"),
      ])?.id,
    ).toBe("re_pending");
    expect(newestGivenBack([withStatus("canceled")])).toBeUndefined();
    expect(newestGivenBack([])).toBeUndefined();
  });
});

describe("classifyMoneyError (07 D25, D86; research §4.3, §4.4)", () => {
  const raw = { message: "offline" };
  const invalid = (code?: string) =>
    new Stripe.errors.StripeInvalidRequestError({
      ...raw,
      statusCode: 400,
      code,
    });

  it("keeps P25's transient rules for both calls", () => {
    for (const op of ["refund", "reversal"] as const) {
      for (const error of [
        new Stripe.errors.StripeConnectionError(raw),
        new Stripe.errors.StripeRateLimitError(raw),
        new Stripe.errors.StripeAPIError({ ...raw, statusCode: 500 }),
      ]) {
        expect(classifyMoneyError(error, op).kind).toBe("transient");
      }
    }
  });

  it("reconciles a refund Stripe calls already made; a disputed charge and anything else are permanent", () => {
    expect(
      classifyMoneyError(invalid("charge_already_refunded"), "refund"),
    ).toEqual({
      kind: "reconcile",
      code: "charge_already_refunded",
    });
    expect(classifyMoneyError(invalid("charge_disputed"), "refund")).toEqual({
      kind: "permanent",
      code: "charge_disputed",
    });
    expect(
      classifyMoneyError(
        new Stripe.errors.StripeCardError({
          ...raw,
          statusCode: 402,
          code: "card_declined",
        }),
        "refund",
      ),
    ).toEqual({ kind: "permanent", code: "card_declined" });
  });

  it("reconciles a refused reversal only on a transfer Stripe reads as reversed (spike S6: no code says so)", () => {
    expect(
      classifyMoneyError(invalid(), "reversal", { transferReversed: true }),
    ).toEqual({ kind: "reconcile", code: "StripeInvalidRequestError" });
    expect(
      classifyMoneyError(invalid("balance_insufficient"), "reversal", {
        transferReversed: false,
      }),
    ).toEqual({ kind: "permanent", code: "balance_insufficient" });
    expect(
      classifyMoneyError(invalid("charge_already_refunded"), "reversal"),
    ).toEqual({ kind: "permanent", code: "charge_already_refunded" });
  });

  it("never reconciles a reversal error that isn't an invalid request", () => {
    expect(
      classifyMoneyError(
        new Stripe.errors.StripePermissionError({ ...raw, statusCode: 403 }),
        "reversal",
        { transferReversed: true },
      ),
    ).toEqual({ kind: "permanent", code: "StripePermissionError" });
  });
});
