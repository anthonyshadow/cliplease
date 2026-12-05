import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../src/db/client";
import {
  license,
  licenseRequest,
  renewalConsent,
  renewalPlan,
  renewalPriceProposal,
  renewalReservation,
  video,
} from "../../src/db/schema";
import type { AutoRenewOffReason } from "../../src/lib/domain/values";
import { availabilityRefusal } from "../../src/lib/licensing/availability";
import { computeEndsAt } from "../../src/lib/licensing/ends-at";
import { DAY_MS, HOUR_MS, MINUTE_MS } from "../../src/lib/time";
import { toBuyerActor } from "../../src/server/auth/actor";
import { getLicenseAvailability } from "../../src/server/licensing/availability";
import { revokeLicense } from "../../src/server/licensing/issue";
import {
  closeOverdueManualRows,
  failOverdueRenewals,
} from "../../src/server/renewals/charge";
import {
  manualRenewalStoppedForPrice,
  reconcileRenewalCheckoutReturn,
  startRenewalCheckout,
} from "../../src/server/renewals/checkout";
import { runRenewalCron } from "../../src/server/renewals/cron";
import { openDueRenewals } from "../../src/server/renewals/lock";
import { sendReservationReminders } from "../../src/server/renewals/notices";
import { proposeRenewalPrice } from "../../src/server/renewals/proposals";
import {
  closeEndedTerms,
  detachEndedPaymentMethods,
  expireRenewalReservations,
} from "../../src/server/renewals/reservation";
import { turnOffAutoRenew } from "../../src/server/renewals/turn-off";
import { adminSetVideoDisabled } from "../../src/server/videos/admin";
import { flushAfter } from "../helpers/after";
import { approvingCreatorWithVideo } from "../helpers/approval-fixtures";
import {
  insertNextTerm,
  insertRenewalChain,
  insertRenewalConsent,
  insertRenewalRequest,
  insertUser,
  newAdmin,
  planRow,
  RENEWAL_AMOUNTS,
  saveFakeCard,
} from "../helpers/factories";
import { AFTER_FAILED, recordStderr } from "../helpers/logs";
import {
  emailKeysStartingWith,
  movementsOf,
} from "../helpers/request-outcomes";
import type { ScriptedPayments } from "../helpers/scripted-payments";
import {
  finishScriptedTest,
  installScriptedPayments,
} from "../helpers/scripted-suite";
import { trackTransactions } from "../helpers/tx-depth";

// Turning auto-renewal off, the buyer's own renewal and the 30-day reservation (P22g; 03 T19, T20, §5.6, §5.8; 07 D121,
// D122, D127, D133, D138; owner answers OQ-46, OQ-47, Q-241, Q-242) on the scripted fake driver against the test
// database: the turn-off and its records; Renew now with and without the box; the reservation after a failed renewal,
// what it blocks, its purchase starting at payment and its expiry; Revoke and Disable ending the chain. Every renewal
// call runs outside db.transaction (tx-depth.ts).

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
  const inside = scripted.renewalCalls().filter((c) => c.txDepth !== 0);
  await finishScriptedTest();
  expect(inside).toEqual([]);
});

const CTX = { ip: "203.0.113.7", userAgent: "vitest" };
const YEAR = 365 * DAY_MS;

/** A 1-year chain ending `endsIn` from now; with auto-renewal on, the fake's card and its consent. */
async function chain(o: {
  endsIn: number;
  autoRenew?: boolean;
  offReason?: AutoRenewOffReason;
}) {
  const { actor, live } = await approvingCreatorWithVideo();
  const endsAt = new Date(Date.now() + o.endsIn);
  const on = o.autoRenew ?? true;
  const c = await insertRenewalChain(
    live,
    { termKey: "y1", startsAt: new Date(endsAt.getTime() - YEAR), endsAt },
    on
      ? { autoRenew: true, autoRenewChangedAt: new Date() }
      : o.offReason
        ? {
            autoRenew: false,
            autoRenewOffReason: o.offReason,
            autoRenewChangedAt: new Date(),
          }
        : {},
  );
  await saveFakeCard(c);
  if (on) {
    await insertRenewalConsent({
      renewalPlanId: c.plan.id,
      licenseRequestId: c.request.id,
    });
  }
  const u = await insertUser({ email: c.request.buyerEmail });
  return {
    ...c,
    creator: actor,
    videoId: live.id,
    endsAt,
    buyer: toBuyerActor({ id: u.id, email: u.email }),
  };
}
type Chain = Awaited<ReturnType<typeof chain>>;

