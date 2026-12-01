import { execFileSync } from "node:child_process";
import { expect } from "@playwright/test";
import { withTestDb } from "./test-db";

// The renewal schedule's e2e tools (P22d; 07 D124): the dev clock on the test database, the renewals cron through the
// worker's own fetch (the bearer never lands in a trace, as expiry.spec.ts calls its cron), and a chain's rows read
// from the test database.

/** The renewals cron's route (07 D124). */
export const RENEWALS_CRON_PATH = "/api/cron/renewals";

/** `scripts/dev-shift-license.ts <licenseId> --ends-in <endsIn>` on the test database; checks its one JSON line. */
export function shiftLicense(licenseId: string, endsIn: string): void {
  const printed = execFileSync(
    "bunx",
    ["tsx", "scripts/dev-shift-license.ts", licenseId, "--ends-in", endsIn],
    { env: { ...process.env, NODE_ENV: "test" }, encoding: "utf8" },
  );
  expect(printed.trim().split("\n")).toHaveLength(1);
  expect(JSON.parse(printed)).toMatchObject({ licenseId, licenses: 1 });
}

/** One renewals cron run: 200, never cached, its four keys (07 D124). */
export async function runRenewalsCron(baseURL: string): Promise<void> {
  const secret = process.env.CRON_SECRET;
  if (!secret) throw new Error("CRON_SECRET isn't set (.env.test)");
  const ran = await fetch(new URL(RENEWALS_CRON_PATH, baseURL), {
    headers: { authorization: `Bearer ${secret}` },
  });
  expect(ran.status).toBe(200);
  expect(ran.headers.get("cache-control")).toBe("no-store");
  expect(Object.keys(await ran.json()).sort()).toEqual([
    "emailsSent",
    "noticesQueued",
    "plansEnded",
    "renewalsOpened",
  ]);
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
