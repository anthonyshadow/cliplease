import Stripe from "stripe";
import { describe, expect, it } from "vitest";
import { checkoutInput } from "../../../tests/helpers/stripe-offline";
import {
  buildCheckoutSessionParams,
  classifyStripeError,
} from "./stripe-mapping";

// The pure maps the Stripe driver sends and reads (P25; 02 §5.8; 07 D25, D74, D94, D95).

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
