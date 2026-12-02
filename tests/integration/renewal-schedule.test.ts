import { execFileSync } from "node:child_process";
import { and, count, eq, like, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shiftLicense } from "../../scripts/lib/shift-license";
import { GET, maxDuration } from "../../src/app/api/cron/renewals/route";
import { db } from "../../src/db/client";
import {
  auditEvent,
  emailLog,
  license,
  licenseRequest,
  renewalPlan,
  renewalPriceProposal,
  renewalReservation,
} from "../../src/db/schema";
import type {
  License,
  LicenseRequest,
  NewRenewalPlan,
  RenewalPlan,
} from "../../src/db/schema/types";
import type { AutoRenewOffReason } from "../../src/lib/domain/values";
import { renewalChargeSlot } from "../../src/lib/renewals/schedule";
import { DAY_MS, HOUR_MS, MINUTE_MS } from "../../src/lib/time";
import { recipientHash } from "../../src/server/email/send";
import { env } from "../../src/server/env";
import {
  runRenewalCron,
  runRenewalStepsForPlan,
} from "../../src/server/renewals/cron";
import {
  openDueRenewals,
  openRenewalRow,
} from "../../src/server/renewals/lock";
import { sendRenewalNotices } from "../../src/server/renewals/notices";
import { closeEndedTerms } from "../../src/server/renewals/reservation";
import { revealBuyerToken } from "../../src/server/tokens/buyer-token";
import { approvingCreatorWithVideo } from "../helpers/approval-fixtures";
import { auditsOf } from "../helpers/connect-flow";
import { countsOf } from "../helpers/cron";
import { resetDb } from "../helpers/db";
import {
  insertLicense,
  insertLicenseRequest,
  insertNextTerm,
  insertRenewalChain,
  insertRenewalConsent,
  insertRenewalPriceProposal,
  insertRenewalRequest,
  planRow,
  RENEWAL_AMOUNTS,
  saveFakeCard,
} from "../helpers/factories";
import { AFTER_FAILED, captureLogEvents, recordStderr } from "../helpers/logs";
import { readLatestEmail } from "../helpers/read-latest-email";
import type { ScriptedPayments } from "../helpers/scripted-payments";
import {
  finishScriptedTest,
  installScriptedPayments,
} from "../helpers/scripted-suite";

// The renewal schedule (P22d; 07 D122–D124, D133–D135; 03 T15; J13.8, J13.9, J13.24) against the test database on the
// scripted fake driver, emails to the console: the price lock and its row, renewal-locked, the reminders per term and
// mode, the chains that end without a reservation, the cron route, a second run and a race, the time zones, and the
// dev clock. Times are offsets from now (the app and the database share this machine's clock, with minutes of margin).

vi.mock("@/server/payments/registry", async (importOriginal) =>
  (await import("../helpers/scripted-suite")).scriptedRegistry(
    await importOriginal<typeof import("@/server/payments/registry")>(),
  ),
);

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (await import("../helpers/after")).runAfter,
}));

let scripted: ScriptedPayments;
beforeEach(() => {
  scripted = installScriptedPayments();
  recordStderr(AFTER_FAILED);
});
afterEach(finishScriptedTest);

type TermKey = "d30" | "m6" | "y1";
const TERM_MS: Record<TermKey, number> = {
  y1: 365 * DAY_MS,
  m6: 181 * DAY_MS,
  d30: 30 * DAY_MS,
};

type Chain = { request: LicenseRequest; license: License; plan: RenewalPlan };

/**
 * A chain on a fresh video whose current term ends `endsIn` ms from now (and started one term earlier unless
 * `startsAt` says otherwise). Auto-renewal on by default, with the fake's saved card and an auto_renew_on consent;
 * off with `offReason` (null: never on). `card` gives an off chain the card too.
 */
