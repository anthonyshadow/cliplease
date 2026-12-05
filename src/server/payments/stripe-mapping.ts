import "server-only";
import Stripe from "stripe";
import { APP_NAME } from "@/lib/app-name";
import { type Currency, isOneOf } from "@/lib/domain/values";
import type { RenewalDeclineCodes } from "@/lib/renewals/decline-codes";
import { requestStatusPath } from "@/lib/urls";
import { errorName } from "../log";
import {
  type Authorization,
  type ChargeRenewalInput,
  type CheckoutReading,
  type CreateCheckoutInput,
  type CreateRenewalCheckoutInput,
  CUSTOMER_MISSING_CODE,
  chargeFailure,
  declinedCharge,
  type FoundTransfer,
  type MoneyCallFailure,
  type PaymentsEvent,
  type PayoutsReading,
  type PiStatus,
  type RefundResult,
  type RenewalChargeFailure,
  type RenewalChargeResult,
  type RenewalPayment,
} from "./driver";
import { transferGroupFor } from "./keys";

// Pure maps between the app's payments types and Stripe's (02 §5.8; 07 D74, D76, D95). No call to Stripe here: the
// driver (stripe-driver.ts) makes the calls and these shape what goes in and what comes back.

/**
 * A Stripe call's failure as a money-call outcome (07 D25): a lost connection or timeout, a rate limit, a 409 (the same
 * key still in flight), Stripe's own api_error or an answer the SDK couldn't parse (no status), or a 5xx may have acted or
 * may pass on a retry (transient: the caller reconciles); any other Stripe error, a card error included, is Stripe's
 * answer (permanent, its code, else its type). Anything that isn't a Stripe error is transient by name.
 */
