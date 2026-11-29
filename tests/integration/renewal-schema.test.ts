import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shiftLicense } from "../../scripts/lib/shift-license";
import { db } from "../../src/db/client";
import {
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
  RenewalPlan,
  Video,
} from "../../src/db/schema/types";
import { REQUEST_EMAIL_COPY } from "../../src/emails/request-copy";
import { computeEndsAt } from "../../src/lib/licensing/ends-at";
import { LicenseSnapshotV1Schema } from "../../src/lib/licensing/snapshot";
import { PRICE_DECLINE_NOTICE_VERSION } from "../../src/lib/renewals/constants";
import {
  renewalChargeSlot,
  renewalSchedule,
} from "../../src/lib/renewals/schedule";
import { DAY_MS, HOUR_MS, MINUTE_MS } from "../../src/lib/time";
import { LAZY, WEBHOOK } from "../../src/server/auth/actor";
import { approveLicenseRequest } from "../../src/server/licensing/approve";
import { getLicenseAvailability } from "../../src/server/licensing/availability";
import { issueLicense } from "../../src/server/licensing/issue";
import { applyTransition } from "../../src/server/licensing/state-machine";
import { onWebhookEvent } from "../../src/server/payments/events";
import {
  applyPlanTransition,
  createRenewalPlan,
} from "../../src/server/renewals/plan";
import { flushAfter } from "../helpers/after";
import { approvingCreatorWithVideo } from "../helpers/approval-fixtures";
import { auditsOf } from "../helpers/connect-flow";
import { expectDbError, PG_ERROR } from "../helpers/db";
import {
  insertExclusiveTerm,
  insertLicense,
  insertLicenseRequest,
  insertNextTerm,
  insertRenewalChain,
  insertRenewalConsent,
  insertRenewalPlan,
  insertRenewalPriceProposal,
  insertRenewalRequest,
  insertRenewalReservation,
  RENEWAL_AMOUNTS,
  randomHex,
  requestRow,
} from "../helpers/factories";
import { AFTER_FAILED, recordStderr } from "../helpers/logs";
import { piEvent } from "../helpers/pi-events";
import { readLatestEmail } from "../helpers/read-latest-email";
import { authorize, offeringVideo, requested } from "../helpers/request-flow";
import { onlyLicense } from "../helpers/request-outcomes";
import type { ScriptedPayments } from "../helpers/scripted-payments";
import {
  finishScriptedTest,
  installScriptedPayments,
} from "../helpers/scripted-suite";

// P22b (07 D116, D117, D124, D133, D134, D138): migration 0005_renewals' CORE CHECKs, unique indexes and FKs on real
// rows; the renewal plan T5 creates for every first exclusive term (and never twice); the plan's and the renewal row's
// state machines; availability's checkout-only pending facts; the dev clock; the relations. The payments driver is the
// scripted double, so the race can run two T5s; each case has its own creator and video.

vi.mock("@/server/payments/registry", async (importOriginal) =>
  (await import("../helpers/scripted-suite")).scriptedRegistry(
    await importOriginal<typeof import("@/server/payments/registry")>(),
  ),
);

// after() runs at once: the approval's email and the creator transfer.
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

const ROUNDS = 10;
const CHECK = PG_ERROR.check;
const DOESNT_RENEW = REQUEST_EMAIL_COPY.doesntRenewAutomatically;

/** A fresh creator's video (payouts active), for rows inserted directly. */
async function freshVideo(): Promise<Pick<Video, "id" | "creatorId">> {
  return (await approvingCreatorWithVideo()).live;
}

/** A chain on a fresh video: an exclusive 1-year term running from now, and its plan. */
async function freshChain(
  term: Parameters<typeof insertRenewalChain>[1] = {},
  overrides: Parameters<typeof insertRenewalChain>[2] = {},
) {
  return insertRenewalChain(await freshVideo(), term, overrides);
}

const planRow = async (id: string): Promise<RenewalPlan> => {
  const [row] = await db
    .select()
    .from(renewalPlan)
    .where(eq(renewalPlan.id, id));
  if (!row) throw new Error("no plan");
  return row;
};

const plansStartedBy = (requestId: string) =>
  db
    .select()
    .from(renewalPlan)
    .where(eq(renewalPlan.firstLicenseRequestId, requestId));

const licenseRow = async (id: string): Promise<License> => {
  const [row] = await db.select().from(license).where(eq(license.id, id));
  if (!row) throw new Error("no license");
  return row;
};