async function chain(o: {
  endsIn: number;
  termKey?: TermKey;
  startsAt?: Date;
  autoRenew?: boolean;
  offReason?: AutoRenewOffReason | null;
  card?: boolean;
  plan?: Partial<NewRenewalPlan>;
}): Promise<Chain> {
  const termKey = o.termKey ?? "y1";
  const endsAt = new Date(Date.now() + o.endsIn);
  const startsAt = o.startsAt ?? new Date(endsAt.getTime() - TERM_MS[termKey]);
  const autoRenew = o.autoRenew ?? true;
  const { live } = await approvingCreatorWithVideo();
  const c = await insertRenewalChain(
    live,
    { termKey, startsAt, endsAt },
    {
      autoRenew,
      autoRenewOffReason: autoRenew ? null : (o.offReason ?? null),
      ...o.plan,
    },
  );
  if (autoRenew || o.card) await saveFakeCard(c);
  if (autoRenew) {
    await insertRenewalConsent({
      renewalPlanId: c.plan.id,
      licenseRequestId: c.request.id,
    });
  }
  return { ...c, plan: await planRow(c.plan.id) };
}

const renewalRowsOf = (licenseId: string) =>
  db
    .select()
    .from(licenseRequest)
    .where(eq(licenseRequest.renewsLicenseId, licenseId));

async function onlyRenewalRow(licenseId: string): Promise<LicenseRequest> {
  const rows = await renewalRowsOf(licenseId);
  expect(rows).toHaveLength(1);
  const [row] = rows;
  if (!row) throw new Error("no renewal row");
  return row;
}

/** The reminder keys queued for term `licenseId`, sorted. */
async function reminderKeys(licenseId: string): Promise<string[]> {
  const rows = await db
    .select({ key: emailLog.idempotencyKey })
    .from(emailLog)
    .where(like(emailLog.idempotencyKey, `renewal-reminder/${licenseId}/%`));
  return rows.map((r) => r.key).sort();
}

const lock = (c: Chain) => openDueRenewals({ limit: 10, planId: c.plan.id });
const notices = (c: Chain) =>
  sendRenewalNotices({ limit: 10, planId: c.plan.id });
const close = (c: Chain) => closeEndedTerms({ limit: 10, planId: c.plan.id });

/** Rows in the tables a renewals run writes. */
async function tableCounts() {
  const [requests] = await db.select({ n: count() }).from(licenseRequest);
  const [emails] = await db.select({ n: count() }).from(emailLog);
  const [audits] = await db.select({ n: count() }).from(auditEvent);
  return { requests: requests?.n, emails: emails?.n, audits: audits?.n };
}

const CRON_URL = `${env.APP_URL}/api/cron/renewals`;
const cron = (authorization?: string) =>
  GET(
    new Request(CRON_URL, {
      headers: authorization ? { authorization } : {},
    }),
  );

