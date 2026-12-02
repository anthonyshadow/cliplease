import { randomBytes, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shiftLicense } from "../../scripts/lib/shift-license";
import { db } from "../../src/db/client";
import {
  creatorProfile,
  emailLog,
  license,
  licenseRequest,
  renewalPlan,
  renewalPriceProposal,
  video,
} from "../../src/db/schema";
import type {
  License,
  LicenseRequest,
  RenewalPlan,
} from "../../src/db/schema/types";
import { LicenseSnapshotV1Schema } from "../../src/lib/licensing/snapshot";
import { isPaymentNeeded } from "../../src/lib/renewals/charge-rules";
import { renewalChargeSlot } from "../../src/lib/renewals/schedule";
import { DAY_MS, HOUR_MS, MINUTE_MS } from "../../src/lib/time";
import { RENEWALS, toBuyerActor, WEBHOOK } from "../../src/server/auth/actor";
import { getAuthorization } from "../../src/server/payments";
import type {
  Authorization,
  PaymentsEvent,
} from "../../src/server/payments/driver";
import { onWebhookEvent } from "../../src/server/payments/events";
import { applyPaymentMethodUpdate } from "../../src/server/renewals/card";
import {
  attemptDueRenewalCharges,
  attemptRenewalCharge,
  failOverdueRenewals,
} from "../../src/server/renewals/charge";
import {
  reconcileRenewalCheckoutReturn,
  startRenewalCheckout,
} from "../../src/server/renewals/checkout";
import { claimRenewalAction } from "../../src/server/renewals/claim";
import { runRenewalCron } from "../../src/server/renewals/cron";
import { openDueRenewals } from "../../src/server/renewals/lock";
import { markRenewalPaid } from "../../src/server/renewals/paid";
import { flushAfter } from "../helpers/after";
import { approvingCreatorWithVideo } from "../helpers/approval-fixtures";
import { resetDb } from "../helpers/db";
import {
  insertRenewalChain,
  insertRenewalConsent,
  insertRenewalPriceProposal,
  planRow,
  requestRow,
  saveFakeCard,
} from "../helpers/factories";
import { AFTER_FAILED, recordStderr } from "../helpers/logs";
import { piEvent } from "../helpers/pi-events";
import { readLatestEmail } from "../helpers/read-latest-email";
import {
  auditActionsOn,
  emailKeysStartingWith,
  licensesOf,
  movementsOf,
} from "../helpers/request-outcomes";
import type { ScriptedPayments } from "../helpers/scripted-payments";
import {
  finishScriptedTest,
  installScriptedPayments,
} from "../helpers/scripted-suite";
import { trackTransactions } from "../helpers/tx-depth";

// The renewal charge (P22e; 03 T16–T20; 07 D116, D120, D134–D136; J13.10–J13.14, J13.22, J13.24) against the test
// database on the scripted fake driver: the off-session charge and its new term, the creator transfer, the guards, a
// soft decline, a needed buyer and the recovery Checkout, the deadline, late and second payments, and the webhook's
// renewal branch. Every renewal call is checked to run outside any db.transaction (tx-depth.ts). Times are offsets from
// now; the dev clock's shift moves a chain between slots, never a sleep.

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
  trackTransactions();
  recordStderr(AFTER_FAILED);
});
afterEach(async () => {
  // 07 D24, D120: no payments call ever runs inside db.transaction.
  const inside = scripted.renewalCalls().filter((c) => c.txDepth !== 0);
  await finishScriptedTest();
  expect(inside).toEqual([]);
});

type TermKey = "d30" | "y1";
const TERM_MS: Record<TermKey, number> = { y1: 365 * DAY_MS, d30: 30 * DAY_MS };

type Due = {
  request: LicenseRequest;
  license: License;
  plan: RenewalPlan;
  /** The open auto_renewal row, as P22d's lock wrote it. */
  row: LicenseRequest;
};

/**
 * A chain whose current term ends `endsIn` from now (3 h: the charge is due and the cutoff 2.5 h away), with
 * auto-renewal on, the fake's saved card and its consent; its open auto_renewal row from P22d's real lock (a real
 * buyer key, the locked price); and, unless `reminder` is false, a sent d7 reminder 8 days before the charge slot so
 * the notice guard passes (07 D135).
 */
async function dueChain(
  o: { endsIn?: number; termKey?: TermKey; reminder?: boolean } = {},
): Promise<Due> {
  const termKey = o.termKey ?? "y1";
  const endsAt = new Date(Date.now() + (o.endsIn ?? 3 * HOUR_MS));
  const startsAt = new Date(endsAt.getTime() - TERM_MS[termKey]);
  const { live } = await approvingCreatorWithVideo();
  const c = await insertRenewalChain(
    live,
    { termKey, startsAt, endsAt },
    { autoRenew: true },
  );
  await saveFakeCard(c);
  await insertRenewalConsent({
    renewalPlanId: c.plan.id,
    licenseRequestId: c.request.id,
  });
  await openDueRenewals({ limit: 1, planId: c.plan.id });
  const row = await renewalRowOf(c.license.id);
  if (o.reminder ?? true) {
    const slot = renewalChargeSlot(endsAt);
    await sentReminder(c.license.id, new Date(slot.getTime() - 8 * DAY_MS));
  }
  return { ...c, plan: await planRow(c.plan.id), row };
}