describe("0005_renewals' CHECKs (07 D116, D133, D138)", () => {
  it("license_request_auto_renew_opt_in: only an exclusive request opts in, any exclusive length (07 D133)", async () => {
    const live = await freshVideo();
    await expectDbError(
      insertLicenseRequest(live, { termKey: "y1", autoRenewOptIn: true }),
      { code: CHECK, constraint: "license_request_auto_renew_opt_in" },
    );
    for (const termKey of ["d30", "m6", "y1"] as const) {
      await expect(
        insertLicenseRequest(live, {
          termKey,
          exclusive: true,
          exclusiveMultiplierBps: 30000,
          autoRenewOptIn: true,
        }),
      ).resolves.toMatchObject({ autoRenewOptIn: true });
    }
  });

  describe("license_request_origin_fields", () => {
    it.each<[string, (c: Chain) => Partial<LicenseRequest>]>([
      ["an auto row without renewal_plan_id", () => ({ renewalPlanId: null })],
      [
        "an auto row without renews_license_id",
        () => ({ renewsLicenseId: null }),
      ],
      [
        "a renewal row that isn't exclusive",
        () => ({ exclusive: false, exclusiveMultiplierBps: 10000 }),
      ],
      [
        "a renewal row awaiting approval",
        () => ({ status: "awaiting_approval" }),
      ],
    ])("refuses %s", async (_name, change) => {
      const chain = await freshChain();
      await expectDbError(
        insertRenewalRequest(chain, chain.license, change(chain)),
        { code: CHECK, constraint: "license_request_origin_fields" },
      );
    });

    it("refuses a checkout row with a plan, and a checkout row in renewal_pending", async () => {
      const chain = await freshChain();
      const live = {
        id: chain.request.videoId,
        creatorId: chain.request.creatorId,
      };
      await expectDbError(
        insertLicenseRequest(live, { renewalPlanId: chain.plan.id }),
        { code: CHECK, constraint: "license_request_origin_fields" },
      );
      await expectDbError(
        insertLicenseRequest(live, { status: "renewal_pending" }),
        { code: CHECK, constraint: "license_request_origin_fields" },
      );
    });

    it.each(["d30", "m6", "y1"] as const)(
      "takes an auto row in renewal_pending on a %s chain, and a manual row in approved",
      async (termKey) => {
        const chain = await freshChain({ termKey });
        await expect(
          insertRenewalRequest(chain, chain.license),
        ).resolves.toMatchObject({
          origin: "auto_renewal",
          status: "renewal_pending",
          termKey,
        });
        await expect(
          insertRenewalRequest(chain, chain.license, {
            origin: "manual_renewal",
            status: "approved",
          }),
        ).resolves.toMatchObject({
          origin: "manual_renewal",
          status: "approved",
        });
      },
    );
  });

  it("renewal_plan_amounts: total = price + fee, price ≥ CA$10, fee bps ≤ 5000, fee floor ≤ CA$100", async () => {
    for (const change of [
      { renewalAmountTotalCents: 519_751 },
      {
        renewalLicensePriceCents: 999,
        renewalPlatformFeeCents: 200,
        renewalAmountTotalCents: 1_199,
      },
      { renewalPlatformFeeBps: 5001 },
      { renewalPlatformFeeMinCents: 10_001 },
    ]) {
      const first = await insertExclusiveTerm(await freshVideo());
      await expectDbError(
        insertRenewalPlan(first.request, first.license, change),
        {
          code: CHECK,
          constraint: "renewal_plan_amounts",
        },
      );
    }
    await expect(freshChain()).resolves.toMatchObject({
      plan: {
        renewalLicensePriceCents: 472_500,
        renewalPlatformFeeCents: 47_250,
        renewalAmountTotalCents: 519_750,
      },
    });
  });

  it("renewal_plan_off_reason: no reason while auto-renewal is on", async () => {
    const first = await insertExclusiveTerm(await freshVideo());
    await expectDbError(
      insertRenewalPlan(first.request, first.license, {
        autoRenew: true,
        autoRenewOffReason: "buyer_turned_off",
      }),
      { code: CHECK, constraint: "renewal_plan_off_reason" },
    );
    await expect(
      freshChain(
        {},
        { autoRenew: false, autoRenewOffReason: "buyer_turned_off" },
      ),
    ).resolves.toBeTruthy();
  });

  it("renewal_plan_card_fields: a saved card needs its customer", async () => {
    const first = await insertExclusiveTerm(await freshVideo());
    await expectDbError(
      insertRenewalPlan(first.request, first.license, {
        stripePaymentMethodId: "pm_fake_card",
      }),
      { code: CHECK, constraint: "renewal_plan_card_fields" },
    );
  });

  it("renewal_consent_target and _text_version", async () => {
    const chain = await freshChain();
    await expectDbError(insertRenewalConsent(), {
      code: CHECK,
      constraint: "renewal_consent_target",
    });
    await expectDbError(
      insertRenewalConsent({ renewalPlanId: chain.plan.id, textVersion: "v1" }),
      { code: CHECK, constraint: "renewal_consent_text_version" },
    );
    for (const textVersion of ["renewal-v1", PRICE_DECLINE_NOTICE_VERSION]) {
      await expect(
        insertRenewalConsent({ renewalPlanId: chain.plan.id, textVersion }),
      ).resolves.toMatchObject({ textVersion });
    }
    await expect(
      insertRenewalConsent({ licenseRequestId: chain.request.id }),
    ).resolves.toBeTruthy();
  });

  it("renewal_price_proposal_amounts, _direction and _window (07 D138)", async () => {
    const chain = await freshChain();
    const propose = (
      change: Parameters<typeof insertRenewalPriceProposal>[2],
    ) => insertRenewalPriceProposal(chain.plan, chain.license.id, change);
    const refused = [
      [{ newAmountTotalCents: 571_726 }, "renewal_price_proposal_amounts"],
      [
        {
          newLicensePriceCents: 999,
          newPlatformFeeCents: 200,
          newAmountTotalCents: 1_199,
          direction: "decrease",
        },
        "renewal_price_proposal_amounts",
      ],
      [
        {
          newLicensePriceCents: 472_500,
          newPlatformFeeCents: 47_250,
          newAmountTotalCents: 519_750,
        },
        "renewal_price_proposal_direction",
      ],
      [
        {
          newLicensePriceCents: 400_000,
          newPlatformFeeCents: 40_000,
          newAmountTotalCents: 440_000,
        },
        "renewal_price_proposal_direction",
      ],
      [{ windowStartsAt: null }, "renewal_price_proposal_window"],
      [
        { status: "expired", windowStartsAt: null },
        "renewal_price_proposal_window",
      ],
      [
        {
          respondBy: new Date("2027-01-01T00:00:00Z"),
          windowStartsAt: new Date("2027-01-01T00:00:00Z"),
        },
        "renewal_price_proposal_window",
      ],
    ] as const;
    for (const [change, constraint] of refused) {
      await expectDbError(propose(change), { code: CHECK, constraint });
    }
    const pending = await propose({});
    expect(pending).toMatchObject({
      status: "pending",
      newLicensePriceCents: 519_750,
      newPlatformFeeCents: 51_975,
      newAmountTotalCents: 571_725,
    });
    await db
      .update(renewalPriceProposal)
      .set({ status: "expired" })
      .where(eq(renewalPriceProposal.id, pending.id));
  });

  it("renewal_reservation_window, _amounts and _converted_fields", async () => {
    const chain = await freshChain({
      startsAt: new Date(Date.now() - 400 * DAY_MS),
      endsAt: new Date(Date.now() - DAY_MS),
    });
    const ended = chain.license;
    if (!ended.endsAt) throw new Error("no end");
    const refused = [
      [{ endsAt: ended.endsAt }, "renewal_reservation_window"],
      [{ amountTotalCents: 1 }, "renewal_reservation_amounts"],
      [{ status: "converted" }, "renewal_reservation_converted_fields"],
      [
        { convertedLicenseRequestId: chain.request.id },
        "renewal_reservation_converted_fields",
      ],
    ] as const;
    for (const [change, constraint] of refused) {
      await expectDbError(insertRenewalReservation(chain.plan, ended, change), {
        code: CHECK,
        constraint,
      });
    }
    await expect(
      insertRenewalReservation(chain.plan, ended),
    ).resolves.toMatchObject({
      status: "active",
    });
  });

  it("email_log_entity_type takes the three renewal entities, nothing else", async () => {
    const insertEmail = (entityType: string) =>
      db.insert(emailLog).values({
        template: "renewal-reminder",
        recipientHash: randomHex(32),
        subject: "Renewal",
        entityType,
        entityId: randomHex(8),
        idempotencyKey: `renewal-reminder/${randomHex(8)}`,
        provider: "console",
      });
    for (const entityType of [
      "renewal_plan",
      "renewal_price_proposal",
      "renewal_reservation",
    ]) {
      await expect(insertEmail(entityType)).resolves.toBeTruthy();
    }
    await expectDbError(insertEmail("renewal"), {
      code: CHECK,
      constraint: "email_log_entity_type",
    });
  });
});