describe("openDueRenewals: the price lock (J13.8; 07 D133, D134; 03 T15)", () => {
  it("opens nothing 5 minutes before a 1-year term's lock, then exactly one row 5 minutes after it", async () => {
    const early = await chain({ endsIn: 45 * DAY_MS + 5 * MINUTE_MS });
    expect(await lock(early)).toBe(0);
    expect(await renewalRowsOf(early.license.id)).toEqual([]);
    const due = await chain({ endsIn: 45 * DAY_MS - 5 * MINUTE_MS });
    expect(await lock(due)).toBe(1);
    await onlyRenewalRow(due.license.id);
    expect(await lock(due)).toBe(0);
    await onlyRenewalRow(due.license.id);
  });

  it("writes every field of the renewal row: the locked price, the chain's term, the charge slot, the deadline, a fresh token, the consent and the Customer", async () => {
    const c = await chain({ endsIn: 44 * DAY_MS });
    await lock(c);
    const row = await onlyRenewalRow(c.license.id);
    const endsAt = c.license.endsAt as Date;
    const slot = renewalChargeSlot(endsAt);
    expect(row).toMatchObject({
      origin: "auto_renewal",
      status: "renewal_pending",
      renewalPlanId: c.plan.id,
      renewsLicenseId: c.license.id,
      ...RENEWAL_AMOUNTS,
      platformFeeBps: 1000,
      platformFeeMinCents: 200,
      currency: "cad",
      termKey: "y1",
      exclusive: true,
      buyerEmail: c.plan.buyerEmail,
      stripeCustomerId: c.plan.stripeCustomerId,
      autoApprove: false,
      autoRenewOptIn: false,
      renewalDueAt: slot,
      renewalNextAttemptAt: slot,
      expiresAt: endsAt,
      checkoutExpiresAt: endsAt,
      checkoutHoldUntil: endsAt,
      termsAcceptedIp: null,
      termsAcceptedUserAgent: null,
      stripePaymentIntentId: null,
    });
    // 06:30 UTC on the renewal date's charge day, 3 to 27 hours before the end.
    expect(slot.getUTCHours() * 60 + slot.getUTCMinutes()).toBe(390);
    const lead = endsAt.getTime() - slot.getTime();
    expect(lead).toBeGreaterThanOrEqual(3 * HOUR_MS);
    expect(lead).toBeLessThanOrEqual(27 * HOUR_MS);
    const [consent] = await db
      .execute<{ created_at: Date }>(
        sql`select created_at from renewal_consent where renewal_plan_id = ${c.plan.id}`,
      )
      .then((r) => r.rows);
    expect(row.termsAcceptedAt).toEqual(new Date(consent?.created_at ?? 0));
    expect(row.buyerTokenHash).not.toBe(c.request.buyerTokenHash);
    expect(revealBuyerToken(row)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const [audit] = await auditsOf(c.plan.id, "renewal_plan.locked");
    expect(audit).toMatchObject({
      actorType: "system",
      data: {
        renewalRequestId: row.id,
        amountTotalCents: 519_750,
        currency: "cad",
        renewalDueAt: slot.toISOString(),
        source: "renewals",
      },
    });
    expect(JSON.stringify(audit?.data)).not.toContain("@");
  });

  it("locks a 30-day term from its start with no renewal-locked; an upcoming 30-day term not yet", async () => {
    const started = await chain({
      termKey: "d30",
      startsAt: new Date(Date.now() - MINUTE_MS),
      endsIn: 30 * DAY_MS - MINUTE_MS,
    });
    expect(await lock(started)).toBe(1);
    const row = await onlyRenewalRow(started.license.id);
    expect(row.termKey).toBe("d30");
    expect(
      await db.select().from(emailLog).where(eq(emailLog.entityId, row.id)),
    ).toEqual([]);
    const upcoming = await chain({
      termKey: "d30",
      startsAt: new Date(Date.now() + HOUR_MS),
      endsIn: 30 * DAY_MS + HOUR_MS,
    });
    expect(await lock(upcoming)).toBe(0);
  });

  it.each<[TermKey]>([["y1"], ["m6"]])(
    "%s: queues renewal-locked to the plan's email with the locked price and the renewal date, and sends it",
    async (termKey) => {
      const since = Date.now();
      const c = await chain({ termKey, endsIn: 44 * DAY_MS });
      await runRenewalStepsForPlan(c.plan.id);
      const row = await onlyRenewalRow(c.license.id);
      const [queued] = await db
        .select()
        .from(emailLog)
        .where(eq(emailLog.idempotencyKey, `renewal-locked/${row.id}`));
      expect(queued).toMatchObject({
        template: "renewal-locked",
        entityType: "license_request",
        entityId: row.id,
        recipientHash: recipientHash(c.plan.buyerEmail),
        status: "sent",
      });
      expect(queued?.subject).toMatch(
        /^Your renewal price is locked: CA\$5,197\.50 on \d{1,2} [A-Z][a-z]{2} \d{4}$/,
      );
      const sent = await readLatestEmail({
        to: c.plan.buyerEmail,
        template: "renewal-locked",
        since,
      });
      expect(sent.subject).toBe(queued?.subject);
      expect(sent.text).toContain(
        "CA$5,197.50 (license CA$4,725.00 + service fee CA$472.50)",
      );
      expect(sent.text).toContain(`/licenses/${c.license.id}`);
      expect(sent.html).toContain(">Auto-renewal<");
      expect(sent.text).not.toContain("4242");
      expect(JSON.stringify(queued)).not.toMatch(/https?:|\/l\//);
    },
  );

  it.each<
    [string, Parameters<typeof chain>[0], ((c: Chain) => Promise<unknown>)?]
  >([
    ["auto-renewal never on", { endsIn: 44 * DAY_MS, autoRenew: false }],
    [
      "turned off by the buyer",
      { endsIn: 44 * DAY_MS, autoRenew: false, offReason: "buyer_turned_off" },
    ],
    ["a reserved plan", { endsIn: 44 * DAY_MS, plan: { status: "reserved" } }],
    [
      "an ended plan",
      { endsIn: 44 * DAY_MS, plan: { status: "ended", endedAt: new Date() } },
    ],
    [
      "a revoked term",
      { endsIn: 44 * DAY_MS },
      (c) =>
        db
          .update(license)
          .set({ revokedAt: new Date(), revokedReason: "issued_in_error" })
          .where(eq(license.id, c.license.id)),
    ],
    ["an ended term", { endsIn: -HOUR_MS }],
    [
      "a term that already has its row",
      { endsIn: 44 * DAY_MS },
      (c) => insertRenewalRequest(c, c.license),
    ],
  ])("opens nothing for %s", async (_name, options, after) => {
    const c = await chain(options);
    await after?.(c);
    const before = (await renewalRowsOf(c.license.id)).length;
    expect(await lock(c)).toBe(0);
    expect(await renewalRowsOf(c.license.id)).toHaveLength(before);
  });

  it("never opens a row without an auto_renew_on consent (I36): no candidate, and openRenewalRow logs the plan id only", async () => {
    const c = await chain({ endsIn: 44 * DAY_MS });
    await db.execute(
      sql`delete from renewal_consent where renewal_plan_id = ${c.plan.id}`,
    );
    expect(await lock(c)).toBe(0);
    const logs = captureLogEvents("renewals.lock_without_consent");
    expect(
      await db.transaction((tx) => openRenewalRow(tx, c.plan.id)),
    ).toBeNull();
    expect(logs().events).toEqual([
      expect.objectContaining({ planId: c.plan.id }),
    ]);
    expect(await renewalRowsOf(c.license.id)).toEqual([]);
  });

  it("keeps the locked amount when the plan's price changes after the lock (I37)", async () => {
    const c = await chain({ endsIn: 44 * DAY_MS });
    await lock(c);
    await db
      .update(renewalPlan)
      .set({
        renewalLicensePriceCents: 525_000,
        renewalPlatformFeeCents: 52_500,
        renewalAmountTotalCents: 577_500,
      })
      .where(eq(renewalPlan.id, c.plan.id));
    expect(await lock(c)).toBe(0);
    expect((await onlyRenewalRow(c.license.id)).amountTotalCents).toBe(519_750);
  });
});

describe("sendRenewalNotices: the reminders per term and mode (J13.9; 07 D135)", () => {
  it.each<[string, number, string]>([
    ["d30", 30 * DAY_MS + 2 * HOUR_MS, "d30"],
    ["d7", 8 * DAY_MS + 2 * HOUR_MS, "d7"],
    ["h48", 2 * DAY_MS + 2 * HOUR_MS, "h48"],
  ])(
    "auto-renewal on, 1 year, %s: the locked row's anchor, one key",
    async (_slot, endsIn, slot) => {
      const c = await chain({ endsIn });
      await lock(c);
      expect(await notices(c)).toBe(1);
      expect(await notices(c)).toBe(0);
      expect(await reminderKeys(c.license.id)).toEqual([
        `renewal-reminder/${c.license.id}/${slot}`,
      ]);
    },
  );

  it.each<[string, Parameters<typeof chain>[0], RegExp]>([
    [
      "renews automatically",
      { endsIn: 30 * DAY_MS + 2 * HOUR_MS },
      /^Your license renews on /,
    ],
    [
      "renew manually (never on)",
      { endsIn: 30 * DAY_MS + 2 * HOUR_MS, autoRenew: false },
      /^Your license ends on /,
    ],
    [
      "renew manually (turned off)",
      {
        endsIn: 30 * DAY_MS + 2 * HOUR_MS,
        autoRenew: false,
        offReason: "buyer_turned_off",
      },
      /^Your license ends on /,
    ],
    [
      "confirm your card",
      {
        endsIn: 30 * DAY_MS + 2 * HOUR_MS,
        plan: { cardReconfirmRequiredAt: new Date() },
      },
      /^Confirm your card for your renewal$/,
    ],
  ])(
    "%s: d30 at the charge slot's anchor, its subject, sent to the plan's email (J13.19)",
    async (_mode, options, subject) => {
      const since = Date.now();
      const c = await chain(options);
      await runRenewalStepsForPlan(c.plan.id);
      expect(await reminderKeys(c.license.id)).toEqual([
        `renewal-reminder/${c.license.id}/d30`,
      ]);
      const sent = await readLatestEmail({
        to: c.plan.buyerEmail,
        template: "renewal-reminder",
        since,
      });
      expect(sent.subject).toMatch(subject);
      expect(sent.text).toContain(`/licenses/${c.license.id}`);
    },
  );

  it("30 days: d7 and h48, never d30; 6 months: all three", async () => {
    for (const [endsIn, slot] of [
      [8 * DAY_MS + 2 * HOUR_MS, "d7"],
      [2 * DAY_MS + 2 * HOUR_MS, "h48"],
    ] as const) {
      const c = await chain({ termKey: "d30", endsIn });
      await notices(c);
      expect(await reminderKeys(c.license.id)).toEqual([
        `renewal-reminder/${c.license.id}/${slot}`,
      ]);
    }
    const thirtyDays = await chain({
      termKey: "d30",
      endsIn: 29 * DAY_MS + 2 * HOUR_MS,
    });
    expect(await notices(thirtyDays)).toBe(0);
    for (const [endsIn, slot] of [
      [30 * DAY_MS + 2 * HOUR_MS, "d30"],
      [8 * DAY_MS + 2 * HOUR_MS, "d7"],
      [2 * DAY_MS + 2 * HOUR_MS, "h48"],
    ] as const) {
      const c = await chain({ termKey: "m6", endsIn });
      await notices(c);
      expect(await reminderKeys(c.license.id)).toEqual([
        `renewal-reminder/${c.license.id}/${slot}`,
      ]);
    }
  });

  it("never reminds before the term's start: a term begun after its d7 slot gets nothing yet", async () => {
    const c = await chain({
      termKey: "d30",
      startsAt: new Date(),
      endsIn: 8 * DAY_MS + 2 * HOUR_MS,
    });
    expect(await notices(c)).toBe(0);
  });

  it("catches up with the latest due slot only (Q-228), and nothing once the charge slot passed", async () => {
    const late = await chain({ endsIn: 2 * DAY_MS + 2 * HOUR_MS });
    await lock(late);
    await notices(late);
    expect(await reminderKeys(late.license.id)).toEqual([
      `renewal-reminder/${late.license.id}/h48`,
    ]);
    const past = await chain({ endsIn: 2 * HOUR_MS });
    expect(await notices(past)).toBe(0);
  });

  it("never queues for a standard license or an obsolete notice: revoked, plan ended, plan reserved, term renewed", async () => {
    const { live } = await approvingCreatorWithVideo();
    const standard = await insertLicense(
      await insertLicenseRequest(live, { status: "approved" }),
      { endsAt: new Date(Date.now() + 2 * DAY_MS + 2 * HOUR_MS) },
    );
    await sendRenewalNotices({ limit: 1000 });
    expect(await reminderKeys(standard.id)).toEqual([]);
    const endsIn = 2 * DAY_MS + 2 * HOUR_MS;
    const revoked = await chain({ endsIn });
    await db
      .update(license)
      .set({ revokedAt: new Date(), revokedReason: "issued_in_error" })
      .where(eq(license.id, revoked.license.id));
    const ended = await chain({
      endsIn,
      plan: { status: "ended", endedAt: new Date() },
    });
    const reserved = await chain({ endsIn, plan: { status: "reserved" } });
    const renewed = await chain({ endsIn });
    await insertNextTerm(renewed, renewed.license);
    for (const c of [revoked, ended, reserved, renewed]) {
      expect(await notices(c)).toBe(0);
      expect(await reminderKeys(c.license.id)).toEqual([]);
    }
  });
});

describe("closeEndedTerms: the end without a reservation (J13.18, J13.20; 07 D122; OQ-47)", () => {
  it.each<[string, AutoRenewOffReason | null]>([
    ["never on", null],
    ["video unavailable", "video_unavailable"],
  ])("ends a chain whose auto-renewal was %s", async (_name, offReason) => {
    const c = await chain({ endsIn: -HOUR_MS, autoRenew: false, offReason });
    expect(await close(c)).toEqual({ reservationsStarted: 0, plansEnded: 1 });
    const plan = await planRow(c.plan.id);
    expect(plan.status).toBe("ended");
    expect(plan.endedAt).not.toBeNull();
    expect(await auditsOf(c.plan.id, "renewal_plan.ended")).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({ event: "ended_without_renewal" }),
      }),
    ]);
    expect(await close(c)).toEqual({ reservationsStarted: 0, plansEnded: 0 });
  });

  it("turned off by the buyer: ends, supersedes the open proposal, detaches the card once with its key and forgets it", async () => {
    const c = await chain({
      endsIn: -HOUR_MS,
      autoRenew: false,
      offReason: "buyer_turned_off",
      card: true,
    });
    const proposal = await insertRenewalPriceProposal(c.plan, c.license.id);
    expect((await close(c)).plansEnded).toBe(1);
    const pm = `pm_fake_${c.request.id}`;
    expect(scripted.detaches()).toEqual([
      expect.objectContaining({ paymentMethodId: pm, key: `pm-detach:${pm}` }),
    ]);
    expect(await planRow(c.plan.id)).toMatchObject({
      status: "ended",
      stripeCustomerId: `cus_fake_${c.request.id}`,
      stripePaymentMethodId: null,
      cardBrand: null,
      cardLast4: null,
      cardExpMonth: null,
      cardExpYear: null,
    });
    const [superseded] = await db
      .select({ status: renewalPriceProposal.status })
      .from(renewalPriceProposal)
      .where(eq(renewalPriceProposal.id, proposal.id));
    expect(superseded?.status).toBe("superseded");
  });

  it("a failed detach flags the plan for the admin and keeps the card; the plan stays ended", async () => {
    const c = await chain({
      endsIn: -HOUR_MS,
      autoRenew: false,
      offReason: "buyer_turned_off",
      card: true,
    });
    scripted.script({
      detachPaymentMethod: {
        ok: false,
        kind: "permanent",
        code: "resource_missing",
      },
    });
    expect((await close(c)).plansEnded).toBe(1);
    const plan = await planRow(c.plan.id);
    expect(plan.status).toBe("ended");
    expect(plan.stripePaymentMethodId).toBe(`pm_fake_${c.request.id}`);
    expect(await auditsOf(c.plan.id, "renewal_plan.pm_detach_failed")).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({ code: "resource_missing" }),
      }),
    ]);
  });

  it.each<
    [string, Parameters<typeof chain>[0], ((c: Chain) => Promise<unknown>)?]
  >([
    [
      "auto-renewal on with its open row",
      { endsIn: -HOUR_MS },
      (c) => insertRenewalRequest(c, c.license),
    ],
    ["a running term", { endsIn: DAY_MS, autoRenew: false }],
  ])("leaves alone %s", async (_name, options, after) => {
    const c = await chain(options);
    await after?.(c);
    expect(await close(c)).toEqual({ reservationsStarted: 0, plansEnded: 0 });
    expect((await planRow(c.plan.id)).status).toBe("active");
    expect(
      await db
        .select()
        .from(renewalReservation)
        .where(eq(renewalReservation.renewalPlanId, c.plan.id)),
    ).toEqual([]);
  });
});

