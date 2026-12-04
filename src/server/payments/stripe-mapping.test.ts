import Stripe from "stripe";
import { describe, expect, it } from "vitest";
import {
  checkoutInput,
  stripeFixture,
} from "../../../tests/helpers/stripe-offline";
import {
  buildCheckoutSessionParams,
  buildRefundParams,
  buildReversalParams,
  classifyMoneyError,
  classifyStripeError,
  newestGivenBack,
  toRefundResult,
} from "./stripe-mapping";

// The pure maps the Stripe driver sends and reads (P25, P25b; 02 §5.8; 07 D25, D74, D86, D94, D95).

const APP = "https://cliplease.test";
const ID = "6f4c8d7e-1a2b-4c3d-8e9f-0a1b2c3d4e5f";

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
    const sent = JSON.stringify(params);
    for (const never of [
      "payment_method_types",
      "transfer_data",
      "application_fee_amount",
      "on_behalf_of",
      "adaptive_pricing",
    ]) {
      expect(sent).not.toContain(`"${never}"`);
    }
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
