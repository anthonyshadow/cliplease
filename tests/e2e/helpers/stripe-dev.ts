import { execFileSync } from "node:child_process";
import type { Page } from "@playwright/test";
import { Client } from "pg";
import Stripe from "stripe";

// What the @stripe specs (P25, P25d; local only) share: .env.local's values, the CAD platform account's API, the dev
// database in read-only sessions (owner answer Q-264's exception to Q-188), the app's dev clock and the running dev
// server. Nothing secret is printed.

/** The Gate B creator: P24's onboarded Canadian test creator. */
export const STRIPE_CREATOR = {
  handle: "p24creator1",
  email: "p24-creator-1@example.com",
} as const;

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`@stripe: ${name} is unset in .env.local`);
  return value;
}

let stripeClient: Stripe | undefined;

/** The CAD platform account's API (07 D95), on the SDK's pinned version (the driver's, unit-tested): one client a run. */
export function stripe(): Stripe {
  stripeClient ??= new Stripe(required("STRIPE_SECRET_KEY_CAD"));
  return stripeClient;
}

/** The transfers Stripe grouped under request `requestId` (the creator's share of its payment). */
export const transfersOf = async (requestId: string) =>
  (
    await stripe().transfers.list({
      transfer_group: `license-request:${requestId}`,
      limit: 10,
    })
  ).data;

/** Rows from the dev database in a read-only session (Q-264): the specs never write there. */
export async function devRows<T extends object>(
  sql: string,
  params: unknown[],
): Promise<T[]> {
  const client = new Client({
    connectionString: required("DATABASE_URL_UNPOOLED"),
  });
  await client.connect();
  try {
    await client.query("set session characteristics as transaction read only");
    return (await client.query<T>(sql, params)).rows;
  } finally {
    await client.end();
  }
}

/** One row of `sql`, or a throw naming `what`. */
export async function devRow<T extends object>(
  sql: string,
  params: unknown[],
  what: string,
): Promise<T> {
  const [row] = await devRows<T>(sql, params);
  if (!row) throw new Error(`@stripe: no ${what}`);
  return row;
}

/** The app's dev clock on the dev database (development only): `scripts/<script>` with `args`, its JSON line. */
export function devClock(script: string, args: string[]): unknown {
  const printed = execFileSync("bunx", ["tsx", `scripts/${script}`, ...args], {
    env: { ...process.env, NODE_ENV: "development" },
    encoding: "utf8",
  });
  return JSON.parse(printed.trim());
}

/** The dev server is up, on the route P25 added: anything else stops here with what to start. */
export async function expectDevServer(page: Page) {
  const response = await page.request
    .post("/api/stripe/webhook/cad", { data: "{}" })
    .catch(() => null);
  if (response?.status() !== 400) {
    throw new Error(
      "@stripe: start the dev server with the Stripe driver (`dev-stripe`) and `stripe listen --project-name cliplease-cad --forward-to localhost:3000/api/stripe/webhook/cad` first",
    );
  }
}