export function classifyStripeError(error: unknown): MoneyCallFailure {
  if (!(error instanceof Stripe.errors.StripeError)) {
    return { ok: false, kind: "transient", code: errorName(error) };
  }
  const transient =
    error instanceof Stripe.errors.StripeConnectionError ||
    error instanceof Stripe.errors.StripeRateLimitError ||
    error instanceof Stripe.errors.StripeAPIError ||
    error.statusCode === 409 ||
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

/** One Checkout line item of `cents` in `currency` (04 §9.32: the license, then the service fee). */
const lineItem = (currency: Currency, name: string, cents: number) => ({
  quantity: 1,
  price_data: { currency, unit_amount: cents, product_data: { name } },
});

/** Stripe's limit on a Checkout `custom_text` message. */
const CUSTOM_TEXT_MAX_CHARS = 1_200;

/**
 * A license request's hosted Checkout Session (02 §5.8; 07 D74, D94, D95): a platform charge in the request's currency,
 * held for manual capture, grouped for the creator's transfer, with no destination, fee or on-behalf-of account. Manual
 * capture never gets Adaptive Pricing, so the buyer pays in the creator's currency. Both metadata blocks carry `app_url`
 * so another environment on the same test account ignores the events (07 D51). The auto-renewal opt-in (07 D114, D125)
 * also creates the chain's Customer from the email (never `customer`), saves the card for off-session use, shows
 * Stripe's reuse notice and our consent line above Pay, and marks the PaymentIntent `auto_renew`.
 */
export function buildCheckoutSessionParams(
  input: CreateCheckoutInput,
  appUrl: string,
): Stripe.Checkout.SessionCreateParams {
  const consentLine = input.renewalConsentLine;
  const optIn = consentLine !== null;
  if (input.saveCardForRenewal !== optIn) {
    throw new Error(
      "stripe checkout: saveCardForRenewal needs a renewal consent line, and only then",
    );
  }
  if (optIn && consentLine.length > CUSTOM_TEXT_MAX_CHARS) {
    throw new Error(
      `stripe checkout: the consent line is over ${CUSTOM_TEXT_MAX_CHARS} characters`,
    );
  }
  const metadata = { license_request_id: input.requestId, app_url: appUrl };
  const status = (extra: Record<string, string>) =>
    `${appUrl}${requestStatusPath(input.requestId, input.buyerToken, extra)}`;
  return {
    mode: "payment",
    allowed_payment_method_types: ["card"],
    line_items: [
      lineItem(input.currency, input.licenseLabel, input.licensePriceCents),
      lineItem(
        input.currency,
        `${APP_NAME} service fee`,
        input.platformFeeCents,
      ),
    ],
    payment_intent_data: {
      capture_method: "manual",
      transfer_group: transferGroupFor(input.requestId),
      description: `${APP_NAME} license request ${input.requestId}`,
      metadata: optIn ? { ...metadata, auto_renew: "1" } : metadata,
      ...(optIn && { setup_future_usage: "off_session" }),
    },
    metadata,
    client_reference_id: input.requestId,
    customer_email: input.buyerEmail,
    ...(optIn && {
      customer_creation: "always",
      consent_collection: {
        payment_method_reuse_agreement: { position: "auto" },
      },
      custom_text: { submit: { message: consentLine } },
    }),
    expires_at: Math.floor(input.checkoutExpiresAt.getTime() / 1000),
    success_url: status({ session_id: "{CHECKOUT_SESSION_ID}" }),
    cancel_url: status({ checkout: "canceled" }),
    branding_settings: BRANDING,
  };
}

/**
 * A renewal row's buyer-present Checkout Session (02 §5.8; 07 D120, D125, D136; research stripe-renewals §2.3): charged
 * now (automatic capture; the `automatic_async` default can leave `balance_transaction` null, and the creator's
 * transfer needs it) on the chain's Customer, never with `customer_email` (spike R9 refuses both); without one, the email,
 * and a new Customer only when the card is saved. The card is saved again while auto-renewal is on. Adaptive Pricing off
 * (spike R7: CA$ only), the 04 §9.32 look and line items, a platform charge grouped for the renewal's transfer with no
 * destination, fee or on-behalf-of account, and `app_url` on both metadata blocks (07 D51). The success URL keeps its
 * literal `{CHECKOUT_SESSION_ID}`. `expiresAt` is the domain's (renewalCheckoutExpiresAt); Stripe refuses one outside its
 * 30 min – 24 h window.
 */
export function buildRenewalCheckoutParams(
  i: Omit<CreateRenewalCheckoutInput, "idempotencyKey">,
  ctx: { currency: Currency; appUrl: string },
): Stripe.Checkout.SessionCreateParams {
  const metadata = { license_request_id: i.requestId, app_url: ctx.appUrl };
  return {
    mode: "payment",
    allowed_payment_method_types: ["card"],
    client_reference_id: i.requestId,
    ...(i.customerId
      ? { customer: i.customerId }
      : {
          customer_email: i.buyerEmail,
          ...(i.saveCard && { customer_creation: "always" as const }),
        }),
    adaptive_pricing: { enabled: false },
    line_items: [
      lineItem(ctx.currency, i.licenseLabel, i.licensePriceCents),
      lineItem(ctx.currency, `${APP_NAME} service fee`, i.platformFeeCents),
    ],
    payment_intent_data: {
      capture_method: "automatic",
      transfer_group: transferGroupFor(i.requestId),
      description: `${APP_NAME} renewal ${i.requestId}`,
      metadata: {
        ...metadata,
        renews_license_id: i.renewsLicenseId,
        kind: "renewal_checkout",
      },
      ...(i.saveCard && { setup_future_usage: "off_session" as const }),
    },
    metadata,
    expires_at: Math.floor(i.expiresAt.getTime() / 1000),
    success_url: i.successUrl,
    cancel_url: i.cancelUrl,
    branding_settings: BRANDING,
  };
}

/** A session that can take no more payment (spike R8): `expired` or `complete`; undefined while it is open. */
export const sessionEnded = (status: string | null) =>
  oneOf(status, ["expired", "complete"] as const);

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

/** The PaymentIntent's status, or a throw for one 02 §5.8 doesn't know. */
const piStatusOf = (pi: Stripe.PaymentIntent): PiStatus =>
  oneOf(pi.status, PI_STATUSES) ?? unexpected("status", pi.status);

/**
 * A PaymentIntent retrieved with `latest_charge` and `payment_method` expanded, as 02's Authorization (07 D76): the
 * hold's facts the asserts read (07 D32, D74). `captureBefore` is spike S3's path
 * (`latest_charge.payment_method_details.card.capture_before`); its absence is computeExpiresAt's to handle. A card counts
 * as saved only when it is attached to the chain's Customer (07 D115, D125; owner answer Q-273): without one, the payment
 * method and card are null. `setupFutureUsage` is always Stripe's, so P22c's assert still catches a drifted session.
 */
export function toAuthorization(pi: Stripe.PaymentIntent): Authorization {
  const charge = typeof pi.latest_charge === "object" ? pi.latest_charge : null;
  const chargeCard = charge?.payment_method_details?.card;
  const requestId = pi.metadata.license_request_id ?? null;
  const customerId = idOf(pi.customer);
  const method =
    typeof pi.payment_method === "object" ? pi.payment_method : null;
  const savedCard = customerId && method?.type === "card" ? method.card : null;
  return {
    paymentIntentId: pi.id,
    status: piStatusOf(pi),
    amountCents: pi.amount,
    currency: pi.currency,
    applicationFeeCents: pi.application_fee_amount ?? null,
    destination: idOf(pi.transfer_data?.destination),
    transferGroup: pi.transfer_group ?? null,
    onBehalfOf: idOf(pi.on_behalf_of),
    chargeId: idOf(pi.latest_charge),
    riskLevel: riskLevelOf(charge),
    amountRefundedCents: charge?.amount_refunded ?? 0,
    refundId: newestGivenBack(charge?.refunds?.data ?? [])?.id ?? null,
    captureMethod:
      oneOf(pi.capture_method, [
        "manual",
        "automatic",
        "automatic_async",
      ] as const) ?? unexpected("capture_method", pi.capture_method),
    metadataRequestId: requestId,
    authorizedAt: charge ? new Date(charge.created * 1000) : null,
    captureBefore: chargeCard?.capture_before
      ? new Date(chargeCard.capture_before * 1000)
      : null,
    requestId,
    customerId,
    paymentMethodId: customerId ? idOf(pi.payment_method) : null,
    setupFutureUsage:
      oneOf(pi.setup_future_usage, ["off_session", "on_session"] as const) ??
      null,
    card: savedCard
      ? {
          brand: savedCard.brand,
          last4: savedCard.last4,
          expMonth: savedCard.exp_month,
          expYear: savedCard.exp_year,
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
 * A renewal's off-session PaymentIntent (02 §5.8; 07 D120, D125; research stripe-renewals §2.3): the row's locked amount
 * on the chain's Customer and saved card, confirmed now with automatic capture (the `automatic_async` default can leave
 * `balance_transaction` null, and the creator's transfer needs it), cards only, grouped for the renewal's transfer. A
 * platform charge: no destination, fee or on-behalf-of account, and no setup or card-on-file options.
 */
export function buildRenewalChargeParams(
  i: Omit<ChargeRenewalInput, "idempotencyKey">,
  currency: Currency,
  appUrl: string,
): Stripe.PaymentIntentCreateParams {
  return {
    amount: i.amountCents,
    currency,
    customer: i.customerId,
    payment_method: i.paymentMethodId,
    off_session: true,
    confirm: true,
    capture_method: "automatic",
    allowed_payment_method_types: ["card"],
    transfer_group: transferGroupFor(i.requestId),
    description: `${APP_NAME} renewal ${i.requestId}`,
    metadata: {
      license_request_id: i.requestId,
      renews_license_id: i.renewsLicenseId,
      kind: "auto_renewal",
      app_url: appUrl,
    },
    expand: ["latest_charge"],
  };
}

/** A decline's codes on a card error or a PaymentIntent's last_payment_error: stripe@23 sets a missing one to "", none. */
const declineCodesOf = (e: {
  code?: string;
  decline_code?: string;
  advice_code?: string;
}): RenewalDeclineCodes => ({
  code: e.code || null,
  declineCode: e.decline_code || null,
  adviceCode: e.advice_code || null,
});

/** A declined off-session charge in 07 D120's classes (P22e's classifyRenewalDecline), with Stripe's codes and its PI. */
export function classifyCardError(
  error: Stripe.errors.StripeCardError,
): RenewalChargeFailure {
  const codes = declineCodesOf(error);
  return declinedCharge(
    { ...codes, code: codes.code ?? "card_declined" },
    error.payment_intent?.id ?? null,
  );
}

/** Stripe's answer for a Customer it no longer has (deleted, or test data wiped): resource_missing on `customer`. */
export const isMissingCustomer = (error: unknown): boolean =>
  error instanceof Stripe.errors.StripeInvalidRequestError &&
  error.code === "resource_missing" &&
  error.param === "customer";

/**
 * A renewal charge that threw (07 D120; research §2.4): a card error by its class; an invalid request (a card detached in
 * the Dashboard; a deleted Customer, CUSTOMER_MISSING_CODE) needs a new card; anything else (connection, 5xx, rate
 * limit) is transient, coded as classifyStripeError codes it: Stripe may have acted, so the next claim reconciles first.
 */
export function classifyRenewalChargeError(
  error: unknown,
): RenewalChargeFailure {
  if (error instanceof Stripe.errors.StripeCardError) {
    return classifyCardError(error);
  }
  if (error instanceof Stripe.errors.StripeInvalidRequestError) {
    return chargeFailure(
      "needs_new_card",
      isMissingCustomer(error)
        ? CUSTOMER_MISSING_CODE
        : (error.code ?? "invalid_request"),
      error.payment_intent?.id ?? null,
    );
  }
  return chargeFailure("transient", classifyStripeError(error).code);
}

/**
 * The renewal PaymentIntent Stripe answered without an error: `succeeded` is paid; any other status (`processing`) is a
 * payment in flight, transient with its id (owner answer Q-272: never a second PaymentIntent beside it).
 */
export function toRenewalChargeResult(
  pi: Stripe.PaymentIntent,
): RenewalChargeResult {
  const chargeId = idOf(pi.latest_charge);
  if (pi.status === "succeeded" && chargeId) {
    return { ok: true, paymentIntentId: pi.id, chargeId };
  }
  return chargeFailure("transient", `status_${pi.status}`, pi.id);
}

/** One of a Customer's PaymentIntents as the renewal reconcile reads it (02 §5.8), with its last try's decline. */
export function toRenewalPayment(pi: Stripe.PaymentIntent): RenewalPayment {
  const error = pi.last_payment_error;
  return {
    paymentIntentId: pi.id,
    status: piStatusOf(pi),
    amountCents: pi.amount,
    currency: pi.currency,
    chargeId: idOf(pi.latest_charge),
    failure: error ? declineCodesOf(error) : null,
  };
}

/** What a revoke's refund and reversal carry (07 D86, D51): the request, why, and the app that sent it. */
function revokeMetadata(requestId: string, appUrl: string) {
  return {
    license_request_id: requestId,
    cause: "admin_revoke",
    app_url: appUrl,
  };
}

/**
 * A revoke's full refund (07 D86; owner answer OQ-13): the PaymentIntent and no amount, so the license and the service
 * fee; no reason, and none of the destination-charge options (reversing the transfer, refunding the application fee:
 * research §4.1), which separate charges and transfers don't have.
 */
export function buildRefundParams(
  i: { requestId: string; paymentIntentId: string },
  appUrl: string,
): Stripe.RefundCreateParams {
  return {
    payment_intent: i.paymentIntentId,
    metadata: revokeMetadata(i.requestId, appUrl),
  };
}

/** A revoke's full take-back of the creator's transfer (07 D86): no amount, and no application-fee refund. */
export function buildReversalParams(
  i: { requestId: string },
  appUrl: string,
): Stripe.TransferCreateReversalParams {
  return { metadata: revokeMetadata(i.requestId, appUrl) };
}

/** A refund that gives money back: Stripe calls it succeeded, or pending (it will be). */
type GivenBack = Stripe.Refund & { status: "succeeded" | "pending" };

const givesBack = (refund: Stripe.Refund): refund is GivenBack =>
  refund.status === "succeeded" || refund.status === "pending";

/** The newest refund of `refunds` (Stripe lists newest first) that gives money back, or undefined. */
export function newestGivenBack(
  refunds: readonly Stripe.Refund[],
): GivenBack | undefined {
  return refunds.find(givesBack);
}

/** The refund call's answer (02 §5.8): succeeded or pending is done; failed, canceled or anything else is Stripe's no. */
export function toRefundResult(refund: Stripe.Refund): RefundResult {
  return givesBack(refund)
    ? { ok: true, refundId: refund.id, status: refund.status }
    : { ok: false, kind: "permanent", code: `refund_${refund.status}` };
}

/** A refund or reversal call's error sorted: a failure the domain sees, or money given back already to read. */
type MoneyErrorKind =
  | Omit<MoneyCallFailure, "ok">
  | { kind: "reconcile"; code: string };

/**
 * How a refund or a reversal call that threw is answered (07 D25, D86; research §4.3, §4.4): P25's transient rules
 * first (Stripe may have acted: the domain reconciles under a new key); then money already given back is `reconcile`
 * (the driver finishes with Stripe's own object): a refund refused as `charge_already_refunded`, or a reversal refused
 * as an invalid request on a transfer Stripe reads as `reversed` (spike S6: a second full reversal has no code); any
 * other refusal, `charge_disputed` included, is permanent with its code.
 */
export function classifyMoneyError(
  error: unknown,
  op: "refund" | "reversal",
  { transferReversed = false }: { transferReversed?: boolean } = {},
): MoneyErrorKind {
  const { kind, code } = classifyStripeError(error);
  if (kind === "transient") return { kind, code };
  const alreadyDone =
    op === "refund"
      ? code === "charge_already_refunded"
      : error instanceof Stripe.errors.StripeInvalidRequestError &&
        transferReversed;
  return { kind: alreadyDone ? "reconcile" : "permanent", code };
}

/**
 * A verified Stripe event as the app's PaymentsEvent (02 §8.1; 07 D96): the six request events by type, their
 * `app_url` and request id from metadata (a session's client_reference_id too), and the card-update event (07 D108,
 * D125); anything else is `ignored`. Transfers are pulled, never pushed (ADR-20).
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
    case "payment_method.automatically_updated":
      return toPaymentMethodUpdatedEvent(event);
    default:
      return { ...base, appUrl: null, type: "ignored", stripeType: event.type };
  }
}

/**
 * The network updated a saved card (02 §8.1; 07 D120, D125): its id, Customer and new card, and the brand Stripe lists as
 * the previous one (null when the brand didn't change). A saved card carries no metadata, so `appUrl` is null: the route
 * exempts this event from its `app_url` check and matches it by the plan's card (owner answer Q-278). No card → ignored.
 */
export function toPaymentMethodUpdatedEvent(
  event: Stripe.PaymentMethodAutomaticallyUpdatedEvent,
): PaymentsEvent {
  const base = { id: event.id, livemode: event.livemode, appUrl: null };
  const method = event.data.object;
  const { card } = method;
  if (!card) return { ...base, type: "ignored", stripeType: event.type };
  return {
    ...base,
    type: event.type,
    paymentMethodId: method.id,
    customerId: idOf(method.customer),
    card: {
      brand: card.brand,
      last4: card.last4,
      expMonth: card.exp_month,
      expYear: card.exp_year,
    },
    previousBrand: event.data.previous_attributes?.card?.brand ?? null,
  };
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