type Chain = Awaited<ReturnType<typeof freshChain>>;

describe("0005_renewals' unique indexes and FKs (I38)", () => {
  it("one open renewal row per term; a canceled one beside it is fine", async () => {
    const chain = await freshChain();
    await insertRenewalRequest(chain, chain.license, {
      status: "renewal_canceled",
      renewalClosedAt: new Date(),
      statusReason: "auto_renew_off",
    });
    await insertRenewalRequest(chain, chain.license);
    await expectDbError(insertRenewalRequest(chain, chain.license), {
      code: PG_ERROR.unique,
      constraint: "license_request_open_renewal_uidx",
    });
  });

  it("one active reservation per video", async () => {
    const chain = await freshChain({
      startsAt: new Date(Date.now() - 400 * DAY_MS),
      endsAt: new Date(Date.now() - DAY_MS),
    });
    await insertRenewalReservation(chain.plan, chain.license);
    await expectDbError(insertRenewalReservation(chain.plan, chain.license), {
      code: PG_ERROR.unique,
      constraint: "renewal_reservation_video_active_uidx",
    });
  });

  it("one open proposal per plan, an unanswered (expired) one included; a superseded one beside it is fine", async () => {
    const chain = await freshChain();
    const open = await insertRenewalPriceProposal(
      chain.plan,
      chain.license.id,
      {
        status: "expired",
      },
    );
    await expectDbError(
      insertRenewalPriceProposal(chain.plan, chain.license.id),
      { code: PG_ERROR.unique, constraint: "renewal_price_proposal_open_uidx" },
    );
    await db
      .update(renewalPriceProposal)
      .set({ status: "superseded" })
      .where(eq(renewalPriceProposal.id, open.id));
    await expect(
      insertRenewalPriceProposal(chain.plan, chain.license.id, {
        status: "expired",
      }),
    ).resolves.toBeTruthy();
  });

  it("one plan per first request, and a term is current in one plan", async () => {
    const chain = await freshChain();
    const other = await insertExclusiveTerm(await freshVideo());
    await expectDbError(insertRenewalPlan(chain.request, other.license), {
      code: PG_ERROR.unique,
      constraint: "renewal_plan_first_request_uidx",
    });
    await expectDbError(insertRenewalPlan(other.request, chain.license), {
      code: PG_ERROR.unique,
      constraint: "renewal_plan_current_license_uidx",
    });
  });

  it("restricts deleting a license or a request a plan names (23001 on Postgres 18)", async () => {
    const chain = await freshChain();
    await expectDbError(
      db.delete(license).where(eq(license.id, chain.license.id)),
      { code: PG_ERROR.restrict },
    );
    // A plan whose first request has no license of its own, so the plan's FK is the one that fires.
    const live = {
      id: chain.request.videoId,
      creatorId: chain.request.creatorId,
    };
    const loneRequest = await insertLicenseRequest(live, {
      status: "approved",
      exclusive: true,
      exclusiveMultiplierBps: 30000,
      termKey: "y1",
    });
    const other = await insertExclusiveTerm(await freshVideo());
    await db.insert(renewalPlan).values({
      creatorId: chain.request.creatorId,
      videoId: chain.request.videoId,
      firstLicenseRequestId: loneRequest.id,
      currentLicenseId: other.license.id,
      currency: "cad",
      buyerEmail: loneRequest.buyerEmail,
      renewalLicensePriceCents: RENEWAL_AMOUNTS.licensePriceCents,
      renewalPlatformFeeCents: RENEWAL_AMOUNTS.platformFeeCents,
      renewalAmountTotalCents: RENEWAL_AMOUNTS.amountTotalCents,
      renewalPlatformFeeBps: 1000,
      renewalPlatformFeeMinCents: 200,
    });
    await expectDbError(
      db.delete(licenseRequest).where(eq(licenseRequest.id, loneRequest.id)),
      {
        code: PG_ERROR.restrict,
        constraint:
          "renewal_plan_first_license_request_id_license_request_id_fk",
      },
    );
  });
});

