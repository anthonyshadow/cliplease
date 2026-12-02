import { execFileSync } from "node:child_process";
import { type Browser, expect, type Page } from "@playwright/test";
import { CHECKOUT_COPY } from "../../../src/lib/licensing/checkout-copy";
import { creatorLicensePath } from "../../../src/lib/urls";
import { BUYER_PHONE, type LicenseChoice } from "./buyer";
import {
  approveInInbox,
  buyLicense,
  offerExclusive,
  publishDemoVideo,
} from "./flows";
import { pressLocator } from "./press";
import { withTestDb } from "./test-db";

// The renewal schedule's e2e tools (P22d; 07 D124): the dev clock on the test database, the renewals cron through the
// worker's own fetch (the bearer never lands in a trace, as expiry.spec.ts calls its cron), and a chain's rows read
// from the test database.

/** The renewal specs' purchase: an opted-in 1-year worldwide exclusive (×3.00: CA$5,197.50). */
export const ONE_YEAR_EXCLUSIVE = {
  use: "paid_social",
  term: "y1",
  territory: "worldwide",
  exclusive: true,
  autoRenew: true,
} as const;

/** The renewals cron's route (07 D124). */
export const RENEWALS_CRON_PATH = "/api/cron/renewals";

/** The dev clock's JSON line: what it moved (scripts/lib/shift-license.ts). */
export type ShiftCounts = {
  licenseId: string;
  shiftedMs: number;
  licenses: number;
  renewalRows: number;
  proposals: number;
  reservations: number;
  emails: number;
};

/**
 * `scripts/dev-shift-license.ts <licenseId> --ends-in <endsIn>` on the test database: checks it printed one JSON line
 * for `licenseId` that moved its term (and every other term of its chain); returns the counts.
 */
export function shiftLicense(licenseId: string, endsIn: string): ShiftCounts {
  const printed = execFileSync(
    "bunx",
    ["tsx", "scripts/dev-shift-license.ts", licenseId, "--ends-in", endsIn],
    { env: { ...process.env, NODE_ENV: "test" }, encoding: "utf8" },
  );
  expect(printed.trim().split("\n")).toHaveLength(1);
  const counts: ShiftCounts = JSON.parse(printed);
  expect(counts.licenseId).toBe(licenseId);
  expect(counts.licenses).toBeGreaterThanOrEqual(1);
  return counts;
}

/** The renewals cron's JSON (07 D124). */
export type RenewalsCronCounts = Record<string, number>;

/** One renewals cron run: 200, never cached, its ten keys (07 D124; P22g); its counts. */
export async function runRenewalsCron(
  baseURL: string,
): Promise<RenewalsCronCounts> {
  const secret = process.env.CRON_SECRET;
  if (!secret) throw new Error("CRON_SECRET isn't set (.env.test)");
  const ran = await fetch(new URL(RENEWALS_CRON_PATH, baseURL), {
    headers: { authorization: `Bearer ${secret}` },
  });
  expect(ran.status).toBe(200);
  expect(ran.headers.get("cache-control")).toBe("no-store");
  const counts: RenewalsCronCounts = await ran.json();
  expect(Object.keys(counts).sort()).toEqual([
    "cardsDetached",
    "chargeFailures",
    "charged",
    "emailsSent",
    "noticesQueued",
    "plansEnded",
    "renewalsFailed",
    "renewalsOpened",
    "reservationsExpired",
    "reservationsStarted",
  ]);
  return counts;
}

/** The id of the license request `requestId` issued. */
export async function licenseIdOf(requestId: string): Promise<string> {
  const { rows } = await withTestDb((client) =>
    client.query<{ id: string }>(
      "select id from license where license_request_id = $1",
      [requestId],
    ),
  );
  const [row] = rows;
  if (!row) throw new Error(`licenseIdOf: no license for ${requestId}`);
  return row.id;
}

/** License `licenseId`'s end, as the dev clock left it. */
export async function endsAtOf(licenseId: string): Promise<Date> {
  const { rows } = await withTestDb((client) =>
    client.query<{ ends_at: Date }>(
      "select ends_at from license where id = $1",
      [licenseId],
    ),
  );
  const [row] = rows;
  if (!row) throw new Error(`endsAtOf: no license ${licenseId}`);
  return new Date(row.ends_at);
}