describe("closeEndedTerms: the buyer's own choices end the chain (J13.15; OQ-47; owner answer Q-242)", () => {
  it.each(["price_increase_declined", "price_increase_not_answered"] as const)(
    "%s: the plan ends, no reservation",
    async (offReason) => {
      const c = await chain({ endsIn: -HOUR_MS, autoRenew: false, offReason });
      expect(await close(c)).toEqual({ reservationsStarted: 0, plansEnded: 1 });
      expect((await planRow(c.plan.id)).status).toBe("ended");
      expect(
        await db
          .select()
          .from(renewalReservation)
          .where(eq(renewalReservation.renewalPlanId, c.plan.id)),
      ).toEqual([]);
    },
  );
});

describe("the cron and the lazy run (J13.24; 07 D124)", () => {
  it("answers 401 without the right bearer and runs nothing; 60 s, no cache, exactly its ten keys", async () => {
    expect(maxDuration).toBe(60);
    const c = await chain({ endsIn: 44 * DAY_MS });
    for (const authorization of [undefined, "Bearer wrong", "Basic x"]) {
      const refused = await cron(authorization);
      expect(refused.status).toBe(401);
      expect(refused.headers.get("cache-control")).toBe("no-store");
    }
    expect(await renewalRowsOf(c.license.id)).toEqual([]);
    const counts = await countsOf(await cron(`Bearer ${env.CRON_SECRET}`));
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
  });

  it("runs the steps in order and sends what they queued; a second run returns zeros and writes nothing", async () => {
    await resetDb();
    await chain({ endsIn: 44 * DAY_MS }); // locks: a row and renewal-locked
    await chain({ endsIn: 2 * DAY_MS + 2 * HOUR_MS, autoRenew: false }); // h48, manual
    await chain({ endsIn: -HOUR_MS, autoRenew: false }); // ends
    // Locked and reminded in the same run: the lock comes first, so the reminder's anchor is the new row's.
    const both = await chain({ endsIn: 8 * DAY_MS + 2 * HOUR_MS });
    // Two renewal-locked (both 1-year locks) and the two reminders.
    expect(await runRenewalCron()).toEqual({
      renewalsOpened: 2,
      noticesQueued: 2,
      charged: 0,
      chargeFailures: 0,
      renewalsFailed: 0,
      reservationsStarted: 0,
      plansEnded: 1,
      reservationsExpired: 0,
      cardsDetached: 0,
      emailsSent: 4,
    });
    await onlyRenewalRow(both.license.id);
    expect(await reminderKeys(both.license.id)).toEqual([
      `renewal-reminder/${both.license.id}/d7`,
    ]);
    const before = await tableCounts();
    expect(await runRenewalCron()).toEqual({
      renewalsOpened: 0,
      noticesQueued: 0,
      charged: 0,
      chargeFailures: 0,
      renewalsFailed: 0,
      reservationsStarted: 0,
      plansEnded: 0,
      reservationsExpired: 0,
      cardsDetached: 0,
      emailsSent: 0,
    });
    expect(await tableCounts()).toEqual(before);
  });

  it("a cron and a lazy run at once: one row, one email per key, one ending", async () => {
    await resetDb();
    const locks = await chain({ endsIn: 8 * DAY_MS + 2 * HOUR_MS });
    const ends = await chain({ endsIn: -HOUR_MS, autoRenew: false });
    await Promise.all([
      runRenewalCron(),
      runRenewalStepsForPlan(locks.plan.id),
      runRenewalStepsForPlan(ends.plan.id),
    ]);
    await onlyRenewalRow(locks.license.id);
    const [row] = await renewalRowsOf(locks.license.id);
    const keys = await db
      .select({ key: emailLog.idempotencyKey })
      .from(emailLog);
    expect(keys.map((k) => k.key).sort()).toEqual(
      [
        `renewal-locked/${row?.id}`,
        `renewal-reminder/${locks.license.id}/d7`,
      ].sort(),
    );
    expect(await auditsOf(ends.plan.id, "renewal_plan.ended")).toHaveLength(1);
  });

  it("the lazy run touches only its own plan", async () => {
    const mine = await chain({ endsIn: 44 * DAY_MS });
    const other = await chain({ endsIn: 44 * DAY_MS });
    await runRenewalStepsForPlan(mine.plan.id);
    await onlyRenewalRow(mine.license.id);
    expect(await renewalRowsOf(other.license.id)).toEqual([]);
  });
});