/** Term `licenseId`'s one renewal row. */
async function renewalRowOf(licenseId: string): Promise<LicenseRequest> {
  const rows = await db
    .select()
    .from(licenseRequest)
    .where(eq(licenseRequest.renewsLicenseId, licenseId));
  expect(rows).toHaveLength(1);
  const [row] = rows;
  if (!row) throw new Error("no renewal row");
  return row;
}

/** A sent renewal-reminder for term `licenseId` at `sentAt` (what the notice guard reads). */
async function sentReminder(licenseId: string, sentAt: Date): Promise<void> {
  await db.insert(emailLog).values({
    template: "renewal-reminder",
    recipientHash: randomBytes(32).toString("hex"),
    subject: "Renewal reminder",
    entityType: "license",
    entityId: licenseId,
    idempotencyKey: `renewal-reminder/${licenseId}/test-${randomUUID()}`,
    provider: "console",
    status: "sent",
    sentAt,
    createdAt: sentAt,
  });
}

/** The term a renewal row issued, or undefined. */
const issuedBy = async (requestId: string): Promise<License | undefined> =>
  (await licensesOf(requestId))[0];

const chargeKeys = () =>
  scripted.renewalCalls("chargeRenewal").map((c) => c.key);

/** The fake's buyer: the chain's email as a signed-in buyer. */
const buyerOf = (d: Due) =>
  toBuyerActor({ id: `user-${d.request.id}`, email: d.request.buyerEmail });

/** Sets a renewal row's columns directly (a state a test starts from). */
const setRow = (
  id: string,
  patch: Partial<typeof licenseRequest.$inferInsert>,
) => db.update(licenseRequest).set(patch).where(eq(licenseRequest.id, id));

describe("the off-session charge, paid (J13.10; 03 T16, T17; 07 D116, D134)", () => {
  it("charges the row's amount once with key :1, approves it at the payment, and issues the next term from the old end", async () => {
    const d = await dueChain();
    expect(await attemptRenewalCharge(d.row.id)).toBe("paid");
    await flushAfter();
    const calls = scripted.renewalCalls("chargeRenewal");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      key: `renewal-charge:${d.row.id}:1`,
      amountCents: 519_750,
      customerId: `cus_fake_${d.request.id}`,
      paymentMethodId: `pm_fake_${d.request.id}`,
    });
    const paid = await requestRow(d.row.id);
    expect(paid).toMatchObject({
      status: "approved",
      stripePaymentIntentId: `pi_scripted_${d.row.id}_1`,
      stripeChargeId: `ch_scripted_${d.row.id}_1`,
      paymentAction: null,
    });
    expect(paid.approvedAt).not.toBeNull();
    const next = await issuedBy(d.row.id);
    expect(next).toMatchObject({
      exclusive: true,
      renewalPlanId: d.plan.id,
      renewsLicenseId: d.license.id,
      startsAt: d.license.endsAt,
    });
    expect(next?.endsAt?.getTime()).toBe(
      (d.license.endsAt?.getTime() ?? 0) + TERM_MS.y1,
    );
    expect(LicenseSnapshotV1Schema.parse(next?.snapshot).renewalOfCode).toBe(
      d.license.code,
    );
    expect((await planRow(d.plan.id)).currentLicenseId).toBe(next?.id);
    expect(
      await emailKeysStartingWith(`renewal-succeeded/${d.row.id}`),
    ).toEqual([`renewal-succeeded/${d.row.id}`]);
    const [receipt] = await db
      .select({ status: emailLog.status })
      .from(emailLog)
      .where(eq(emailLog.idempotencyKey, `renewal-succeeded/${d.row.id}`));
    expect(receipt?.status).toBe("sent");
    expect(await auditActionsOn(d.row.id)).toEqual(
      expect.arrayContaining(["renewal.charge_attempted", "renewal.paid"]),
    );
  });

  it("transfers the license price (472500 cad), never the total, keyed on the renewal row against its charge", async () => {
    const d = await dueChain();
    await attemptRenewalCharge(d.row.id);
    await flushAfter();
    expect(await movementsOf(d.row.id)).toEqual([
      expect.objectContaining({
        kind: "creator_transfer",
        amountCents: 472_500,
        currency: "cad",
        status: "succeeded",
      }),
    ]);
    const transfers = scripted.callsOf("createTransfer");
    expect(transfers.map((t) => t.key)).toEqual([`transfer:${d.row.id}:1`]);
    expect(JSON.stringify(transfers[0]?.args)).toContain(
      `ch_scripted_${d.row.id}_1`,
    );
  });

  it("is idempotent: a second cron run charges nothing, two attempts at once charge once, the same payment twice issues once (J13.24)", async () => {
    await resetDb();
    const d = await dueChain();
    const first = await runRenewalCron();
    expect(first).toMatchObject({ charged: 1, chargeFailures: 0 });
    await flushAfter();
    expect(await runRenewalCron()).toMatchObject({
      charged: 0,
      chargeFailures: 0,
    });
    expect(chargeKeys()).toEqual([`renewal-charge:${d.row.id}:1`]);

    const e = await dueChain();
    const both = await Promise.all([
      attemptRenewalCharge(e.row.id),
      attemptRenewalCharge(e.row.id),
    ]);
    expect(both.filter((o) => o === "paid")).toHaveLength(1);
    expect(
      scripted
        .renewalCalls("chargeRenewal")
        .filter((c) => c.requestId === e.row.id),
    ).toHaveLength(1);
    await flushAfter();

    const paid = await requestRow(e.row.id);
    const pi = await getAuthorization("cad", paid.stripePaymentIntentId ?? "");
    expect(await markRenewalPaid(e.row.id, pi, RENEWALS)).toBe("paid");
    await flushAfter();
    expect(await licensesOf(e.row.id)).toHaveLength(1);
    expect(await movementsOf(e.row.id)).toHaveLength(1);
  });

  it("renews a 30-day chain into a 30-day term from the old end; its receipt is sent with the lock line (07 D133)", async () => {
    const since = Date.now();
    const d = await dueChain({ termKey: "d30" });
    expect(await attemptRenewalCharge(d.row.id)).toBe("paid");
    await flushAfter();
    const sent = await readLatestEmail({
      to: d.request.buyerEmail,
      template: "renewal-succeeded",
      since,
    });
    expect(sent.text).toContain("CA$5,197.50");
    expect(sent.text).toMatch(
      /Your renewal price for .* is locked at CA\$5,197\.50\./,
    );
    expect(sent.html).toContain("/l/");
    const next = await issuedBy(d.row.id);
    expect(next?.startsAt).toEqual(d.license.endsAt);
    expect(next?.endsAt?.getTime()).toBe(
      (d.license.endsAt?.getTime() ?? 0) + TERM_MS.d30,
    );
  });
});