/** Term `licenseId`'s renewal rows, and the renewal-locked and renewal-reminder keys queued about it. */
export async function renewalRecordsOf(licenseId: string): Promise<{
  renewalRows: number;
  lockedEmails: number;
  reminderKeys: string[];
}> {
  return withTestDb(async (client) => {
    const rows = await client.query<{ id: string }>(
      "select id from license_request where renews_license_id = $1",
      [licenseId],
    );
    const ids = rows.rows.map((r) => r.id);
    const locked = await client.query<{ n: string }>(
      "select count(*) as n from email_log where template = 'renewal-locked' and entity_id = any($1::text[])",
      [ids],
    );
    const reminders = await client.query<{ key: string }>(
      "select idempotency_key as key from email_log where idempotency_key like $1 order by 1",
      [`renewal-reminder/${licenseId}/%`],
    );
    return {
      renewalRows: ids.length,
      lockedEmails: Number(locked.rows[0]?.n ?? 0),
      reminderKeys: reminders.rows.map((r) => r.key),
    };
  });
}

/** Term `licenseId`'s renewal row (P22e): its status, whether it waits on the buyer, and the term it issued. */
export async function renewalOf(licenseId: string): Promise<{
  requestId: string;
  status: string;
  waitsOnBuyer: boolean;
  newLicenseId: string | null;
  newCode: string | null;
}> {
  const { rows } = await withTestDb((client) =>
    client.query<{
      id: string;
      status: string;
      buyer_action_at: Date | null;
      new_id: string | null;
      new_code: string | null;
    }>(
      `select r.id, r.status, r.renewal_buyer_action_at as buyer_action_at, l.id as new_id, l.code as new_code
       from license_request r left join license l on l.license_request_id = r.id
       where r.renews_license_id = $1`,
      [licenseId],
    ),
  );
  const [row] = rows;
  if (!row) throw new Error(`renewalOf: no renewal row for ${licenseId}`);
  return {
    requestId: row.id,
    status: row.status,
    waitsOnBuyer: row.buyer_action_at !== null,
    newLicenseId: row.new_id,
    newCode: row.new_code,
  };
}

/**
 * Walks license `licenseId`'s term to its charge slot with the dev clock: 44 days (the lock), 20 days, then 3 hours
 * before its end, a renewals cron call after each; `beforeSlot` runs before the last step.
 */
export async function walkToChargeSlot(
  licenseId: string,
  baseURL: string,
  beforeSlot?: () => Promise<void>,
): Promise<void> {
  for (const endsIn of ["44d", "20d"]) {
    shiftLicense(licenseId, endsIn);
    await runRenewalsCron(baseURL);
  }
  await beforeSlot?.();
  shiftLicense(licenseId, "3h");
  await runRenewalsCron(baseURL);
}

/**
 * The network's card update for license `licenseId`'s chain (P22e; owner answer to its Ask 2: a): `/dev/fake-card-update`
 * sends a brand change, so the plan's card needs the buyer to reconfirm it before the next charge (07 D120, D125).
 */
export async function sendFakeCardUpdate(
  page: Page,
  licenseId: string,
): Promise<void> {
  await page.goto(`/dev/fake-card-update/${licenseId}`);
  await page
    .getByRole("button", { name: CHECKOUT_COPY.cardUpdate.send })
    .click();
  await expect(page.getByText(CHECKOUT_COPY.cardUpdate.sent)).toBeVisible();
}

/** One renewal chain as the journeys read it: read-only, every list in creation order. */
export type ChainRows = {
  plan: {
    status: string;
    autoRenew: boolean;
    offReason: string | null;
    paymentMethodId: string | null;
    cardReconfirmRequiredAt: Date | null;
  };
  terms: {
    id: string;
    code: string;
    startsAt: Date;
    endsAt: Date | null;
    exclusive: boolean;
    requestId: string;
  }[];
  renewalRows: {
    id: string;
    origin: string;
    status: string;
    amountTotalCents: number;
    licensePriceCents: number;
    buyerActionAt: Date | null;
    stripeAttempt: number;
    paymentIntentId: string | null;
    renewsLicenseId: string | null;
  }[];
  reservations: {
    status: string;
    reason: string;
    startsAt: Date;
    endsAt: Date;
    amountTotalCents: number;
  }[];
  consents: { kind: string; textVersion: string }[];
};