const rowsOf = (c: Chain) =>
  db
    .select()
    .from(licenseRequest)
    .where(eq(licenseRequest.renewalPlanId, c.plan.id))
    .orderBy(licenseRequest.createdAt);

const reservationsOf = (c: Chain) =>
  db
    .select()
    .from(renewalReservation)
    .where(eq(renewalReservation.renewalPlanId, c.plan.id));

const consentsOf = (c: Chain) =>
  db
    .select()
    .from(renewalConsent)
    .where(eq(renewalConsent.renewalPlanId, c.plan.id))
    .orderBy(renewalConsent.createdAt);

const closeTo = (a: Date | null | undefined, b: number, ms = MINUTE_MS) =>
  expect(Math.abs((a?.getTime() ?? 0) - b)).toBeLessThan(ms);

/** A chain whose renewal failed at its end: the open auto row past its deadline, failed by T18, then closed. */
async function reservedChain() {
  const c = await chain({ endsIn: -HOUR_MS });
  await insertRenewalRequest(c, c.license);
  await failOverdueRenewals({ limit: 5, planId: c.plan.id });
  const closed = await closeEndedTerms({ limit: 5, planId: c.plan.id });
  expect(closed).toEqual({ reservationsStarted: 1, plansEnded: 0 });
  const [reservation] = await reservationsOf(c);
  if (!reservation) throw new Error("no reservation");
  return { ...c, reservation };
}

describe("turnOffAutoRenew (J13.18; 07 D121, D138; OQ-47)", () => {
  it("needs the warning and the plan's email; then the consent, auto-renewal off, the row canceled, one email, the card detached", async () => {
    const c = await chain({ endsIn: 30 * DAY_MS });
    await openDueRenewals({ limit: 1, planId: c.plan.id });
    expect(
      await turnOffAutoRenew(
        c.buyer,
        { licenseId: c.license.id, confirmedWarning: false },
        CTX,
      ),
    ).toEqual({ ok: false, reason: "warning_required" });
    expect(
      await turnOffAutoRenew(
        toBuyerActor({ id: c.buyer.userId, email: "else@example.com" }),
        { licenseId: c.license.id, confirmedWarning: true },
        CTX,
      ),
    ).toEqual({ ok: false, reason: "not_found" });

    const done = await turnOffAutoRenew(
      c.buyer,
      { licenseId: c.license.id, confirmedWarning: true },
      CTX,
    );
    expect(done).toEqual({
      ok: true,
      renewalAlreadyPaid: false,
      endsAt: c.endsAt,
    });
    await flushAfter();
    const plan = await planRow(c.plan.id);
    expect(plan).toMatchObject({
      autoRenew: false,
      autoRenewOffReason: "buyer_turned_off",
      stripePaymentMethodId: null,
    });
    const [, off] = await consentsOf(c);
    expect(off).toMatchObject({
      kind: "auto_renew_off",
      textVersion: "auto-renew-off-v1",
      userId: c.buyer.userId,
      ip: CTX.ip,
      userAgent: CTX.userAgent,
      shownAmountTotalCents: null,
    });
    const [row] = await rowsOf(c);
    expect(row).toMatchObject({
      status: "renewal_canceled",
      statusReason: "auto_renew_off",
    });
    expect(await emailKeysStartingWith("auto-renew-changed/")).toEqual([
      `auto-renew-changed/${c.plan.id}/off/${off?.id}`,
    ]);
    // A second call writes nothing.
    await turnOffAutoRenew(
      c.buyer,
      { licenseId: c.license.id, confirmedWarning: true },
      CTX,
    );
    expect(await consentsOf(c)).toHaveLength(2);
    expect(await emailKeysStartingWith("auto-renew-changed/")).toHaveLength(1);
  });

  it("from an older term's page after a renewal, says nothing was paid during the turn-off: only the wait's payment counts", async () => {
    const c = await chain({ endsIn: 30 * DAY_MS });
    await insertNextTerm(c, c.license, {
      request: { origin: "auto_renewal", authorizedAt: new Date() },
    });
    const done = await turnOffAutoRenew(
      c.buyer,
      { licenseId: c.license.id, confirmedWarning: true },
      CTX,
    );
    expect(done).toMatchObject({ ok: true, renewalAlreadyPaid: false });
  });

  it("applies a waiting price change (07 D138): an increase stays the plan's price, a scheduled decrease becomes it", async () => {
    const up = await chain({ endsIn: 100 * DAY_MS });
    await proposeRenewalPrice(up.creator, {
      licenseId: up.license.id,
      licensePriceCents: 525_000,
    });
    await turnOffAutoRenew(
      up.buyer,
      { licenseId: up.license.id, confirmedWarning: true },
      CTX,
    );
    const [increase] = await db
      .select()
      .from(renewalPriceProposal)
      .where(eq(renewalPriceProposal.renewalPlanId, up.plan.id));
    expect(increase?.status).toBe("applied");
    expect((await planRow(up.plan.id)).renewalLicensePriceCents).toBe(525_000);

    const down = await chain({ endsIn: 30 * DAY_MS });
    await openDueRenewals({ limit: 1, planId: down.plan.id });
    await proposeRenewalPrice(down.creator, {
      licenseId: down.license.id,
      licensePriceCents: 400_000,
    });
    await turnOffAutoRenew(
      down.buyer,
      { licenseId: down.license.id, confirmedWarning: true },
      CTX,
    );
    expect((await planRow(down.plan.id)).renewalLicensePriceCents).toBe(
      400_000,
    );
  });

  it("gives no reservation: the chain ends at its term's end and the video opens", async () => {
    const c = await chain({ endsIn: 30 * DAY_MS });
    await turnOffAutoRenew(
      c.buyer,
      { licenseId: c.license.id, confirmedWarning: true },
      CTX,
    );
    await db
      .update(license)
      .set({ endsAt: new Date(Date.now() - HOUR_MS) })
      .where(eq(license.id, c.license.id));
    expect(await closeEndedTerms({ limit: 5, planId: c.plan.id })).toEqual({
      reservationsStarted: 0,
      plansEnded: 1,
    });
    expect(await reservationsOf(c)).toEqual([]);
    expect((await getLicenseAvailability(db, c.videoId)).state).toBe("open");
  });
});