describe("time zones: the stored instants and slots don't move with the process's zone", () => {
  it.each(["America/Los_Angeles", "Pacific/Auckland"])("%s", async (zone) => {
    const saved = process.env.TZ;
    process.env.TZ = zone;
    try {
      const c = await chain({ endsIn: 8 * DAY_MS + 2 * HOUR_MS });
      await lock(c);
      await notices(c);
      const row = await onlyRenewalRow(c.license.id);
      expect(row.renewalDueAt).toEqual(
        renewalChargeSlot(c.license.endsAt as Date),
      );
      expect(row.renewalDueAt?.toISOString()).toMatch(/T06:30:00\.000Z$/);
      expect(await reminderKeys(c.license.id)).toEqual([
        `renewal-reminder/${c.license.id}/d7`,
      ]);
    } finally {
      process.env.TZ = saved;
    }
  });
});

describe("the dev clock (07 D124, D134)", () => {
  const SCRIPT = ["tsx", "scripts/dev-shift-license.ts"];
  const run = (args: string[], appEnv: string) => {
    try {
      execFileSync("bunx", [...SCRIPT, ...args], {
        env: { ...process.env, NODE_ENV: "test", APP_ENV: appEnv },
        encoding: "utf8",
        stdio: "pipe",
      });
      return 0;
    } catch (error) {
      return (error as { status?: number }).status ?? -1;
    }
  };

  it("refuses production (exit 1, nothing moved) and a malformed shift (exit 2); accepts 3h", async () => {
    const c = await chain({ endsIn: 44 * DAY_MS });
    expect(run([c.license.id, "--ends-in", "44d"], "production")).toBe(1);
    expect(run([c.license.id, "--ends-in", "3x"], "test")).toBe(2);
    const [unmoved] = await db
      .select({ endsAt: license.endsAt })
      .from(license)
      .where(eq(license.id, c.license.id));
    expect(unmoved?.endsAt).toEqual(c.license.endsAt);
    expect(run([c.license.id, "--ends-in", "3h"], "test")).toBe(0);
  });

  it("moves a locked term's row with it: the charge slot of the new end, the new deadline", async () => {
    const c = await chain({ endsIn: 44 * DAY_MS });
    await lock(c);
    await shiftLicense(db, {
      licenseId: c.license.id,
      endsInMs: 20 * DAY_MS,
      appEnv: "test",
    });
    const [moved] = await db
      .select({ endsAt: license.endsAt })
      .from(license)
      .where(eq(license.id, c.license.id));
    const endsAt = moved?.endsAt as Date;
    const row = await onlyRenewalRow(c.license.id);
    expect(row.renewalDueAt).toEqual(renewalChargeSlot(endsAt));
    expect(row.expiresAt).toEqual(endsAt);
    expect(row.checkoutExpiresAt).toEqual(endsAt);
    expect(
      await db
        .select()
        .from(emailLog)
        .where(
          and(
            eq(emailLog.entityId, row.id),
            eq(emailLog.template, "renewal-locked"),
          ),
        ),
    ).toHaveLength(1);
  });
});