/** T1 and T2 for an exclusive request on a creator who offers them, then the creator's Approve. */
async function approvedExclusive(
  change: Record<string, unknown>,
): Promise<{ row: LicenseRequest; issued: License }> {
  const owner = await offeringVideo();
  const row = await requested(owner.live.id, {
    buyerEmail: `buyer-${randomHex(4)}@example.com`,
    ...change,
  });
  await authorize(row.id);
  const result = await approveLicenseRequest(row.id, owner.actor);
  expect(result.ok).toBe(true);
  return { row, issued: await onlyLicense(row.id) };
}

describe("T5 starts a renewal chain for every first exclusive term (07 D133)", () => {
  it("1 year: one active plan, auto-renewal off, at CA$5,197.50 with its fee snapshot; the license links it; license-approved says it doesn't renew", async () => {
    const since = Date.now();
    const { row, issued } = await approvedExclusive({
      exclusive: true,
      expectedTotalCents: 519750,
    });
    const plans = await plansStartedBy(row.id);
    expect(plans).toHaveLength(1);
    const [plan] = plans;
    expect(plan).toMatchObject({
      status: "active",
      autoRenew: false,
      autoRenewOffReason: null,
      autoRenewChangedAt: null,
      renewalLicensePriceCents: 472_500,
      renewalPlatformFeeCents: 47_250,
      renewalAmountTotalCents: 519_750,
      renewalPlatformFeeBps: 1000,
      renewalPlatformFeeMinCents: 200,
      currency: "cad",
      buyerEmail: row.buyerEmail,
      firstLicenseRequestId: row.id,
      currentLicenseId: issued.id,
      stripeCustomerId: null,
      stripePaymentMethodId: null,
      endedAt: null,
    });
    expect(issued.renewalPlanId).toBe(plan?.id);
    expect((await requestRow(row.id)).renewalPlanId).toBeNull();
    const audits = await auditsOf(plan?.id ?? "", "renewal_plan.created");
    expect(audits).toEqual([
      {
        data: {
          licenseId: issued.id,
          autoRenew: false,
          renewalAmountTotalCents: 519_750,
        },
        actorType: "creator",
      },
    ]);
    expect(JSON.stringify(audits)).not.toContain("@");
    await flushAfter();
    const sent = await readLatestEmail({
      to: row.buyerEmail,
      template: "license-approved",
      since,
    });
    expect(sent.text).toContain(DOESNT_RENEW);
  });

  it.each([
    ["d30", 259875, 236_250, 23_625],
    ["m6", 389813, 354_375, 35_438],
  ] as const)(
    "%s: its own plan, priced from its own request, and the same email line",
    async (termKey, total, price, fee) => {
      const since = Date.now();
      const { row, issued } = await approvedExclusive({
        exclusive: true,
        termKey,
        expectedTotalCents: total,
      });
      const plans = await plansStartedBy(row.id);
      expect(plans).toEqual([
        expect.objectContaining({
          status: "active",
          autoRenew: false,
          renewalLicensePriceCents: price,
          renewalPlatformFeeCents: fee,
          renewalAmountTotalCents: total,
          currentLicenseId: issued.id,
        }),
      ]);
      expect(issued.renewalPlanId).toBe(plans[0]?.id);
      await flushAfter();
      const sent = await readLatestEmail({
        to: row.buyerEmail,
        template: "license-approved",
        since,
      });
      expect(sent.text).toContain(DOESNT_RENEW);
    },
  );

  it.each([
    ["y1", 173250],
    ["perpetual", 259875],
  ] as const)(
    "a standard %s license starts no chain",
    async (termKey, total) => {
      const since = Date.now();
      const { row, issued } = await approvedExclusive({
        termKey,
        expectedTotalCents: total,
      });
      expect(await plansStartedBy(row.id)).toEqual([]);
      expect(issued.renewalPlanId).toBeNull();
      await flushAfter();
      const sent = await readLatestEmail({
        to: row.buyerEmail,
        template: "license-approved",
        since,
      });
      expect(sent.text).not.toContain(DOESNT_RENEW);
    },
  );

  it("refuses an opted-in request without its saved card: never auto-renewal on with no card (I36; P22c)", async () => {
    const first = await insertExclusiveTerm(await freshVideo());
    await db
      .update(licenseRequest)
      .set({ autoRenewOptIn: true })
      .where(eq(licenseRequest.id, first.request.id));
    await expect(
      db.transaction((tx) =>
        createRenewalPlan(tx, first.license.id, { actor: LAZY }),
      ),
    ).rejects.toThrow("saved card is missing");
    expect(await plansStartedBy(first.request.id)).toEqual([]);
  });
});

