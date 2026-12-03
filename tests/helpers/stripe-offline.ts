import { readFileSync } from "node:fs";
import path from "node:path";
import Stripe from "stripe";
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

/** The fake key the offline client signs with: short of the real-key pattern the Verify grep looks for. */
export const OFFLINE_STRIPE_KEY = "sk_test_offline";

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
  return { client, seen };
}

/** A CAD Stripe driver on an offline client: what it sends lands in `seen`, `answer` replies. */
export function offlineStripeDriver(
  answer: (request: SeenStripeRequest) => StripeAnswer,
  appUrl: string,
) {
  const { client, seen } = offlineStripe(answer);
  return {
    driver: createStripeDriver({ client, currency: "cad", appUrl }),
    seen,
  };
}

/** A Stripe error body; `stripe-should-retry: false` keeps the SDK from retrying a 5xx or a 429 in a test. */
export function stripeError(
  status: number,
  type: string,
  code?: string,
): StripeAnswer {
  return {
    status,
    json: { error: { type, code, message: `offline ${type}` } },
    headers: { "stripe-should-retry": "false" },
  };
}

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
