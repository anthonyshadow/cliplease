import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { POST } from "../../src/app/api/stripe/webhook/[currency]/route";
import { db } from "../../src/db/client";
import { stripeEvent } from "../../src/db/schema";
import type { LicenseRequest } from "../../src/db/schema/types";
import { DAY_MS } from "../../src/lib/time";
import { env } from "../../src/server/env";
import { STRIPE_API_VERSION } from "../../src/server/payments/stripe-driver";
import { type Json, piId, type StripeAccount, seconds } from "./stripe-account";
import { signWebhook, stripeFixture, withValues } from "./stripe-offline";

// Stripe events for the webhook route's [int] suites (P25, P25c, P25d): a signed event body, its delivery to
// POST /api/stripe/webhook/[currency], the completed session the account model reads back, and spike R11's card update.

/** A Stripe event's body: `object` as its data.object, test mode unless said. */
export function eventBody(
  type: string,
  object: Json,
  livemode = false,
): string {
  return JSON.stringify({
    id: `evt_int_${randomUUID()}`,
    object: "event",
    api_version: STRIPE_API_VERSION,
    created: seconds(Date.now()),
    livemode,
    type,
    data: { object },
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
  });
}

/** Event `body`'s id. */
export const eventIdOf = (body: string): string =>
  (JSON.parse(body) as { id: string }).id;

/** The stripe_event row the route stored for event `body`, if any. */
export async function storedEvent(body: string) {
  const [row] = await db
    .select()
    .from(stripeEvent)
    .where(eq(stripeEvent.id, eventIdOf(body)));
  return row;
}

/** POSTs `body` to the route for `currency` with `signature` (none when null): the response and whether the body was read. */
export async function deliver(
  body: string,
  {
    currency = "cad",
    signature,
  }: { currency?: string; signature?: string | null } = {},
) {
  const headers = new Headers({ "content-type": "application/json" });
  const header = signature === undefined ? await signWebhook(body) : signature;
  if (header) headers.set("stripe-signature", header);
  const request = new Request(`${env.APP_URL}/api/stripe/webhook/${currency}`, {
    method: "POST",
    headers,
    body,
  });
  const response = await POST(request, {
    params: Promise.resolve({ currency }),
  });
  return {
    status: response.status,
    text: await response.text(),
    bodyRead: request.bodyUsed,
  };
}

/** The request's completed session on `account`, paid with the PaymentIntent `pi` (which joins the account too). */
export function completedSession(
  account: StripeAccount,
  row: LicenseRequest,
  pi: Json,
): Json {
  const sessionId = row.stripeCheckoutSessionId ?? "";
  const session = {
    id: sessionId,
    object: "checkout.session",
    client_reference_id: row.id,
    payment_intent: piId(row),
    amount_total: row.amountTotalCents,
    currency: row.currency,
    status: "complete",
    url: null,
    expires_at: seconds(Date.now() + DAY_MS),
    metadata: { license_request_id: row.id, app_url: env.APP_URL },
  };
  account.sessions.set(sessionId, session);
  account.paymentIntents.set(piId(row), pi);
  return session;
}

/**
 * Spike R11's `payment_method.automatically_updated` for saved card `paymentMethodId` on `customerId`: Visa ending 3184
 * became Mastercard ending 4444, 12/2031; `edits` by path change it (`data.previous_attributes` is what changed).
 */
export function cardUpdateBody(
  paymentMethodId: string,
  customerId: string,
  edits: Json = {},
): string {
  return JSON.stringify(
    withValues(stripeFixture("evt-payment-method-automatically-updated"), {
      id: `evt_int_${randomUUID()}`,
      created: seconds(Date.now()),
      "data.object.id": paymentMethodId,
      "data.object.customer": customerId,
      ...edits,
    }),
  );
}
