import "server-only";
import Stripe from "stripe";
import { APP_NAME } from "@/lib/app-name";
import { isOneOf } from "@/lib/domain/values";
import { requestStatusPath } from "@/lib/urls";
import { errorName } from "../log";
import type {
  Authorization,
  CheckoutReading,
  CreateCheckoutInput,
  FoundTransfer,
  MoneyCallFailure,
  PaymentsEvent,
  PayoutsReading,
  PiStatus,
} from "./driver";
import { transferGroupFor } from "./keys";

// Pure maps between the app's payments types and Stripe's (02 §5.8; 07 D74, D76, D95). No call to Stripe here: the
// driver (stripe-driver.ts) makes the calls and these shape what goes in and what comes back.

/**
 * A Stripe call's failure as a money-call outcome (07 D25): a lost connection or timeout, a rate limit or a 5xx may have
 * acted or may pass on a retry (transient: the caller reconciles); any other Stripe error, a card error included, is
 * Stripe's answer (permanent, its code, else its type). Anything that isn't a Stripe error is transient by name.
 */
export function classifyStripeError(error: unknown): MoneyCallFailure {
  if (!(error instanceof Stripe.errors.StripeError)) {
    return { ok: false, kind: "transient", code: errorName(error) };
  }
  const transient =
    error instanceof Stripe.errors.StripeConnectionError ||
    error instanceof Stripe.errors.StripeRateLimitError ||
    (error.statusCode ?? 0) >= 500;
  return {
    ok: false,
    kind: transient ? "transient" : "permanent",
    code: error.code ?? error.type,
  };
}

/**
 * payouts_status from a v2 account (research stripe.md §4.4; gating is on stripe_transfers only). Spike S2: right after
 * hosted onboarding, while Stripe verifies, the capability is still `restricted` with nothing due: that window reads as
 * `pending` ("Stripe is checking your details"), so the status and needsInfo always agree.
 */
export function mapPayoutsStatus(
  account: Stripe.V2.Core.Account,
): PayoutsReading {
  const balance =
    account.configuration?.recipient?.capabilities?.stripe_balance;
  const transfers = balance?.stripe_transfers?.status;
  const deadline = account.requirements?.summary?.minimum_deadline?.status;
  const needsInfo = deadline === "currently_due" || deadline === "past_due";
  return {
    status:
      transfers === "restricted" && !needsInfo
        ? "pending"
        : (transfers ?? "not_started"),
    payoutsActive: balance?.payouts?.status === "active",
    needsInfo,
  };
}

/** Checkout's look (04 §9.32): ClipLease's name and its light canvas and action colors (Stripe takes hex only). */
const BRANDING: Stripe.Checkout.SessionCreateParams.BrandingSettings = {
  display_name: APP_NAME,
  background_color: "#FFFFFF", // design-ok: Stripe needs hex; equals light --canvas
  button_color: "#111111", // design-ok: Stripe needs hex; equals light --action
  border_style: "pill",
  font_family: "default",
};

/**
 * A license request's hosted Checkout Session (02 §5.8; 07 D74, D94, D95): a platform charge in the request's currency,
 * held for manual capture, grouped for the creator's transfer, with no destination, fee or on-behalf-of account. Manual
 * capture never gets Adaptive Pricing, so the buyer pays in the creator's currency. Both metadata blocks carry `app_url`
 * so another environment on the same test account ignores the events (07 D51).
 */
export function buildCheckoutSessionParams(
  input: CreateCheckoutInput,
  appUrl: string,
): Stripe.Checkout.SessionCreateParams {
  const metadata = { license_request_id: input.requestId, app_url: appUrl };
  const line = (name: string, cents: number) => ({
    quantity: 1,
    price_data: {
      currency: input.currency,
      unit_amount: cents,
      product_data: { name },
    },
  });
  const status = (extra: Record<string, string>) =>
    `${appUrl}${requestStatusPath(input.requestId, input.buyerToken, extra)}`;
  return {
    mode: "payment",
    allowed_payment_method_types: ["card"],
    line_items: [
      line(input.licenseLabel, input.licensePriceCents),
      line(`${APP_NAME} service fee`, input.platformFeeCents),
    ],
    payment_intent_data: {
      capture_method: "manual",
      transfer_group: transferGroupFor(input.requestId),
      description: `${APP_NAME} license request ${input.requestId}`,
      metadata,
    },
    metadata,
    client_reference_id: input.requestId,
    customer_email: input.buyerEmail,
    expires_at: Math.floor(input.checkoutExpiresAt.getTime() / 1000),
    success_url: status({ session_id: "{CHECKOUT_SESSION_ID}" }),
    cancel_url: status({ checkout: "canceled" }),
    branding_settings: BRANDING,
  };
}

/** What retrieveCheckout returns (02 §5.8): the session's ids, amount and state; its URL and expiry only while open. */
export function toCheckoutReading(
  session: Stripe.Checkout.Session,
): CheckoutReading {
  const open = session.status === "open";
  return {
    sessionId: session.id,
    requestId: session.client_reference_id,
    paymentIntentId: idOf(session.payment_intent),
    amountTotalCents: session.amount_total,
    currency: session.currency,
    status:
      oneOf(session.status, ["open", "complete", "expired"] as const) ??
      unexpected("session status", String(session.status)),
    url: open ? session.url : null,
    expiresAt: open ? new Date(session.expires_at * 1000) : null,
  };
}