describe("the reservation after a failed renewal (J13.20; 07 D122, D133, D136; OQ-46, Q-241)", () => {
  it("holds the video in the gap before the run writes it (Q-241), then reserves at the failed row's price for 30 days", async () => {
    const c = await chain({ endsIn: -HOUR_MS });
    await insertRenewalRequest(c, c.license);
    const gap = await getLicenseAvailability(db, c.videoId);
    expect(gap).toMatchObject({
      state: "renewal_reserved",
      reservationPlanId: c.plan.id,
    });
    expect(gap.until?.getTime()).toBe(c.endsAt.getTime() + 30 * DAY_MS);
    for (const exclusive of [false, true]) {
      expect(availabilityRefusal(gap, exclusive)).toBe("video_reserved");
    }

    await failOverdueRenewals({ limit: 5, planId: c.plan.id });
    const [twice, once] = await Promise.all([
      closeEndedTerms({ limit: 5, planId: c.plan.id }),
      closeEndedTerms({ limit: 5, planId: c.plan.id }),
    ]);
    expect(twice.reservationsStarted + once.reservationsStarted).toBe(1);
    const [r] = await reservationsOf(c);
    expect(r).toMatchObject({
      status: "active",
      reason: "payment_failed",
      licensePriceCents: RENEWAL_AMOUNTS.licensePriceCents,
      platformFeeCents: RENEWAL_AMOUNTS.platformFeeCents,
      amountTotalCents: RENEWAL_AMOUNTS.amountTotalCents,
    });
    expect(r?.startsAt.getTime()).toBe(c.endsAt.getTime());
    expect(r?.endsAt.getTime()).toBe(c.endsAt.getTime() + 30 * DAY_MS);
    expect(await planRow(c.plan.id)).toMatchObject({
      status: "reserved",
      autoRenew: false,
    });
    expect(await emailKeysStartingWith("renewal-reservation-started/")).toEqual(
      [`renewal-reservation-started/${r?.id}`],
    );
    expect(await getLicenseAvailability(db, c.videoId)).toMatchObject({
      state: "renewal_reserved",
      reservationPlanId: c.plan.id,
    });
    expect(
      await proposeRenewalPrice(c.creator, {
        licenseId: c.license.id,
        licensePriceCents: 525_000,
      }),
    ).toMatchObject({ ok: false, reason: "plan_reserved" });
  });

  it("a purchase starts a new term at payment with the box: converted, active, auto-renewal on, the creator paid (J13.19)", async () => {
    const c = await reservedChain();
    const started = await startRenewalCheckout(
      c.buyer,
      { licenseId: c.license.id, autoRenew: true },
      CTX,
    );
    expect(started.ok).toBe(true);
    const row = (await rowsOf(c)).find((r) => r.origin === "manual_renewal");
    expect(row).toMatchObject({
      status: "renewal_pending",
      renewalReservationId: c.reservation.id,
      renewsLicenseId: c.license.id,
      amountTotalCents: RENEWAL_AMOUNTS.amountTotalCents,
      autoRenewOptIn: true,
    });
    expect(row?.expiresAt?.getTime()).toBe(c.reservation.endsAt.getTime());
    expect((await consentsOf(c)).map((x) => x.kind)).toEqual(
      expect.arrayContaining(["manual_renewal", "auto_renew_on"]),
    );
    const sessionId = row?.stripeCheckoutSessionId ?? "";
    scripted.completeRenewalSession(sessionId, "pm_reserved_card");
    const paid = await reconcileRenewalCheckoutReturn(c.plan.id, sessionId);
    expect(paid.state).toBe("paid");
    if (paid.state !== "paid") throw new Error();
    expect(paid.startedAtPayment).toBe(true);
    closeTo(paid.startsAt, Date.now());
    expect(paid.startsAt.getTime()).toBeGreaterThanOrEqual(
      c.reservation.startsAt.getTime(),
    );
    await flushAfter();
    const [term] = await db
      .select()
      .from(license)
      .where(eq(license.licenseRequestId, row?.id ?? ""));
    expect(term?.endsAt?.getTime()).toBe(
      computeEndsAt(term?.startsAt ?? new Date(), "y1")?.getTime(),
    );
    const [r] = await reservationsOf(c);
    expect(r).toMatchObject({
      status: "converted",
      convertedLicenseRequestId: row?.id,
    });
    expect(await planRow(c.plan.id)).toMatchObject({
      status: "active",
      currentLicenseId: term?.id,
      autoRenew: true,
      autoRenewOffReason: null,
      renewalAmountTotalCents: RENEWAL_AMOUNTS.amountTotalCents,
      stripePaymentMethodId: "pm_reserved_card",
    });
    expect(await movementsOf(row?.id ?? "")).toEqual([
      expect.objectContaining({
        kind: "creator_transfer",
        amountCents: RENEWAL_AMOUNTS.licensePriceCents,
      }),
    ]);
    expect(await getLicenseAvailability(db, c.videoId)).toMatchObject({
      state: "exclusive_active",
    });
    expect(
      (await emailKeysStartingWith(`auto-renew-changed/${c.plan.id}/`)).length,
    ).toBe(1);
  });

  it("reminds 7 days and 48 hours before the hold ends, each once, the latest due slot only (J13.20; 05 §8)", async () => {
    const c = await reservedChain();
    const holdEnding = (inMs: number) =>
      db
        .update(renewalReservation)
        .set({
          startsAt: new Date(Date.now() + inMs - 30 * DAY_MS),
          endsAt: new Date(Date.now() + inMs),
        })
        .where(eq(renewalReservation.id, c.reservation.id));
    const remind = () =>
      sendReservationReminders({ limit: 10, planId: c.plan.id });
    const prefix = `renewal-reservation-reminder/${c.reservation.id}/`;
    await holdEnding(10 * DAY_MS);
    expect(await remind()).toBe(0);
    await holdEnding(6 * DAY_MS);
    expect(await remind()).toBe(1);
    expect(await remind()).toBe(0);
    expect(await emailKeysStartingWith(prefix)).toEqual([`${prefix}d7`]);
    await holdEnding(DAY_MS);
    expect(await remind()).toBe(1);
    expect(await remind()).toBe(0);
    expect(await emailKeysStartingWith(prefix)).toEqual([
      `${prefix}d7`,
      `${prefix}h48`,
    ]);
  });

  it("expires at its end without a purchase: the chain ends, the card is detached and the video opens", async () => {
    const c = await reservedChain();
    await db
      .update(renewalReservation)
      .set({ endsAt: new Date(Date.now() - MINUTE_MS) })
      .where(eq(renewalReservation.id, c.reservation.id));
    expect(await expireRenewalReservations({ limit: 5 })).toBe(1);
    await flushAfter();
    const [r] = await reservationsOf(c);
    expect(r?.status).toBe("expired");
    expect(await planRow(c.plan.id)).toMatchObject({
      status: "ended",
      stripePaymentMethodId: null,
    });
    expect((await getLicenseAvailability(db, c.videoId)).state).toBe("open");
    expect(await expireRenewalReservations({ limit: 5 })).toBe(0);
  });
});