describe("a soft decline (J13.12; 07 D136)", () => {
  it("emails Pay now at once, shows payment_needed, tries once more an hour later, and never emails or schedules again", async () => {
    const d = await dueChain();
    scripted.renewalCharges(
      { kind: "retry_later", declineCode: "insufficient_funds" },
      { kind: "retry_later", declineCode: "insufficient_funds" },
    );
    expect(await attemptRenewalCharge(d.row.id)).toBe("retry_later");
    const after1 = await requestRow(d.row.id);
    expect(after1).toMatchObject({
      status: "renewal_pending",
      renewalLastDeclineCode: "insufficient_funds",
      renewalBuyerActionAt: null,
      paymentAction: null,
      stripeAttempt: 1,
    });
    expect(isPaymentNeeded(after1)).toBe(true);
    const next = after1.renewalNextAttemptAt?.getTime() ?? 0;
    expect(Math.abs(next - (Date.now() + 60 * MINUTE_MS))).toBeLessThan(
      MINUTE_MS,
    );
    expect(
      await emailKeysStartingWith(`renewal-payment-failed/${d.row.id}/`),
    ).toEqual([`renewal-payment-failed/${d.row.id}/1`]);
    // The next try once its hour came.
    await setRow(d.row.id, { renewalNextAttemptAt: new Date(Date.now() - 1) });
    expect(await attemptRenewalCharge(d.row.id)).toBe("retry_later");
    expect((await requestRow(d.row.id)).renewalNextAttemptAt).toBeNull();
    expect(
      await emailKeysStartingWith(`renewal-payment-failed/${d.row.id}/`),
    ).toEqual([`renewal-payment-failed/${d.row.id}/1`]);
    expect(chargeKeys()).toEqual([
      `renewal-charge:${d.row.id}:1`,
      `renewal-charge:${d.row.id}:2`,
    ]);
    expect(await attemptDueRenewalCharges({ limit: 10 })).toEqual({
      charged: 0,
      chargeFailures: 0,
    });
    expect(chargeKeys()).toHaveLength(2);
  });

  it("schedules no second try with 40 minutes left; the second try that succeeds pays with :2", async () => {
    const short = await dueChain({ endsIn: 40 * MINUTE_MS });
    scripted.renewalCharges({ kind: "retry_later" });
    expect(await attemptRenewalCharge(short.row.id)).toBe("retry_later");
    expect((await requestRow(short.row.id)).renewalNextAttemptAt).toBeNull();

    const d = await dueChain();
    scripted.renewalCharges({ kind: "retry_later" }, "ok");
    await attemptRenewalCharge(d.row.id);
    await setRow(d.row.id, { renewalNextAttemptAt: new Date(Date.now() - 1) });
    expect(await attemptRenewalCharge(d.row.id)).toBe("paid");
    await flushAfter();
    expect(
      scripted
        .renewalCalls("chargeRenewal")
        .filter((c) => c.requestId === d.row.id)
        .map((c) => c.key),
    ).toEqual([`renewal-charge:${d.row.id}:1`, `renewal-charge:${d.row.id}:2`]);
  });
});