/** The chain of license `licenseId` (any of its terms): its plan, terms, renewal rows, reservations and consents. */
export async function chainFor(licenseId: string): Promise<ChainRows> {
  return withTestDb(async (client) => {
    const { rows: plans } = await client.query<
      ChainRows["plan"] & { id: string }
    >(
      `select p.id, p.status, p.auto_renew as "autoRenew", p.auto_renew_off_reason as "offReason",
         p.stripe_payment_method_id as "paymentMethodId", p.card_reconfirm_required_at as "cardReconfirmRequiredAt"
       from renewal_plan p join license l on l.renewal_plan_id = p.id where l.id = $1`,
      [licenseId],
    );
    const [plan] = plans;
    if (!plan) throw new Error(`chainFor: no chain for ${licenseId}`);
    const { id, ...facts } = plan;
    const of = <R extends object>(sql: string) =>
      client.query<R>(sql, [id]).then((r) => r.rows);
    return {
      plan: facts,
      terms: await of<ChainRows["terms"][number]>(
        `select id, code, starts_at as "startsAt", ends_at as "endsAt", exclusive, license_request_id as "requestId"
         from license where renewal_plan_id = $1 order by starts_at, created_at`,
      ),
      renewalRows: await of<ChainRows["renewalRows"][number]>(
        `select id, origin, status, amount_total_cents as "amountTotalCents", license_price_cents as "licensePriceCents",
           renewal_buyer_action_at as "buyerActionAt", stripe_attempt as "stripeAttempt",
           stripe_payment_intent_id as "paymentIntentId", renews_license_id as "renewsLicenseId"
         from license_request where renewal_plan_id = $1 and origin <> 'checkout' order by created_at`,
      ),
      reservations: await of<ChainRows["reservations"][number]>(
        `select status, reason, starts_at as "startsAt", ends_at as "endsAt", amount_total_cents as "amountTotalCents"
         from renewal_reservation where renewal_plan_id = $1 order by created_at`,
      ),
      consents: await of<ChainRows["consents"][number]>(
        `select kind, text_version as "textVersion" from renewal_consent where renewal_plan_id = $1 order by created_at`,
      ),
    };
  });
}

/**
 * The renewal emails queued about license `licenseId`'s chain (whose entity is one of its terms, renewal rows, price
 * proposals or reservations, or its plan), as `{ key, status }` by idempotency key.
 */
export async function emailKeysFor(
  licenseId: string,
): Promise<{ key: string; status: string }[]> {
  const { rows } = await withTestDb((client) =>
    client.query<{ key: string; status: string }>(
      `with p as (select renewal_plan_id as id from license where id = $1),
         ids as (
           select id::text from license where renewal_plan_id = (select id from p)
           union all select id::text from license_request where renewal_plan_id = (select id from p)
           union all select id::text from renewal_reservation where renewal_plan_id = (select id from p)
           union all select id::text from renewal_price_proposal where renewal_plan_id = (select id from p)
           union all select id::text from p
         )
       select idempotency_key as key, status from email_log
       where entity_id in (select id from ids) and (template like 'renewal-%' or template = 'auto-renew-changed')
       order by created_at`,
      [licenseId],
    ),
  );
  return rows;
}

/**
 * A chain the creator approved: a new creator offering Exclusive, its video, and a buyer (at 390 × 844) who bought
 * `choice` (signed in by the code when it opts in); the license's id and the buyer's page.
 */
export async function approvedChain(
  page: Page,
  browser: Browser,
  email: string,
  choice: LicenseChoice = ONE_YEAR_EXCLUSIVE,
) {
  const { shareUrl, handle } = await publishDemoVideo(page);
  await offerExclusive(page);
  const bought = await buyLicense(browser, shareUrl, { ...choice, email });
  await approveInInbox(page);
  const licenseId = await licenseIdOf(bought.requestId);
  const buyer = bought.context.pages()[0] ?? (await bought.context.newPage());
  return { shareUrl, handle, licenseId, bought, buyer };
}

/** A logged-out visitor on a phone at `url`. */
export async function visitor(browser: Browser, url: string) {
  const context = await browser.newContext({ viewport: BUYER_PHONE });
  const page = await context.newPage();
  await page.goto(url);
  return { context, page };
}

/** A license page's RenewalPanel. */
export const renewalPanel = (page: Page) =>
  page.getByRole("region", { name: "Renewal" });

/** The creator's page of the chain, through Licenses' Details (05 §6.10 annotation 4). */
export async function openChainDetails(page: Page, licenseId: string) {
  await page.goto("/dashboard/licenses");
  await pressLocator(
    page
      .locator(`main a[href="${creatorLicensePath(licenseId)}"]`)
      .filter({ visible: true }),
  );
  await page.waitForURL(creatorLicensePath(licenseId));
}

/** The renewal specs' increase: CA$5,250 for the creator, so the buyer pays CA$5,775.00. */
export const RAISED_PRICE = {
  dollars: "5250",
  total: "CA$5,775.00",
  preview:
    "Buyer pays CA$5,775.00 (incl. CA$525.00 service fee) · You get CA$5,250.00",
} as const;

/** The creator saves RAISED_PRICE as the chain's renewal price on its page; returns the editor (its result line). */
export async function raiseRenewalPrice(page: Page, licenseId: string) {
  await openChainDetails(page, licenseId);
  const editor = page.locator("[data-renewal-price-editor]");
  await editor.getByLabel("New renewal price").fill(RAISED_PRICE.dollars);
  await expect(editor.getByText(RAISED_PRICE.preview)).toBeVisible();
  await pressLocator(
    editor.getByRole("button", { name: "Save renewal price" }),
  );
  return editor;
}
