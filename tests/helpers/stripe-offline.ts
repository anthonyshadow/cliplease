import { readFileSync } from "node:fs";
import path from "node:path";
import Stripe from "stripe";
import type {
  CreateCheckoutInput,
  CreateRenewalCheckoutInput,
} from "../../src/server/payments/driver";
import {
  createStripeClient,
  createStripeDriver,
} from "../../src/server/payments/stripe-driver";

// A real Stripe client whose HTTP layer never leaves the process (P24): `answer` serves each request, and `seen` records
// it (method, path, query, headers, body), so tests check what the SDK would send without a network or a cast.

export type SeenStripeRequest = {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Headers;
  body: string;
};

export type StripeAnswer = {
  status?: number;
  json: unknown;
  headers?: Record<string, string>;
};

/** The fake keys the offline client signs with: short of the real-key pattern the Verify grep looks for. */
export const OFFLINE_STRIPE_KEY = "sk_test_offline";
export const OFFLINE_WEBHOOK_SECRET = "whsec_offline";

export function offlineStripe(
  answer: (request: SeenStripeRequest) => StripeAnswer,
) {
  const seen: SeenStripeRequest[] = [];
  const fetchStub: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const request: SeenStripeRequest = {
      method: init?.method ?? "GET",
      path: url.pathname,
      query: url.searchParams,
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : "",
    };
    seen.push(request);
    const reply = answer(request);
    return new Response(JSON.stringify(reply.json), {
      status: reply.status ?? 200,
      headers: { "content-type": "application/json", ...reply.headers },
    });
  };
  const client = createStripeClient(OFFLINE_STRIPE_KEY, {
    httpClient: Stripe.createFetchHttpClient(fetchStub),
  });
  // The SDK still retries a lost connection under the same key, without its backoff's sleep.
  client.getInitialNetworkRetryDelay = () => 0;
  return { client, seen };
}

/** A connection lost before Stripe answered: the fetch rejects, and the SDK retries under the same key. */
export const lostConnection = (): never => {
  throw new TypeError("fetch failed");
};

/** A CAD Stripe driver on an offline client: what it sends lands in `seen`, `answer` replies. */
export function offlineStripeDriver(
  answer: (request: SeenStripeRequest) => StripeAnswer,
  appUrl: string,
) {
  const { client, seen } = offlineStripe(answer);
  return {
    driver: createStripeDriver({
      client,
      currency: "cad",
      appUrl,
      webhookSecret: OFFLINE_WEBHOOK_SECRET,
    }),
    seen,
  };
}

/** A Stripe error body (plus `extra` fields such as the PaymentIntent); `stripe-should-retry: false` keeps the SDK from retrying. */
export function stripeError(
  status: number,
  type: string,
  code?: string,
  extra: Record<string, unknown> = {},
): StripeAnswer {
  return {
    status,
    json: { error: { type, code, message: `offline ${type}`, ...extra } },
    headers: { "stripe-should-retry": "false" },
  };
}

/** A Stripe list of `data` (one page, newest first) at `url`. */
export const list = (
  data: Record<string, unknown>[],
  url: string,
): StripeAnswer => ({
  json: { object: "list", data, has_more: false, url },
});

/** A deep copy of a fixture with each of `edits`' values at its path (e.g. `latest_charge.outcome.risk_level`). */
export function withValues(
  fixture: Record<string, unknown>,
  edits: Record<string, unknown>,
): Record<string, unknown> {
  const copy: Record<string, unknown> = structuredClone(fixture);
  for (const [path, value] of Object.entries(edits)) {
    const keys = path.split(".");
    const last = keys.pop() ?? "";
    let node: unknown = copy;
    for (const key of keys) node = Reflect.get(objectAt(node, key, path), key);
    Reflect.set(objectAt(node, last, path), last, value);
  }
  return copy;
}

/** `node` as an object `key` is read from or set on, or a throw naming `path`. */
function objectAt(node: unknown, key: string, path: string): object {
  if (typeof node !== "object" || node === null) {
    throw new Error(`withValues: no object for ${key} in ${path}`);
  }
  return node;
}

let signer: Stripe | undefined;

/** `payload`'s Stripe-Signature header, signed now with `secret` (07 D107: the async helper only). */
export function signWebhook(
  payload: string,
  secret = OFFLINE_WEBHOOK_SECRET,
): Promise<string> {
  signer ??= offlineStripe(() => ({ json: {} })).client;
  return signer.webhooks.generateTestHeaderStringAsync({ payload, secret });
}

/** A license checkout's input: J4.7's CA$1,575.00 license and CA$157.50 fee for request `requestId`, with `over`. */
export const checkoutInput = (
  requestId: string,
  over: Partial<CreateCheckoutInput> = {},
): CreateCheckoutInput => ({
  currency: "cad",
  requestId,
  buyerToken: "tok_AbC-123_xyz",
  buyerEmail: "buyer@example.com",
  licensePriceCents: 157_500,
  platformFeeCents: 15_750,
  licenseLabel: "First snow · Paid social ads · 1 year · Worldwide",
  checkoutExpiresAt: new Date("2026-12-03T20:00:00Z"),
  saveCardForRenewal: false,
  renewalConsentLine: null,
  ...over,
});

/** A renewal row's recovery Checkout (P25d): CA$4,725.00 + CA$472.50, the card saved, open for an hour. */
export const renewalCheckoutInput = (
  appUrl: string,
  over: Partial<CreateRenewalCheckoutInput> = {},
): CreateRenewalCheckoutInput => ({
  requestId: "r1",
  renewsLicenseId: "l1",
  customerId: "cus_FIXTURE",
  buyerEmail: "buyer@example.com",
  licensePriceCents: 472_500,
  platformFeeCents: 47_250,
  licenseLabel: "Renewal · Exclusive license · First snow",
  saveCard: true,
  expiresAt: new Date(Date.now() + 60 * 60_000),
  successUrl: `${appUrl}/licenses/l1?session_id={CHECKOUT_SESSION_ID}`,
  cancelUrl: `${appUrl}/licenses/l1?checkout=canceled`,
  idempotencyKey: "renewal-checkout:r1:2",
  ...over,
});

/** A scrubbed spike object from tests/fixtures/stripe (P24). */
export function stripeFixture(name: string): Record<string, unknown> {
  const file = path.join(
    process.cwd(),
    "tests",
    "fixtures",
    "stripe",
    `${name}.json`,
  );
  return JSON.parse(readFileSync(file, "utf8"));
}

/** A v2 account answer with the given stripe_transfers status (none: no recipient configuration) and requirements. */
export function v2Account(
  id: string,
  transfers?: string,
  requirements: { deadline?: string; entries?: number } = {},
): StripeAnswer {
  const capability = (status: string) => ({ status, status_details: [] });
  return {
    json: {
      id,
      object: "v2.core.account",
      configuration: transfers
        ? {
            recipient: {
              capabilities: {
                stripe_balance: {
                  stripe_transfers: capability(transfers),
                  payouts: capability(transfers),
                },
              },
            },
          }
        : null,
      requirements: {
        entries: Array.from({ length: requirements.entries ?? 0 }, (_, i) => ({
          description: `requirement ${i}`,
          awaiting_action_from: "user",
        })),
        summary: requirements.deadline
          ? { minimum_deadline: { status: requirements.deadline } }
          : null,
      },
    },
  };
}