describe("the buyer is needed, and Pay now (J13.12, J13.13; 03 T20; 07 D120)", () => {
  it("authentication required: buyer action set, the email queued, no more calls; Pay now creates, reuses, then the webhook pays", async () => {
    const d = await dueChain();
    scripted.renewalCharges({ kind: "needs_authentication" });
    expect(await attemptRenewalCharge(d.row.id)).toBe("needs_buyer");
    const waiting = await requestRow(d.row.id);
    expect(waiting.renewalBuyerActionAt).not.toBeNull();
    expect(waiting.renewalLastDeclineCode).toBe("authentication_required");
    expect(
      await emailKeysStartingWith(`renewal-payment-failed/${d.row.id}/`),
    ).toEqual([`renewal-payment-failed/${d.row.id}/1`]);
    expect(await attemptDueRenewalCharges({ limit: 10 })).toEqual({
      charged: 0,
      chargeFailures: 0,
    });
    expect(chargeKeys()).toHaveLength(1);

    const started = await startRenewalCheckout(buyerOf(d), {
      licenseId: d.license.id,
    });
    expect(started.ok).toBe(true);
    const creates = scripted.renewalCalls("createRenewalCheckout");
    expect(creates).toHaveLength(1);
    expect(creates[0]?.key).toBe(`renewal-checkout:${d.row.id}:2`);
    expect(creates[0]?.input).toMatchObject({
      requestId: d.row.id,
      renewsLicenseId: d.license.id,
      customerId: `cus_fake_${d.request.id}`,
      licensePriceCents: 472_500,
      platformFeeCents: 47_250,
      saveCard: true,
      expiresAt: d.license.endsAt,
    });
    const again = await startRenewalCheckout(buyerOf(d), {
      licenseId: d.license.id,
    });
    expect(again).toEqual(started);
    expect(scripted.renewalCalls("createRenewalCheckout")).toHaveLength(1);

    const sessionId = (await requestRow(d.row.id)).stripeCheckoutSessionId;
    if (!sessionId) throw new Error("no session stored");
    const paymentIntentId = scripted.completeRenewalSession(sessionId);
    const event: PaymentsEvent = {
      id: `evt_test_${randomUUID()}`,
      livemode: false,
      appUrl: null,
      type: "checkout.session.completed",
      sessionId,
      requestId: d.row.id,
      paymentIntentId,
    };
    expect(await onWebhookEvent(event, "cad")).toBe("processed");
    expect(await onWebhookEvent(event, "cad")).toBe("duplicate");
    await flushAfter();
    expect((await requestRow(d.row.id)).status).toBe("approved");
    expect(await reconcileRenewalCheckoutReturn(d.plan.id, sessionId)).toEqual({
      state: "paid",
      startsAt: d.license.endsAt,
      startedAtPayment: false,
    });
  });

  it.each([
    { code: "expired_card", declineCode: "expired_card" },
    { code: "card_declined", adviceCode: "do_not_try_again" },
    { code: "invalid_request_error" },
    { code: "card_declined", declineCode: "revocation_of_authorization" },
  ])("needs a new card for %o: no retry", async (codes) => {
    const d = await dueChain();
    scripted.renewalCharges({ kind: "needs_new_card", ...codes });
    expect(await attemptRenewalCharge(d.row.id)).toBe("needs_buyer");
    const row = await requestRow(d.row.id);
    expect(row.renewalBuyerActionAt).not.toBeNull();
    expect(row.renewalNextAttemptAt).toBeNull();
  });

  it("a recovery payment's new card replaces the plan's, detaches the old one and clears the reconfirmation", async () => {
    const d = await dueChain();
    scripted.renewalCharges({
      kind: "needs_new_card",
      declineCode: "expired_card",
    });
    await attemptRenewalCharge(d.row.id);
    await db
      .update(renewalPlan)
      .set({ cardReconfirmRequiredAt: new Date() })
      .where(eq(renewalPlan.id, d.plan.id));
    const started = await startRenewalCheckout(buyerOf(d), {
      licenseId: d.license.id,
    });
    expect(started.ok).toBe(true);
    const sessionId =
      (await requestRow(d.row.id)).stripeCheckoutSessionId ?? "";
    scripted.completeRenewalSession(sessionId, "pm_new_card");
    expect(
      await reconcileRenewalCheckoutReturn(d.plan.id, sessionId),
    ).toMatchObject({ state: "paid" });
    await flushAfter();
    const plan = await planRow(d.plan.id);
    expect(plan.stripePaymentMethodId).toBe("pm_new_card");
    expect(plan.cardReconfirmRequiredAt).toBeNull();
    expect(scripted.detaches()).toEqual([
      expect.objectContaining({
        paymentMethodId: `pm_fake_${d.request.id}`,
        key: `pm-detach:pm_fake_${d.request.id}`,
      }),
    ]);
  });

  it("a failed detach of the replaced card is only audited", async () => {
    const d = await dueChain();
    scripted.renewalCharges({
      kind: "needs_new_card",
      declineCode: "expired_card",
    });
    scripted.script({
      detachPaymentMethod: new Error("scripted: detach down"),
    });
    await attemptRenewalCharge(d.row.id);
    await startRenewalCheckout(buyerOf(d), { licenseId: d.license.id });
    const sessionId =
      (await requestRow(d.row.id)).stripeCheckoutSessionId ?? "";
    scripted.completeRenewalSession(sessionId, "pm_new_card");
    await reconcileRenewalCheckoutReturn(d.plan.id, sessionId);
    await flushAfter();
    expect((await requestRow(d.row.id)).status).toBe("approved");
    expect(await auditActionsOn(d.plan.id)).toContain(
      "renewal_plan.pm_detach_failed",
    );
  });
});