describe("Renew now (J13.19; 07 D121; 03 T20)", () => {
  it("opens at the lock, reuses its row, starts the new term at the end, and without the box keeps auto-renewal off and saves no card", async () => {
    const early = await chain({ endsIn: 100 * DAY_MS, autoRenew: false });
    expect(
      await startRenewalCheckout(
        early.buyer,
        { licenseId: early.license.id },
        CTX,
      ),
    ).toEqual({ ok: false, reason: "renewal_closed" });

    const c = await chain({ endsIn: 30 * DAY_MS, autoRenew: false });
    await db
      .update(renewalPlan)
      .set({ stripePaymentMethodId: null, cardBrand: null, cardLast4: null })
      .where(eq(renewalPlan.id, c.plan.id));
    const first = await startRenewalCheckout(
      c.buyer,
      { licenseId: c.license.id },
      CTX,
    );
    const again = await startRenewalCheckout(
      c.buyer,
      { licenseId: c.license.id },
      CTX,
    );
    expect(first.ok && again.ok).toBe(true);
    const rows = await rowsOf(c);
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row).toMatchObject({
      origin: "manual_renewal",
      renewalReservationId: null,
      autoRenewOptIn: false,
    });
    expect(row?.expiresAt?.getTime()).toBe(c.endsAt.getTime());
    scripted.completeRenewalSession(row?.stripeCheckoutSessionId ?? "", "pm_x");
    expect(
      await reconcileRenewalCheckoutReturn(
        c.plan.id,
        row?.stripeCheckoutSessionId ?? "",
      ),
    ).toEqual({ state: "paid", startsAt: c.endsAt, startedAtPayment: false });
    await flushAfter();
    expect(await planRow(c.plan.id)).toMatchObject({
      status: "active",
      autoRenew: false,
      autoRenewOffReason: null,
      stripePaymentMethodId: null,
    });
  });

  it("with the box: both consents, the new card saved, auto-renewal on with the new term, one auto-renew-changed, the consent completed (J13.19)", async () => {
    const c = await chain({
      endsIn: 30 * DAY_MS,
      autoRenew: false,
      offReason: "buyer_turned_off",
    });
    const started = await startRenewalCheckout(
      c.buyer,
      { licenseId: c.license.id, autoRenew: true },
      CTX,
    );
    expect(started.ok).toBe(true);
    const row = (await rowsOf(c)).find((r) => r.origin === "manual_renewal");
    expect(row).toMatchObject({
      autoRenewOptIn: true,
      renewalReservationId: null,
      amountTotalCents: RENEWAL_AMOUNTS.amountTotalCents,
    });
    expect((await consentsOf(c)).map((x) => x.kind)).toEqual(
      expect.arrayContaining(["manual_renewal", "auto_renew_on"]),
    );
    const sessionId = row?.stripeCheckoutSessionId ?? "";
    scripted.completeRenewalSession(sessionId, "pm_renew_now");
    expect(await reconcileRenewalCheckoutReturn(c.plan.id, sessionId)).toEqual({
      state: "paid",
      startsAt: c.endsAt,
      startedAtPayment: false,
    });
    await flushAfter();
    expect(await planRow(c.plan.id)).toMatchObject({
      status: "active",
      autoRenew: true,
      autoRenewOffReason: null,
      stripePaymentMethodId: "pm_renew_now",
    });
    expect(
      await emailKeysStartingWith(`auto-renew-changed/${c.plan.id}/on/`),
    ).toHaveLength(1);
    // The box's consent completed with the session and the card (03 §3.7b).
    const on = (await consentsOf(c)).find(
      (x) => x.kind === "auto_renew_on" && x.licenseRequestId === row?.id,
    );
    expect(on).toMatchObject({ stripeCheckoutSessionId: sessionId });
    expect(on?.cardLast4).not.toBeNull();
  });

  it("a creator's new price stops the open Renew now: its Checkout expired, the row canceled price_changed, a canceled return says so (Q-250)", async () => {
    const c = await chain({
      endsIn: 30 * DAY_MS,
      autoRenew: false,
      offReason: "buyer_turned_off",
    });
    expect(
      (await startRenewalCheckout(c.buyer, { licenseId: c.license.id }, CTX))
        .ok,
    ).toBe(true);
    const [open] = await rowsOf(c);
    const sessionId = open?.stripeCheckoutSessionId ?? "";
    expect(sessionId).not.toBe("");
    const saved = await proposeRenewalPrice(c.creator, {
      licenseId: c.license.id,
      licensePriceCents: 525_000,
    });
    expect(saved.ok).toBe(true);
    await flushAfter();
    const [stopped] = await rowsOf(c);
    expect(stopped).toMatchObject({
      id: open?.id,
      status: "renewal_canceled",
      statusReason: "price_changed",
    });
    expect(
      await manualRenewalStoppedForPrice({
        planId: c.plan.id,
        videoId: c.videoId,
      }),
    ).toBe(true);
    // The creator's price is the agreed one; Renew now from a page that still shows the old total is refused.
    expect(await planRow(c.plan.id)).toMatchObject({
      renewalLicensePriceCents: 525_000,
    });
    expect(
      await startRenewalCheckout(
        c.buyer,
        {
          licenseId: c.license.id,
          expectedTotalCents: RENEWAL_AMOUNTS.amountTotalCents,
        },
        CTX,
      ),
    ).toEqual({ ok: false, reason: "price_changed" });
  });

  it("a Checkout the buyer completed before the creator's new price is recorded first, and the new price then applies (Q-250)", async () => {
    const c = await chain({
      endsIn: 30 * DAY_MS,
      autoRenew: false,
      offReason: "buyer_turned_off",
    });
    await startRenewalCheckout(c.buyer, { licenseId: c.license.id }, CTX);
    const [open] = await rowsOf(c);
    scripted.completeRenewalSession(
      open?.stripeCheckoutSessionId ?? "",
      "pm_paid_first",
    );
    expect(
      (
        await proposeRenewalPrice(c.creator, {
          licenseId: c.license.id,
          licensePriceCents: 525_000,
        })
      ).ok,
    ).toBe(true);
    await flushAfter();
    const [paid] = await rowsOf(c);
    expect(paid).toMatchObject({ id: open?.id, status: "approved" });
    expect((await planRow(c.plan.id)).renewalLicensePriceCents).toBe(525_000);
  });

  it("renewed by hand without the box, the chain is off with no reason and the sweep detaches a card left on it (07 D115)", async () => {
    const c = await chain({
      endsIn: 30 * DAY_MS,
      autoRenew: false,
      offReason: "buyer_turned_off",
    });
    await startRenewalCheckout(c.buyer, { licenseId: c.license.id }, CTX);
    const [row] = await rowsOf(c);
    const sessionId = row?.stripeCheckoutSessionId ?? "";
    scripted.completeRenewalSession(sessionId, "pm_x");
    await reconcileRenewalCheckoutReturn(c.plan.id, sessionId);
    await flushAfter();
    expect(await planRow(c.plan.id)).toMatchObject({
      autoRenew: false,
      autoRenewOffReason: null,
    });
    // A card a failed detach left behind (chain() saved one).
    expect((await planRow(c.plan.id)).stripePaymentMethodId).not.toBeNull();
    await detachEndedPaymentMethods({ limit: 100 });
    expect((await planRow(c.plan.id)).stripePaymentMethodId).toBeNull();
  });

  it("a session paid without an event whose payment still processes: Try again, and the claim released at once", async () => {
    const c = await chain({
      endsIn: 30 * DAY_MS,
      autoRenew: false,
      offReason: "buyer_turned_off",
    });
    await startRenewalCheckout(c.buyer, { licenseId: c.license.id }, CTX);
    const [open] = await rowsOf(c);
    const sessionId = open?.stripeCheckoutSessionId ?? "";
    scripted.completeRenewalSession(sessionId, "pm_x");
    scripted.authorizations({ status: "processing" });

    expect(
      await startRenewalCheckout(c.buyer, { licenseId: c.license.id }, CTX),
    ).toEqual({ ok: false, reason: "retry" });
    const [waiting] = await rowsOf(c);
    expect(waiting).toMatchObject({
      id: open?.id,
      status: "renewal_pending",
      paymentAction: null,
      paymentActionAt: null,
      stripeCheckoutSessionId: sessionId,
    });
  });

  it("is not renewable for a disabled video", async () => {
    const c = await chain({ endsIn: 30 * DAY_MS, autoRenew: false });
    await db
      .update(video)
      .set({
        status: "disabled",
        disabledAt: new Date(),
        disabledReason: "other",
      })
      .where(eq(video.id, c.videoId));
    expect(
      await startRenewalCheckout(c.buyer, { licenseId: c.license.id }, CTX),
    ).toEqual({ ok: false, reason: "not_renewable" });
  });

  it("an unpaid row at its deadline closes as not_paid, with no reservation", async () => {
    const c = await chain({ endsIn: -HOUR_MS, autoRenew: false });
    const row = await insertRenewalRequest(c, c.license, {
      origin: "manual_renewal",
    });
    expect(await closeOverdueManualRows({ limit: 5, planId: c.plan.id })).toBe(
      1,
    );
    const [closed] = await db
      .select()
      .from(licenseRequest)
      .where(eq(licenseRequest.id, row?.id ?? ""));
    expect(closed).toMatchObject({
      status: "renewal_canceled",
      statusReason: "not_paid",
    });
    expect(await closeEndedTerms({ limit: 5, planId: c.plan.id })).toEqual({
      reservationsStarted: 0,
      plansEnded: 1,
    });
  });
});