describe("one plan per chain (07 D116)", () => {
  it("T5 called again finds the plan its first run made: one license, one plan, one audit", async () => {
    const { row, issued } = await approvedExclusive({
      exclusive: true,
      expectedTotalCents: 519750,
    });
    const again = await db.transaction((tx) =>
      issueLicense(tx, row.id, new Date(), { actor: LAZY }),
    );
    expect(again.licenseId).toBe(issued.id);
    const plans = await plansStartedBy(row.id);
    expect(plans).toHaveLength(1);
    expect(
      await auditsOf(plans[0]?.id ?? "", "renewal_plan.created"),
    ).toHaveLength(1);
  });

  it(`approve and payment_intent.succeeded at once, ${ROUNDS} rounds: one license and one plan each`, async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const owner = await offeringVideo();
      const row = await requested(owner.live.id, {
        exclusive: true,
        expectedTotalCents: 519750,
        buyerEmail: `buyer-${randomHex(4)}@example.com`,
      });
      await authorize(row.id);
      scripted.script({ getAuthorization: { status: "succeeded" } });
      await Promise.all([
        approveLicenseRequest(row.id, owner.actor),
        onWebhookEvent(piEvent("payment_intent.succeeded", row.id), "cad"),
      ]);
      scripted.script({ getAuthorization: undefined });
      const issued = await onlyLicense(row.id);
      const plans = await plansStartedBy(row.id);
      expect(plans).toHaveLength(1);
      expect(issued.renewalPlanId).toBe(plans[0]?.id);
      await flushAfter();
    }
  });
});