describe("a card update from the network (07 D120)", () => {
  const update = (d: Due, brand: string, previousBrand: string | null) =>
    applyPaymentMethodUpdate(
      {
        id: `evt_test_${randomUUID()}`,
        livemode: false,
        appUrl: null,
        type: "payment_method.automatically_updated",
        paymentMethodId: `pm_fake_${d.request.id}`,
        customerId: `cus_fake_${d.request.id}`,
        card: { brand, last4: "4444", expMonth: 12, expYear: 2031 },
        previousBrand,
      },
      "cad",
      WEBHOOK,
    );

  it("a brand change asks the buyer to confirm: no charge call, needs_authentication's code card_reconfirm_required", async () => {
    const d = await dueChain();
    expect(await update(d, "mastercard", "visa")).toMatchObject({
      outcome: "processed",
    });
    const plan = await planRow(d.plan.id);
    expect(plan).toMatchObject({ cardBrand: "mastercard", cardLast4: "4444" });
    expect(plan.cardReconfirmRequiredAt).not.toBeNull();
    expect(await auditActionsOn(d.plan.id)).toEqual(
      expect.arrayContaining([
        "renewal_plan.card_updated",
        "renewal_plan.card_reconfirm_required",
      ]),
    );
    expect(await attemptRenewalCharge(d.row.id)).toBe("needs_buyer");
    expect(chargeKeys()).toEqual([]);
    const row = await requestRow(d.row.id);
    expect(row.renewalLastDeclineCode).toBe("card_reconfirm_required");
    expect(row.renewalBuyerActionAt).not.toBeNull();
  });

  it("the same brand changes only the card fields", async () => {
    const d = await dueChain();
    await update(d, "visa", null);
    const plan = await planRow(d.plan.id);
    expect(plan).toMatchObject({
      cardBrand: "visa",
      cardLast4: "4444",
      cardReconfirmRequiredAt: null,
    });
    expect(await attemptRenewalCharge(d.row.id)).toBe("paid");
    await flushAfter();
  });
});

describe("the guards (03 T17; 07 D135, D136)", () => {
  it("payouts not active: no claim, the code recorded; at the deadline renewal_failed / creator_unavailable (J13.14)", async () => {
    const d = await dueChain();
    scripted.script({
      fetchPayoutsStatus: {
        status: "restricted",
        payoutsActive: false,
        needsInfo: true,
      },
    });
    await db
      .update(creatorProfile)
      .set({ payoutsStatus: "restricted", payoutsStatusSyncedAt: new Date() })
      .where(eq(creatorProfile.id, d.request.creatorId));
    expect(await attemptRenewalCharge(d.row.id)).toBe("skipped");
    expect(chargeKeys()).toEqual([]);
    const row = await requestRow(d.row.id);
    expect(row).toMatchObject({
      renewalLastDeclineCode: "payouts_not_active",
      stripeAttempt: 0,
      paymentAction: null,
    });
    // The next attempt per nextRenewalAttemptAt: an hour later, still before the cutoff.
    expect(
      Math.abs(
        (row.renewalNextAttemptAt?.getTime() ?? 0) - (Date.now() + HOUR_MS),
      ),
    ).toBeLessThan(MINUTE_MS);
    expect(await attemptDueRenewalCharges({ limit: 10 })).toEqual({
      charged: 0,
      chargeFailures: 0,
    });
    await setRow(d.row.id, { expiresAt: new Date(Date.now() - MINUTE_MS) });
    expect(await failOverdueRenewals({ limit: 10, planId: d.plan.id })).toBe(1);
    expect(await requestRow(d.row.id)).toMatchObject({
      status: "renewal_failed",
      statusReason: "creator_unavailable",
    });
    expect(await planRow(d.plan.id)).toMatchObject({
      autoRenew: false,
      autoRenewOffReason: "creator_unavailable",
    });
  });

  it("no reminder in time: no call, the d7 reminder and the confirm email now, buyer action notice_guard; an accepted price charges (J13.11)", async () => {
    const d = await dueChain({ reminder: false });
    expect(await attemptRenewalCharge(d.row.id)).toBe("needs_buyer");
    expect(chargeKeys()).toEqual([]);
    expect(await requestRow(d.row.id)).toMatchObject({
      renewalLastDeclineCode: "notice_guard",
      stripeAttempt: 0,
    });
    expect(
      await emailKeysStartingWith(`renewal-reminder/${d.license.id}/d7`),
    ).toEqual([`renewal-reminder/${d.license.id}/d7`]);
    expect(
      await emailKeysStartingWith(`renewal-payment-failed/${d.row.id}/`),
    ).toEqual([`renewal-payment-failed/${d.row.id}/0`]);

    const accepted = await dueChain({ reminder: false });
    await insertRenewalConsent({
      renewalPlanId: accepted.plan.id,
      kind: "price_accepted",
      textVersion: "renewal-price-v1",
    });
    expect(await attemptRenewalCharge(accepted.row.id)).toBe("paid");
    await flushAfter();
  });

  it("a notified increase never blocks the charge (J13.15, J13.17; owner answer Q-239): the row's locked amount is charged, the proposal applied", async () => {
    const d = await dueChain();
    const proposal = await insertRenewalPriceProposal(d.plan, d.license.id, {
      respondBy: d.license.endsAt,
    });
    expect(await attemptRenewalCharge(d.row.id)).toBe("paid");
    expect(chargeKeys()).toHaveLength(1);
    const [after] = await db
      .select({
        status: renewalPriceProposal.status,
        appliedAt: renewalPriceProposal.appliedAt,
      })
      .from(renewalPriceProposal)
      .where(eq(renewalPriceProposal.id, proposal.id));
    expect(after?.status).toBe("applied");
    expect(after?.appliedAt).toBeInstanceOf(Date);
    await flushAfter();
  });

  it("plan off, revoked term, disabled video: no call (J13.22)", async () => {
    const off = await dueChain();
    await db
      .update(renewalPlan)
      .set({ autoRenew: false, autoRenewOffReason: "buyer_turned_off" })
      .where(eq(renewalPlan.id, off.plan.id));
    const revoked = await dueChain();
    await db
      .update(license)
      .set({ revokedAt: new Date(), revokedReason: "issued_in_error" })
      .where(eq(license.id, revoked.license.id));
    const disabled = await dueChain();
    await db
      .update(video)
      .set({
        status: "disabled",
        disabledAt: new Date(),
        disabledReason: "other",
      })
      .where(eq(video.id, disabled.request.videoId));
    for (const d of [off, revoked, disabled]) {
      expect(await attemptRenewalCharge(d.row.id)).toBe("skipped");
    }
    expect(chargeKeys()).toEqual([]);
    expect((await requestRow(off.row.id)).renewalLastDeclineCode).toBe(
      "auto_renew_off",
    );
    expect((await requestRow(revoked.row.id)).renewalLastDeclineCode).toBe(
      "license_revoked",
    );
    expect((await requestRow(disabled.row.id)).renewalLastDeclineCode).toBe(
      "video_disabled",
    );
  });

  it("inside the cutoff (ends in 29 minutes): no claim and no call", async () => {
    const d = await dueChain({ endsIn: 29 * MINUTE_MS });
    expect(
      await claimRenewalAction(
        { id: d.row.id, planId: d.plan.id },
        "renewal_charge",
      ),
    ).toBeNull();
    expect(await attemptRenewalCharge(d.row.id)).toBe("skipped");
    expect(chargeKeys()).toEqual([]);
    expect(
      await startRenewalCheckout(buyerOf(d), { licenseId: d.license.id }),
    ).toEqual({ ok: false, reason: "renewal_closed" });
    expect(scripted.renewalCalls("createRenewalCheckout")).toEqual([]);
  });
});