describe("Revoke and Disable end the chain (J13.22; 07 D127)", () => {
  it("revoking the current term ends the plan, cancels its row and supersedes its price, with the system email; the card is detached", async () => {
    const c = await chain({ endsIn: 30 * DAY_MS });
    await openDueRenewals({ limit: 1, planId: c.plan.id });
    await revokeLicense(await newAdmin(), c.license.id, "issued_in_error");
    await flushAfter();
    expect(await planRow(c.plan.id)).toMatchObject({
      status: "ended",
      autoRenew: false,
      autoRenewOffReason: "license_revoked",
    });
    const [row] = await rowsOf(c);
    expect(row).toMatchObject({
      status: "renewal_canceled",
      statusReason: "license_revoked",
    });
    expect(
      await emailKeysStartingWith(`auto-renew-changed/${c.plan.id}/`),
    ).toEqual([`auto-renew-changed/${c.plan.id}/system/${c.request.id}`]);
    expect((await planRow(c.plan.id)).stripePaymentMethodId).toBeNull();
  });

  it("revoking during a reservation cancels it; no reservation follows", async () => {
    const c = await reservedChain();
    await revokeLicense(await newAdmin(), c.license.id, "issued_in_error");
    const [r] = await reservationsOf(c);
    expect(r?.status).toBe("canceled");
    expect((await planRow(c.plan.id)).status).toBe("ended");
  });

  it("disabling the video turns every chain's auto-renewal off (video_unavailable) with the system email and the card detached, and ends a reserved one", async () => {
    const on = await chain({ endsIn: 30 * DAY_MS });
    await openDueRenewals({ limit: 1, planId: on.plan.id });
    await adminSetVideoDisabled(await newAdmin(), {
      disabled: true,
      videoId: on.videoId,
      reason: "rights_claim",
      note: "ticket-1",
    });
    await flushAfter();
    expect(await planRow(on.plan.id)).toMatchObject({
      status: "active",
      autoRenew: false,
      autoRenewOffReason: "video_unavailable",
    });
    const [row] = await rowsOf(on);
    expect(row?.statusReason).toBe("video_unavailable");
    expect((await planRow(on.plan.id)).stripePaymentMethodId).toBeNull();
    expect(
      await emailKeysStartingWith(`auto-renew-changed/${on.plan.id}/`),
    ).toEqual([`auto-renew-changed/${on.plan.id}/system/${on.request.id}`]);

    const held = await reservedChain();
    await adminSetVideoDisabled(await newAdmin(), {
      disabled: true,
      videoId: held.videoId,
      reason: "rights_claim",
      note: "ticket-2",
    });
    const [r] = await reservationsOf(held);
    expect(r?.status).toBe("canceled");
    expect((await planRow(held.plan.id)).status).toBe("ended");
  });
});

describe("the renewals cron (J13.24; 07 D124)", () => {
  it("a second run starts, expires and detaches nothing more", async () => {
    await reservedChain();
    await runRenewalCron();
    const again = await runRenewalCron();
    expect(again).toMatchObject({
      reservationsStarted: 0,
      reservationsExpired: 0,
      cardsDetached: 0,
    });
  });
});