describe("applyPlanTransition (07 D117; 03 §5.6)", () => {
  it.each([
    ["term_renewed", "active", "active"],
    ["reservation_started", "active", "reserved"],
    ["ended_without_renewal", "active", "ended"],
    ["revoked", "active", "ended"],
    ["reservation_converted", "reserved", "active"],
    ["reservation_expired", "reserved", "ended"],
    ["revoked", "reserved", "ended"],
  ] as const)("%s from %s → %s", async (event, from, to) => {
    const chain = await freshChain({}, { status: from });
    const { license: next } = await insertNextTerm(chain, chain.license);
    const needsTerm =
      event === "term_renewed" || event === "reservation_converted";
    const result = await db.transaction((tx) =>
      applyPlanTransition(
        tx,
        chain.plan.id,
        event,
        needsTerm ? { currentLicenseId: next.id } : {},
        LAZY,
      ),
    );
    expect(result).toEqual({ changed: true, from, to });
    const plan = await planRow(chain.plan.id);
    expect(plan.status).toBe(to);
    expect(plan.endedAt !== null).toBe(to === "ended");
    if (needsTerm) expect(plan.currentLicenseId).toBe(next.id);
  });

  it("writes nothing for an event its status doesn't take", async () => {
    const chain = await freshChain();
    const before = await planRow(chain.plan.id);
    expect(
      await db.transaction((tx) =>
        applyPlanTransition(
          tx,
          chain.plan.id,
          "reservation_converted",
          { currentLicenseId: chain.license.id },
          LAZY,
        ),
      ),
    ).toEqual({ changed: false, from: "active", to: "active" });
    expect(await planRow(chain.plan.id)).toEqual(before);
    const ended = await freshChain(
      {},
      { status: "ended", endedAt: new Date() },
    );
    for (const event of ["revoked", "ended_without_renewal"] as const) {
      expect(
        await db.transaction((tx) =>
          applyPlanTransition(tx, ended.plan.id, event, {}, LAZY),
        ),
      ).toEqual({ changed: false, from: "ended", to: "ended" });
    }
  });

  it("term_renewed needs the new term, and the same term again is a no-op", async () => {
    const chain = await freshChain();
    await expect(
      db.transaction((tx) =>
        applyPlanTransition(tx, chain.plan.id, "term_renewed", {}, LAZY),
      ),
    ).rejects.toThrow("needs currentLicenseId");
    expect(
      await db.transaction((tx) =>
        applyPlanTransition(
          tx,
          chain.plan.id,
          "term_renewed",
          { currentLicenseId: chain.license.id },
          LAZY,
        ),
      ),
    ).toEqual({ changed: false, from: "active", to: "active" });
  });

  it("audits renewal_plan.auto_renew_off with its reason when the patch turns it off, never an email", async () => {
    const chain = await freshChain({}, { autoRenew: true });
    const { license: next } = await insertNextTerm(chain, chain.license);
    await db.transaction((tx) =>
      applyPlanTransition(
        tx,
        chain.plan.id,
        "term_renewed",
        {
          currentLicenseId: next.id,
          autoRenew: false,
          autoRenewOffReason: "buyer_turned_off",
          autoRenewChangedAt: new Date(),
        },
        LAZY,
      ),
    );
    expect(await planRow(chain.plan.id)).toMatchObject({
      autoRenew: false,
      autoRenewOffReason: "buyer_turned_off",
    });
    expect(
      await auditsOf(chain.plan.id, "renewal_plan.auto_renew_off"),
    ).toEqual([
      {
        data: { reason: "buyer_turned_off", source: "lazy" },
        actorType: "system",
      },
    ]);
  });

  it("two revokes at once: one changes the plan, one renewal_plan.ended", async () => {
    const chain = await freshChain();
    const results = await Promise.all(
      [0, 1].map(() =>
        db.transaction((tx) =>
          applyPlanTransition(tx, chain.plan.id, "revoked", {}, LAZY),
        ),
      ),
    );
    expect(results.filter((r) => r.changed)).toHaveLength(1);
    expect(await auditsOf(chain.plan.id, "renewal_plan.ended")).toHaveLength(1);
  });
});

describe("applyTransition on a renewal row (07 D117; 03 T16–T19)", () => {
  it("renewal_canceled with renewal_closed_at and a cancel reason, once; anything else throws; captured is ignored", async () => {
    const chain = await freshChain();
    const row = await insertRenewalRequest(chain, chain.license);
    const cancel = (patch: Parameters<typeof applyTransition>[3]) =>
      db.transaction((tx) =>
        applyTransition(tx, row.id, "renewal_canceled", patch, LAZY),
      );
    await expect(cancel({ statusReason: "auto_renew_off" })).rejects.toThrow(
      "renewalClosedAt",
    );
    await expect(
      cancel({ renewalClosedAt: new Date(), statusReason: "creator" }),
    ).rejects.toThrow("renewal cancel reason");
    const captured = await db.transaction((tx) =>
      applyTransition(tx, row.id, "captured", { approvedAt: new Date() }, LAZY),
    );
    expect(captured.changed).toBe(false);
    const done = await cancel({
      renewalClosedAt: new Date(),
      statusReason: "auto_renew_off",
    });
    expect(done).toMatchObject({
      changed: true,
      from: "renewal_pending",
      to: "renewal_canceled",
    });
    expect(done.row.renewalClosedAt).toBeInstanceOf(Date);
    const again = await cancel({
      renewalClosedAt: new Date(),
      statusReason: "auto_renew_off",
    });
    expect(again.changed).toBe(false);
  });

  it("renewal_failed takes a failure reason", async () => {
    const chain = await freshChain();
    const row = await insertRenewalRequest(chain, chain.license);
    await expect(
      db.transaction((tx) =>
        applyTransition(
          tx,
          row.id,
          "renewal_failed",
          { renewalClosedAt: new Date(), statusReason: "auto_renew_off" },
          LAZY,
        ),
      ),
    ).rejects.toThrow("renewal failure reason");
    const failed = await db.transaction((tx) =>
      applyTransition(
        tx,
        row.id,
        "renewal_failed",
        { renewalClosedAt: new Date(), statusReason: "payment_failed" },
        WEBHOOK,
      ),
    );
    expect(failed.to).toBe("renewal_failed");
  });
});