describe("transient errors and a charge that succeeded but threw (07 D120)", () => {
  it("transient: the claim released, the next run reconciles and charges with :2", async () => {
    const d = await dueChain();
    scripted.renewalCharges("transient");
    expect(await attemptRenewalCharge(d.row.id)).toBe("skipped");
    expect((await requestRow(d.row.id)).paymentAction).toBeNull();
    await setRow(d.row.id, { renewalNextAttemptAt: new Date(Date.now() - 1) });
    expect(await attemptRenewalCharge(d.row.id)).toBe("paid");
    await flushAfter();
    expect(chargeKeys()).toEqual([
      `renewal-charge:${d.row.id}:1`,
      `renewal-charge:${d.row.id}:2`,
    ]);
  });

  it("succeeded but threw: the next run finds the payment and pays with no second charge", async () => {
    const d = await dueChain();
    scripted.renewalCharges("succeeded_but_threw");
    expect(await attemptRenewalCharge(d.row.id)).toBe("skipped");
    await setRow(d.row.id, {
      renewalNextAttemptAt: new Date(Date.now() - 1),
      paymentAction: null,
      paymentActionAt: null,
    });
    expect(await attemptRenewalCharge(d.row.id)).toBe("paid");
    await flushAfter();
    expect(chargeKeys()).toEqual([`renewal-charge:${d.row.id}:1`]);
  });

  it("a transient error with no try left asks the buyer (owner answer Q-233)", async () => {
    const d = await dueChain({ endsIn: 40 * MINUTE_MS });
    scripted.renewalCharges("transient");
    expect(await attemptRenewalCharge(d.row.id)).toBe("retry_later");
    const row = await requestRow(d.row.id);
    expect(row.renewalLastDeclineCode).toBe("transient_error");
    expect(isPaymentNeeded(row)).toBe(true);
    expect(
      await emailKeysStartingWith(`renewal-payment-failed/${d.row.id}/`),
    ).toEqual([`renewal-payment-failed/${d.row.id}/1`]);
  });
});