const RISK_LEVELS = ["normal", "elevated", "highest", "not_assessed"] as const;

/** Radar's risk level on the charge (P19c's check), `unknown` for a level we don't know, null when Radar gave none. */
function riskLevelOf(charge: Stripe.Charge | null): Authorization["riskLevel"] {
  const level = charge?.outcome?.risk_level;
  if (!level) return null;
  return oneOf(level, RISK_LEVELS) ?? "unknown";
}

/**
 * A PaymentIntent retrieved with `latest_charge` expanded, as 02's Authorization (07 D76): the hold's facts the asserts
 * read (07 D32, D74). `captureBefore` is spike S3's path (`latest_charge.payment_method_details.card.capture_before`);
 * its absence is computeExpiresAt's to handle. The saved card is filled only when the PaymentIntent saves one (P25c).
 */
export function toAuthorization(pi: Stripe.PaymentIntent): Authorization {
  const charge = typeof pi.latest_charge === "object" ? pi.latest_charge : null;
  const card = charge?.payment_method_details?.card;
  const requestId = pi.metadata.license_request_id ?? null;
  return {
    paymentIntentId: pi.id,
    status: oneOf(pi.status, PI_STATUSES) ?? unexpected("status", pi.status),
    amountCents: pi.amount,
    currency: pi.currency,
    applicationFeeCents: pi.application_fee_amount ?? null,
    destination: idOf(pi.transfer_data?.destination),
    transferGroup: pi.transfer_group ?? null,
    onBehalfOf: idOf(pi.on_behalf_of),
    chargeId: idOf(pi.latest_charge),
    riskLevel: riskLevelOf(charge),
    amountRefundedCents: charge?.amount_refunded ?? 0,
    refundId: charge?.refunds?.data[0]?.id ?? null,
    captureMethod:
      oneOf(pi.capture_method, [
        "manual",
        "automatic",
        "automatic_async",
      ] as const) ?? unexpected("capture_method", pi.capture_method),
    metadataRequestId: requestId,
    authorizedAt: charge ? new Date(charge.created * 1000) : null,
    captureBefore: card?.capture_before
      ? new Date(card.capture_before * 1000)
      : null,
    requestId,
    customerId: idOf(pi.customer),
    paymentMethodId: idOf(pi.payment_method),
    setupFutureUsage:
      oneOf(pi.setup_future_usage, ["off_session", "on_session"] as const) ??
      null,
    card:
      pi.setup_future_usage && card?.brand && card.last4
        ? {
            brand: card.brand,
            last4: card.last4,
            expMonth: card.exp_month,
            expYear: card.exp_year,
          }
        : null,
  };
}

/** One of a request's transfers (02 §5.8; owner answer Q-206: its newest reversal finishes a reconcile). */
export function toFoundTransfer(transfer: Stripe.Transfer): FoundTransfer {
  return {
    transferId: transfer.id,
    amountCents: transfer.amount,
    amountReversedCents: transfer.amount_reversed,
    reversalId: transfer.reversals.data[0]?.id ?? null,
    destinationAccountId: idOf(transfer.destination) ?? "",
  };
}

/**
 * A verified Stripe event as the app's PaymentsEvent (02 §8.1; 07 D96): the six request events by type, their
 * `app_url` and request id from metadata (a session's client_reference_id too); anything else is `ignored`. Transfers
 * are pulled, never pushed (ADR-20); the card-update event joins with P25c (07 D108).
 */
export function toPaymentsEvent(event: Stripe.Event): PaymentsEvent {
  const base = { id: event.id, livemode: event.livemode };
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.expired": {
      const session = event.data.object;
      const shared = {
        ...base,
        appUrl: session.metadata?.app_url ?? null,
        sessionId: session.id,
        requestId:
          session.metadata?.license_request_id ??
          session.client_reference_id ??
          null,
      };
      return event.type === "checkout.session.completed"
        ? {
            ...shared,
            type: event.type,
            paymentIntentId: idOf(session.payment_intent),
          }
        : { ...shared, type: event.type };
    }
    case "payment_intent.amount_capturable_updated":
    case "payment_intent.succeeded":
    case "payment_intent.canceled":
    case "payment_intent.payment_failed": {
      const pi = event.data.object;
      return {
        ...base,
        type: event.type,
        appUrl: pi.metadata.app_url ?? null,
        paymentIntentId: pi.id,
        requestId: pi.metadata.license_request_id ?? null,
      };
    }
    default:
      return { ...base, appUrl: null, type: "ignored", stripeType: event.type };
  }
}

/** The id of an expandable field: the string itself, or the expanded object's id. */
function idOf(
  value: string | { id: string } | null | undefined,
): string | null {
  if (value === null || value === undefined) return null;
  return typeof value === "string" ? value : value.id;
}

/** `value` if it is one of `allowed` (Stripe's enums also admit any string), else undefined. */
function oneOf<const T extends readonly string[]>(
  value: string | null | undefined,
  allowed: T,
): T[number] | undefined {
  return value != null && isOneOf(allowed, value) ? value : undefined;
}

/** A value outside the enum this code was written for: never guessed (02 §5.8). */
function unexpected(field: string, value: string): never {
  throw new Error(`stripe mapping: unexpected ${field} "${value}"`);
}

const PI_STATUSES = [
  "requires_payment_method",
  "requires_confirmation",
  "requires_action",
  "processing",
  "requires_capture",
  "succeeded",
  "canceled",
] as const satisfies readonly PiStatus[];