describe("availability: renewal rows never hold the video (07 D110)", () => {
  it("an open auto row leaves the video exclusive_active until the term ends; an upcoming term extends it", async () => {
    const chain = await freshChain();
    await insertRenewalRequest(chain, chain.license, {
      expiresAt: new Date(Date.now() + 400 * DAY_MS),
      checkoutExpiresAt: new Date(Date.now() + 400 * DAY_MS),
      checkoutHoldUntil: new Date(Date.now() + 400 * DAY_MS),
    });
    const videoId = chain.request.videoId;
    const before = await getLicenseAvailability(db, videoId);
    expect(before.state).toBe("exclusive_active");
    expect(before.until).toEqual(chain.license.endsAt);
    const { license: next } = await insertNextTerm(chain, chain.license);
    const after = await getLicenseAvailability(db, videoId);
    expect(after.state).toBe("exclusive_active");
    expect(after.until).toEqual(next.endsAt);
  });
});

describe("the dev clock (scripts/lib/shift-license.ts; 07 D124, D134)", () => {
  /** A chain with an open auto row on its term, a pending proposal and a d30 reminder, plus an unrelated request-new. */
  async function chainWithEverything() {
    const startsAt = new Date(Date.now() - 300 * DAY_MS);
    const chain = await freshChain({
      startsAt,
      endsAt: computeEndsAt(startsAt, "y1") ?? undefined,
    });
    const row = await insertRenewalRequest(chain, chain.license);
    const proposal = await insertRenewalPriceProposal(
      chain.plan,
      chain.license.id,
    );
    const reminderSent = new Date(Date.now() - 2 * DAY_MS);
    const mail = (template: string, entityId: string) =>
      db
        .insert(emailLog)
        .values({
          template,
          recipientHash: randomHex(32),
          subject: "x",
          entityType: "license",
          entityId,
          idempotencyKey: `${template}/${entityId}/${randomHex(4)}`,
          provider: "console",
          status: "sent",
          sentAt: reminderSent,
          createdAt: reminderSent,
        })
        .returning({ id: emailLog.id });
    const [reminder] = await mail("renewal-reminder", chain.license.id);
    const [other] = await mail("request-new", chain.license.id);
    return { chain, row, proposal, reminder, other, reminderSent };
  }

  const emailRow = async (id: string | undefined) => {
    const [row] = await db
      .select()
      .from(emailLog)
      .where(eq(emailLog.id, id ?? ""));
    return row;
  };

  it("--ends-in 46d moves the term, the open auto row to its new charge slot, the proposal and the notice, and nothing else", async () => {
    const { chain, row, proposal, reminder, other, reminderSent } =
      await chainWithEverything();
    const before = await licenseRow(chain.license.id);
    const result = await shiftLicense(db, {
      licenseId: chain.license.id,
      endsInMs: 46 * DAY_MS,
      appEnv: "test",
    });
    const after = await licenseRow(chain.license.id);
    if (!after.endsAt || !before.endsAt) throw new Error("no end");
    expect(
      Math.abs(after.endsAt.getTime() - (Date.now() + 46 * DAY_MS)),
    ).toBeLessThan(5_000);
    expect(after.startsAt.getTime() - before.startsAt.getTime()).toBe(
      result.shiftedMs,
    );
    expect(after.endsAt.getTime() - before.endsAt.getTime()).toBe(
      result.shiftedMs,
    );
    const snap = LicenseSnapshotV1Schema.parse(after.snapshot);
    expect(snap.startsAt).toBe(after.startsAt.toISOString());
    expect(snap.endsAt).toBe(after.endsAt.toISOString());
    const moved = await requestRow(row.id);
    const schedule = renewalSchedule({
      startsAt: after.startsAt,
      endsAt: after.endsAt,
      termKey: "y1",
    });
    expect(moved.renewalDueAt).toEqual(schedule.dueAt);
    expect(moved.renewalDueAt).toEqual(renewalChargeSlot(after.endsAt));
    expect(moved.renewalNextAttemptAt).toEqual(schedule.dueAt);
    expect(moved.expiresAt).toEqual(after.endsAt);
    expect(moved.checkoutExpiresAt).toEqual(after.endsAt);
    expect(moved.checkoutHoldUntil).toEqual(after.endsAt);
    const [p] = await db
      .select()
      .from(renewalPriceProposal)
      .where(eq(renewalPriceProposal.id, proposal.id));
    expect(p?.respondBy?.getTime()).toBe(
      (proposal.respondBy?.getTime() ?? 0) + result.shiftedMs,
    );
    expect((await emailRow(reminder?.id))?.sentAt?.getTime()).toBe(
      reminderSent.getTime() + result.shiftedMs,
    );
    expect((await emailRow(other?.id))?.sentAt).toEqual(reminderSent);
    expect(result).toEqual({
      licenseId: chain.license.id,
      shiftedMs: result.shiftedMs,
      licenses: 1,
      renewalRows: 1,
      proposals: 1,
      reservations: 0,
      emails: 1,
    });
  });

  it("--ends-in 3h: the charge is due now and the cutoff is still ahead (Run C's charge step)", async () => {
    const { chain, row } = await chainWithEverything();
    await shiftLicense(db, {
      licenseId: chain.license.id,
      endsInMs: 3 * HOUR_MS,
      appEnv: "test",
    });
    const moved = await requestRow(row.id);
    const now = Date.now();
    expect(moved.renewalDueAt?.getTime()).toBeLessThanOrEqual(now);
    expect(now).toBeLessThan(
      (moved.expiresAt?.getTime() ?? 0) - 30 * MINUTE_MS,
    );
  });

  it("moves an unanswered (expired, open) proposal too", async () => {
    const chain = await freshChain();
    const proposal = await insertRenewalPriceProposal(
      chain.plan,
      chain.license.id,
      {
        status: "expired",
      },
    );
    const result = await shiftLicense(db, {
      licenseId: chain.license.id,
      endsInMs: 10 * DAY_MS,
      appEnv: "test",
    });
    expect(result.proposals).toBe(1);
    const [p] = await db
      .select({ windowStartsAt: renewalPriceProposal.windowStartsAt })
      .from(renewalPriceProposal)
      .where(eq(renewalPriceProposal.id, proposal.id));
    expect(p?.windowStartsAt?.getTime()).toBe(
      (proposal.windowStartsAt?.getTime() ?? 0) + result.shiftedMs,
    );
  });

  it("an ended term's active reservation follows it: starts at the term's end, 30 days long", async () => {
    const chain = await freshChain({
      startsAt: new Date(Date.now() - 400 * DAY_MS),
      endsAt: new Date(Date.now() - 2 * DAY_MS),
    });
    const reservation = await insertRenewalReservation(
      chain.plan,
      chain.license,
    );
    await shiftLicense(db, {
      licenseId: chain.license.id,
      endsInMs: -1 * DAY_MS,
      appEnv: "test",
    });
    const after = await licenseRow(chain.license.id);
    const [r] = await db
      .select()
      .from(renewalReservation)
      .where(eq(renewalReservation.id, reservation.id));
    expect(r?.startsAt).toEqual(after.endsAt);
    expect(r?.endsAt.getTime()).toBe(
      (after.endsAt?.getTime() ?? 0) + 30 * DAY_MS,
    );
  });

  it("a paid upcoming term moves with its chain and stays contiguous (I39), whichever term is named", async () => {
    const chain = await freshChain();
    const { license: l2 } = await insertNextTerm(chain, chain.license);
    for (const named of [chain.license.id, l2.id]) {
      const result = await shiftLicense(db, {
        licenseId: named,
        endsInMs: 20 * DAY_MS,
        appEnv: "test",
      });
      expect(result.licenses).toBe(2);
      const [first, second] = [
        await licenseRow(chain.license.id),
        await licenseRow(l2.id),
      ];
      expect(second.startsAt).toEqual(first.endsAt);
    }
  });

  it.each(["production", "preview", undefined])(
    "refuses APP_ENV %s and changes nothing",
    async (appEnv) => {
      const chain = await freshChain();
      const before = await licenseRow(chain.license.id);
      await expect(
        shiftLicense(db, {
          licenseId: chain.license.id,
          endsInMs: DAY_MS,
          appEnv,
        }),
      ).rejects.toThrow("refusing to run");
      expect(await licenseRow(chain.license.id)).toEqual(before);
    },
  );

  it("refuses a perpetual license and an unknown id", async () => {
    const live = await freshVideo();
    const request = await insertLicenseRequest(live, {
      status: "approved",
      termKey: "perpetual",
    });
    const perpetual = await insertLicense(request, { endsAt: null });
    await expect(
      shiftLicense(db, {
        licenseId: perpetual.id,
        endsInMs: DAY_MS,
        appEnv: "test",
      }),
    ).rejects.toThrow("perpetual");
    await expect(
      shiftLicense(db, {
        licenseId: "00000000-0000-4000-8000-00000000dead",
        endsInMs: DAY_MS,
        appEnv: "test",
      }),
    ).rejects.toThrow("no license");
  });
});

describe("relations (03 §4)", () => {
  it("loads a plan with its current license, first request and terms", async () => {
    const chain = await freshChain();
    const found = await db.query.renewalPlan.findFirst({
      where: eq(renewalPlan.id, chain.plan.id),
      with: { currentLicense: true, firstRequest: true, terms: true },
    });
    expect(found?.currentLicense.id).toBe(chain.license.id);
    expect(found?.firstRequest.id).toBe(chain.request.id);
    expect(found?.terms.map((t) => t.id)).toEqual([chain.license.id]);
    const request = await db.query.licenseRequest.findFirst({
      where: eq(licenseRequest.id, chain.request.id),
      with: { license: true, startedPlan: true },
    });
    expect(request?.license.id).toBe(chain.license.id);
    expect(request?.startedPlan.id).toBe(chain.plan.id);
  });
});