describe("the deadline (J13.14; 03 T18; 07 D120, D136)", () => {
  it("an unpaid row past its end fails: payment_failed, the plan off, both audits", async () => {
    const d = await dueChain();
    scripted.renewalCharges({ kind: "retry_later" });
    await attemptRenewalCharge(d.row.id);
    await setRow(d.row.id, { expiresAt: new Date(Date.now() - MINUTE_MS) });
    expect(
      await claimRenewalAction(
        { id: d.row.id, planId: d.plan.id },
        "renewal_charge",
      ),
    ).toBeNull();
    expect(await failOverdueRenewals({ limit: 10, planId: d.plan.id })).toBe(1);
    const row = await requestRow(d.row.id);
    expect(row).toMatchObject({
      status: "renewal_failed",
      statusReason: "payment_failed",
    });
    expect(row.renewalClosedAt).not.toBeNull();
    expect(await planRow(d.plan.id)).toMatchObject({
      autoRenew: false,
      autoRenewOffReason: "payment_failed",
    });
    expect(await auditActionsOn(d.row.id)).toEqual(
      expect.arrayContaining(["renewal.failed", "renewal.charge_failed"]),
    );
    expect(chargeKeys()).toHaveLength(1);
  });

  it("a missed run: not_attempted, flagged, the plan off with payment_failed", async () => {
    const d = await dueChain();
    await setRow(d.row.id, { expiresAt: new Date(Date.now() - MINUTE_MS) });
    expect(await failOverdueRenewals({ limit: 10, planId: d.plan.id })).toBe(1);
    expect(await requestRow(d.row.id)).toMatchObject({
      status: "renewal_failed",
      statusReason: "payment_failed",
      renewalLastDeclineCode: "not_attempted",
    });
    expect(await auditActionsOn(d.row.id)).toContain("renewal.not_attempted");
    expect((await planRow(d.plan.id)).autoRenewOffReason).toBe(
      "payment_failed",
    );
    expect(chargeKeys()).toEqual([]);
  });

  it("a recovery payment whose webhook never came is adopted, not failed", async () => {
    const d = await dueChain();
    scripted.renewalCharges({ kind: "needs_authentication" });
    await attemptRenewalCharge(d.row.id);
    await startRenewalCheckout(buyerOf(d), { licenseId: d.license.id });
    const sessionId =
      (await requestRow(d.row.id)).stripeCheckoutSessionId ?? "";
    // Paid two minutes before the end; the deadline then passed with no webhook.
    scripted.completeRenewalSession(
      sessionId,
      undefined,
      new Date(Date.now() - 2 * MINUTE_MS),
    );
    await setRow(d.row.id, { expiresAt: new Date(Date.now() - MINUTE_MS) });
    expect(await failOverdueRenewals({ limit: 10, planId: d.plan.id })).toBe(0);
    await flushAfter();
    expect((await requestRow(d.row.id)).status).toBe("approved");
  });

  it("a payment made at or after the deadline is late even while the row still waits: flagged, never a new term", async () => {
    const d = await dueChain();
    await setRow(d.row.id, { expiresAt: new Date(Date.now() - MINUTE_MS) });
    const paymentIntentId = scripted.addRenewalPayment({
      requestId: d.row.id,
      amountCents: 519_750,
      customerId: `cus_fake_${d.request.id}`,
    });
    expect(
      await markRenewalPaid(
        d.row.id,
        await getAuthorization("cad", paymentIntentId),
        WEBHOOK,
      ),
    ).toBe("late");
    expect((await requestRow(d.row.id)).status).toBe("renewal_pending");
    expect(await issuedBy(d.row.id)).toBeUndefined();
    expect(await auditActionsOn(d.row.id)).toContain(
      "renewal.money_moved_late",
    );
    // The deadline still closes the row: the late payment its reconcile finds again keeps nothing waiting.
    expect(await failOverdueRenewals({ limit: 10, planId: d.plan.id })).toBe(1);
    expect((await requestRow(d.row.id)).status).toBe("renewal_failed");
    expect(await issuedBy(d.row.id)).toBeUndefined();
  });

  it("a payment after renewal_failed is late: flagged, no license, no movement, the status unchanged", async () => {
    const d = await dueChain();
    await setRow(d.row.id, { expiresAt: new Date(Date.now() - MINUTE_MS) });
    await failOverdueRenewals({ limit: 10, planId: d.plan.id });
    const paymentIntentId = scripted.addRenewalPayment({
      requestId: d.row.id,
      amountCents: 519_750,
      customerId: `cus_fake_${d.request.id}`,
    });
    const event = piEvent(
      "payment_intent.succeeded",
      d.row.id,
      paymentIntentId,
    );
    expect(await onWebhookEvent(event, "cad")).toBe("processed");
    expect((await requestRow(d.row.id)).status).toBe("renewal_failed");
    expect(await issuedBy(d.row.id)).toBeUndefined();
    expect(await movementsOf(d.row.id)).toEqual([]);
    expect(await auditActionsOn(d.row.id)).toContain(
      "renewal.money_moved_late",
    );
  });
});

describe("the double-payment guard and second payments (J13.13; 02 §8.6)", () => {
  it("an abandoned open session is expired first, then the card is charged off-session", async () => {
    const d = await dueChain();
    scripted.renewalCharges({ kind: "retry_later" });
    await attemptRenewalCharge(d.row.id);
    await startRenewalCheckout(buyerOf(d), { licenseId: d.license.id });
    await setRow(d.row.id, { renewalNextAttemptAt: new Date(Date.now() - 1) });
    expect(await attemptRenewalCharge(d.row.id)).toBe("paid");
    await flushAfter();
    const methods = scripted.renewalCalls().map((c) => c.method);
    expect(methods.indexOf("expireCheckout")).toBeLessThan(
      methods.lastIndexOf("chargeRenewal"),
    );
    expect(chargeKeys()).toHaveLength(2);
  });

  it("a complete session is adopted with no charge call", async () => {
    const d = await dueChain();
    scripted.renewalCharges({ kind: "retry_later" });
    await attemptRenewalCharge(d.row.id);
    await startRenewalCheckout(buyerOf(d), { licenseId: d.license.id });
    const sessionId =
      (await requestRow(d.row.id)).stripeCheckoutSessionId ?? "";
    scripted.completeRenewalSession(sessionId);
    await setRow(d.row.id, { renewalNextAttemptAt: new Date(Date.now() - 1) });
    expect(await attemptRenewalCharge(d.row.id)).toBe("paid");
    await flushAfter();
    expect(chargeKeys()).toHaveLength(1);
  });

  it("a second succeeded payment is flagged renewal.duplicate_payment only (J13.14)", async () => {
    const d = await dueChain();
    await attemptRenewalCharge(d.row.id);
    await flushAfter();
    const second = scripted.addRenewalPayment({
      requestId: d.row.id,
      amountCents: 519_750,
      customerId: `cus_fake_${d.request.id}`,
    });
    const pi = await getAuthorization("cad", second);
    expect(await markRenewalPaid(d.row.id, pi, WEBHOOK)).toBe("duplicate");
    expect(await markRenewalPaid(d.row.id, pi, WEBHOOK)).toBe("duplicate");
    expect(
      (await auditActionsOn(d.row.id)).filter(
        (a) => a === "renewal.duplicate_payment",
      ),
    ).toHaveLength(1);
  });

  it.each<Partial<Authorization>>([
    { amountCents: 100 },
    { destination: "acct_someone" },
  ])(
    "a payment with %o is a mismatch: flagged, nothing issued, no more charges (owner answer Q-232)",
    async (overrides) => {
      const d = await dueChain();
      scripted.renewalCharges({ kind: "ok", overrides });
      expect(await attemptRenewalCharge(d.row.id)).toBe("skipped");
      const row = await requestRow(d.row.id);
      expect(row).toMatchObject({
        status: "renewal_pending",
        renewalLastDeclineCode: "payment_mismatch",
        renewalNextAttemptAt: null,
        paymentAction: null,
      });
      expect(await issuedBy(d.row.id)).toBeUndefined();
      expect(await auditActionsOn(d.row.id)).toContain(
        "renewal.money_moved_late",
      );
      expect(await attemptDueRenewalCharges({ limit: 10 })).toEqual({
        charged: 0,
        chargeFailures: 0,
      });
      // It fails at its deadline; the admin refunds the payment.
      await setRow(d.row.id, { expiresAt: new Date(Date.now() - MINUTE_MS) });
      expect(await failOverdueRenewals({ limit: 10, planId: d.plan.id })).toBe(
        1,
      );
      expect((await requestRow(d.row.id)).status).toBe("renewal_failed");
    },
  );
});

describe("the webhook's renewal branch (02 §8.1)", () => {
  it("an expired session clears the stored id; a failed PaymentIntent is audited only", async () => {
    const d = await dueChain();
    scripted.renewalCharges({ kind: "needs_authentication" });
    await attemptRenewalCharge(d.row.id);
    await startRenewalCheckout(buyerOf(d), { licenseId: d.license.id });
    const sessionId =
      (await requestRow(d.row.id)).stripeCheckoutSessionId ?? "";
    const base = { livemode: false, appUrl: null, requestId: d.row.id };
    expect(
      await onWebhookEvent(
        {
          ...base,
          id: `evt_test_${randomUUID()}`,
          type: "checkout.session.expired",
          sessionId,
        },
        "cad",
      ),
    ).toBe("processed");
    expect((await requestRow(d.row.id)).stripeCheckoutSessionId).toBeNull();
    expect(
      await onWebhookEvent(
        piEvent(
          "payment_intent.payment_failed",
          d.row.id,
          "pi_scripted_failed",
        ),
        "cad",
      ),
    ).toBe("processed");
    expect((await requestRow(d.row.id)).status).toBe("renewal_pending");
    expect(await auditActionsOn(d.row.id)).toContain("renewal.payment_failed");
  });
});

describe("the dev clock moves the renewal notices with the chain (07 D124)", () => {
  it("shifts the chain's renewal-reminder sent_at by the same delta, and no request-new row", async () => {
    const d = await dueChain({ endsIn: 20 * DAY_MS });
    const requestNewAt = new Date(Date.now() - 30 * DAY_MS);
    await db.insert(emailLog).values({
      template: "request-new",
      recipientHash: randomBytes(32).toString("hex"),
      subject: "New request",
      entityType: "license_request",
      entityId: d.request.id,
      idempotencyKey: `request-new/${d.request.id}`,
      provider: "console",
      status: "sent",
      sentAt: requestNewAt,
      createdAt: requestNewAt,
    });
    const [before] = await db
      .select({ sentAt: emailLog.sentAt })
      .from(emailLog)
      .where(
        and(
          eq(emailLog.entityId, d.license.id),
          eq(emailLog.template, "renewal-reminder"),
        ),
      );
    const shifted = await shiftLicense(db, {
      licenseId: d.license.id,
      endsInMs: 3 * HOUR_MS,
      appEnv: "test",
    });
    const [after] = await db
      .select({ sentAt: emailLog.sentAt })
      .from(emailLog)
      .where(
        and(
          eq(emailLog.entityId, d.license.id),
          eq(emailLog.template, "renewal-reminder"),
        ),
      );
    expect(
      (after?.sentAt?.getTime() ?? 0) - (before?.sentAt?.getTime() ?? 0),
    ).toBe(shifted.shiftedMs);
    const [requestNew] = await db
      .select({ sentAt: emailLog.sentAt })
      .from(emailLog)
      .where(eq(emailLog.idempotencyKey, `request-new/${d.request.id}`));
    expect(requestNew?.sentAt).toEqual(requestNewAt);
  });
});
