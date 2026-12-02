import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shiftLicense } from "../../scripts/lib/shift-license";
import { db } from "../../src/db/client";
import {
  license,
  licenseRequest,
  renewalConsent,
  renewalPriceProposal,
} from "../../src/db/schema";
import { formatMoney, formatPostDate } from "../../src/lib/format";
import { LicenseSnapshotV1Schema } from "../../src/lib/licensing/snapshot";
import {
  freeExtensionEnd,
  renewalPriceFor,
} from "../../src/lib/renewals/price";
import { DAY_MS, HOUR_MS } from "../../src/lib/time";
import { RENEWALS, toBuyerActor } from "../../src/server/auth/actor";
import { env } from "../../src/server/env";
import { runRenewalStepsForPlan } from "../../src/server/renewals/cron";
import { openDueRenewals } from "../../src/server/renewals/lock";
import { applyPlanTransition } from "../../src/server/renewals/plan";
import {
  applyOpenProposals,
  declineRenewalPrice,
  proposeRenewalPrice,
} from "../../src/server/renewals/proposals";
import { loadRenewalViews } from "../../src/server/renewals/view";
import { flushAfter } from "../helpers/after";
import { approvingCreatorWithVideo } from "../helpers/approval-fixtures";
import { resetDb } from "../helpers/db";
import {
  insertRenewalChain,
  insertRenewalConsent,
  insertUser,
  planRow,
  RENEWAL_AMOUNTS,
  saveFakeCard,
} from "../helpers/factories";
import { AFTER_FAILED, recordStderr } from "../helpers/logs";
import { readLatestEmail } from "../helpers/read-latest-email";
import {
  auditActionsOn,
  emailKeysStartingWith,
} from "../helpers/request-outcomes";

// A creator's new renewal price (P22f; 07 D119, D137; owner answers Q-239, Q-240; J13.15–J13.17, J13.21, J13.23)
// against the test database, emails to the console: auto-renewal off applies at once; a decrease applies before the
// lock and from the next term inside it; an increase is told to the buyer with 45 days' notice and charged at the
// renewal unless declined, the term extended for free when the renewal is nearer; refusals write nothing; a newer price
// supersedes; the decline; an ended plan; the reminders after an extension. Times are offsets from now.

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (await import("../helpers/after")).runAfter,
}));

beforeEach(async () => {
  await resetDb();
  recordStderr(AFTER_FAILED);
});
afterEach(async () => {
  await flushAfter();
});

const RAISED = 525_000;
const LOWERED = 400_000;
const price = (cents: number) =>
  renewalPriceFor(cents, "cad", env.PLATFORM_FEE_BPS);
const total = (cents: number) => formatMoney(price(cents).totalCents, "cad");
const NO_CONTEXT = { ip: null, userAgent: null };

/** A 1-year chain ending `endsIn` from now, auto-renewal on unless said; `open` runs P22d's lock for it. */
async function chain(o: {
  endsIn: number;
  autoRenew?: boolean;
  open?: boolean;
}) {
  const { actor, live } = await approvingCreatorWithVideo();
  const endsAt = new Date(Date.now() + o.endsIn);
  const c = await insertRenewalChain(
    live,
    {
      termKey: "y1",
      startsAt: new Date(endsAt.getTime() - 365 * DAY_MS),
      endsAt,
    },
    o.autoRenew === false
      ? {}
      : { autoRenew: true, autoRenewChangedAt: new Date() },
  );
  if (o.autoRenew !== false) {
    await saveFakeCard(c);
    await insertRenewalConsent({
      renewalPlanId: c.plan.id,
      licenseRequestId: c.request.id,
    });
  }
  if (o.open) await openDueRenewals({ limit: 1, planId: c.plan.id });
  return { ...c, actor, title: live.title, endsAt };
}
type Chain = Awaited<ReturnType<typeof chain>>;

const propose = (
  c: Chain,
  licensePriceCents: number,
  confirmExtension?: boolean,
) =>
  proposeRenewalPrice(c.actor, {
    licenseId: c.license.id,
    licensePriceCents,
    confirmExtension,
  });

/** The chain's buyer, signed in: a user with the plan's email. */
async function buyerOf(c: Chain) {
  const u = await insertUser({ email: c.request.buyerEmail });
  return toBuyerActor({ id: u.id, email: u.email });
}

async function proposalsOf(c: Chain) {
  return db
    .select()
    .from(renewalPriceProposal)
    .where(eq(renewalPriceProposal.renewalPlanId, c.plan.id))
    .orderBy(renewalPriceProposal.createdAt);
}

async function termOf(c: Chain) {
  const [row] = await db
    .select()
    .from(license)
    .where(eq(license.id, c.license.id));
  if (!row) throw new Error("no term");
  return row;
}

/** The term's renewal rows, oldest first. */
const rowsOf = (c: Chain) =>
  db
    .select()
    .from(licenseRequest)
    .where(eq(licenseRequest.renewsLicenseId, c.license.id))
    .orderBy(licenseRequest.createdAt);

describe("proposeRenewalPrice: what a new price does (07 D119; Q-239, Q-240)", () => {
  it("auto-renewal off: applied at once, the plan's new price, the informational email (J13.16)", async () => {
    const c = await chain({ endsIn: 100 * DAY_MS, autoRenew: false });
    const since = Date.now();
    const r = await propose(c, RAISED);
    expect(r).toMatchObject({
      ok: true,
      status: "applied",
      direction: "increase",
      autoRenew: false,
      extendedTo: null,
    });
    const plan = await planRow(c.plan.id);
    expect(plan.renewalLicensePriceCents).toBe(RAISED);
    expect(plan.renewalAmountTotalCents).toBe(price(RAISED).totalCents);
    expect(plan.renewalPlatformFeeBps).toBe(env.PLATFORM_FEE_BPS);
    // One transaction, one created_at: the order between them is the ids'.
    expect((await auditActionsOn(c.plan.id)).sort()).toEqual([
      "renewal_price.applied",
      "renewal_price.proposed",
    ]);
    const sent = await readLatestEmail({
      to: c.request.buyerEmail,
      template: "renewal-price-proposed",
      since,
    });
    expect(sent.subject).toBe(
      `The renewal price for “${c.title}” is now ${total(RAISED)}`,
    );
    expect(sent.text).toContain("Nothing is charged automatically.");
  });

  it("an increase 45 days or more away: pending, the plan's price at once, the notice email, no extension (J13.15)", async () => {
    const c = await chain({ endsIn: 100 * DAY_MS });
    const since = Date.now();
    const r = await propose(c, RAISED);
    expect(r).toMatchObject({ ok: true, status: "pending", extendedTo: null });
    const [p] = await proposalsOf(c);
    expect(p).toMatchObject({ status: "pending", insideLock: false });
    expect(p?.respondBy?.getTime()).toBe(c.endsAt.getTime());
    expect(p?.windowStartsAt).toBeInstanceOf(Date);
    expect((await planRow(c.plan.id)).renewalLicensePriceCents).toBe(RAISED);
    expect((await termOf(c)).endsAt?.getTime()).toBe(c.endsAt.getTime());
    const sent = await readLatestEmail({
      to: c.request.buyerEmail,
      template: "renewal-price-proposed",
      since,
    });
    expect(sent.subject).toBe(
      `New renewal price for “${c.title}” from ${formatPostDate(c.endsAt)}`,
    );
    expect(sent.text).toContain("You don't need to do anything.");
    expect(sent.text).not.toContain("we've extended your current term");
    const view = (await loadRenewalViews(db, [c.plan.id], new Date())).get(
      c.plan.id,
    );
    expect(view?.displayState).toBe("price_change_pending");
    expect(view?.proposal).toMatchObject({
      appliesOn: c.endsAt.toISOString(),
      extended: false,
      declinableNow: true,
    });
  });

  it("a decrease before the lock applies at once; inside it, from the term after the locked renewal (J13.16)", async () => {
    const before = await chain({ endsIn: 100 * DAY_MS });
    expect(await propose(before, LOWERED)).toMatchObject({
      ok: true,
      status: "applied",
      direction: "decrease",
    });
    expect((await planRow(before.plan.id)).renewalLicensePriceCents).toBe(
      LOWERED,
    );

    const inside = await chain({ endsIn: 30 * DAY_MS, open: true });
    const since = Date.now();
    expect(await propose(inside, LOWERED)).toMatchObject({
      ok: true,
      status: "scheduled",
    });
    expect((await planRow(inside.plan.id)).renewalLicensePriceCents).toBe(
      RENEWAL_AMOUNTS.licensePriceCents,
    );
    const [row] = await rowsOf(inside);
    expect(row?.amountTotalCents).toBe(RENEWAL_AMOUNTS.amountTotalCents);
    const sent = await readLatestEmail({
      to: inside.request.buyerEmail,
      template: "renewal-price-decreased",
      since,
    });
    expect(sent.text).toContain("It applies from the term that starts on");
    // The locked renewal is paid: markRenewalPaid's hook applies it.
    await db.transaction((tx) =>
      applyOpenProposals(tx, inside.plan.id, RENEWALS),
    );
    const [applied] = await proposalsOf(inside);
    expect(applied?.status).toBe("applied");
    expect((await planRow(inside.plan.id)).renewalLicensePriceCents).toBe(
      LOWERED,
    );
  });

  it("an increase under 45 days away: asks first, then extends the term for free and reopens its row at the new price (J13.17)", async () => {
    const c = await chain({ endsIn: 30 * DAY_MS, open: true });
    const [locked] = await rowsOf(c);
    // The earliest end charged 45 days after the notice (Q-249), from the clock before or after the call.
    const chargedAfterNotice = (from: number) =>
      freeExtensionEnd(new Date(from)).getTime();
    const before = Date.now();
    const asked = await propose(c, RAISED);
    expect(asked).toMatchObject({ ok: false, reason: "confirm_extension" });
    if (asked.ok || asked.reason !== "confirm_extension") throw new Error();
    expect(asked.renewalDate.getTime()).toBe(c.endsAt.getTime());
    expect([
      chargedAfterNotice(before),
      chargedAfterNotice(Date.now()),
    ]).toContain(asked.extendTo.getTime());
    expect(await proposalsOf(c)).toEqual([]);
    expect((await termOf(c)).endsAt?.getTime()).toBe(c.endsAt.getTime());

    const since = Date.now();
    const r = await propose(c, RAISED, true);
    if (!r.ok) throw new Error(r.reason);
    expect(r.status).toBe("pending");
    expect([
      chargedAfterNotice(before),
      chargedAfterNotice(Date.now()),
    ]).toContain(r.extendedTo?.getTime());
    const term = await termOf(c);
    expect(term.endsAt?.getTime()).toBe(r.extendedTo?.getTime());
    expect(
      new Date(
        LicenseSnapshotV1Schema.parse(term.snapshot).endsAt ?? 0,
      ).getTime(),
    ).toBe(r.extendedTo?.getTime());
    const [old, reopened] = await rowsOf(c);
    expect(old?.id).toBe(locked?.id);
    expect(old).toMatchObject({
      status: "renewal_canceled",
      statusReason: "superseded",
    });
    expect(reopened).toMatchObject({
      status: "renewal_pending",
      amountTotalCents: price(RAISED).totalCents,
    });
    expect(reopened?.expiresAt?.getTime()).toBe(r.extendedTo?.getTime());
    expect(
      await emailKeysStartingWith(`renewal-locked/${reopened?.id}`),
    ).toEqual([]);
    expect(await auditActionsOn(c.license.id)).toContain("license.extended");
    const [p] = await proposalsOf(c);
    expect(p?.respondBy?.getTime()).toBe(r.extendedTo?.getTime());
    const sent = await readLatestEmail({
      to: c.request.buyerEmail,
      template: "renewal-price-proposed",
      since,
    });
    expect(sent.text).toContain("we've extended your current term to");
  });

  it("after a free extension its reopened row is the lock: a decrease waits for the next term, another increase reprices the row (Q-249)", async () => {
    const c = await chain({ endsIn: 30 * DAY_MS, open: true });
    const r = await propose(c, RAISED, true);
    if (!r.ok) throw new Error(r.reason);
    // The moved end's lock is hours away, but the row already holds the raise.
    expect(await propose(c, LOWERED)).toMatchObject({
      ok: true,
      status: "scheduled",
      extendedTo: null,
    });
    expect((await rowsOf(c)).at(-1)).toMatchObject({
      status: "renewal_pending",
      amountTotalCents: price(RAISED).totalCents,
    });
    expect((await planRow(c.plan.id)).renewalLicensePriceCents).toBe(RAISED);
    // Its charge is still 45 days out: no new extension, the row reopened at the new price.
    const HIGHER = RAISED + 50_000;
    expect(await propose(c, HIGHER)).toMatchObject({
      ok: true,
      status: "pending",
      extendedTo: null,
    });
    const rows = await rowsOf(c);
    expect(rows.filter((x) => x.status === "renewal_pending")).toEqual([
      expect.objectContaining({ amountTotalCents: price(HIGHER).totalCents }),
    ]);
    expect((await termOf(c)).endsAt?.getTime()).toBe(r.extendedTo?.getTime());
  });

  it("refuses with nothing written: the same price, an invalid one, another creator's license, a renewal being charged (J13.17)", async () => {
    const c = await chain({ endsIn: 30 * DAY_MS, open: true });
    expect(await propose(c, RENEWAL_AMOUNTS.licensePriceCents)).toMatchObject({
      ok: false,
      reason: "same_price",
    });
    expect(await propose(c, 999)).toMatchObject({
      ok: false,
      reason: "invalid_price",
      invalid: "below_min",
      currency: "cad",
    });
    expect(await propose(c, 525_050)).toMatchObject({
      ok: false,
      reason: "invalid_price",
      invalid: "not_whole",
    });
    const other = await approvingCreatorWithVideo();
    expect(
      await proposeRenewalPrice(other.actor, {
        licenseId: c.license.id,
        licensePriceCents: RAISED,
      }),
    ).toEqual({ ok: false, reason: "not_found" });
    const [row] = await rowsOf(c);
    await db
      .update(licenseRequest)
      .set({
        stripeAttempt: 1,
        renewalLastDeclineCode: "insufficient_funds",
        renewalNextAttemptAt: new Date(Date.now() + HOUR_MS),
      })
      .where(eq(licenseRequest.id, row?.id ?? ""));
    expect(await propose(c, RAISED, true)).toMatchObject({
      ok: false,
      reason: "renewal_in_progress",
    });
    expect(await proposalsOf(c)).toEqual([]);
    expect((await planRow(c.plan.id)).renewalLicensePriceCents).toBe(
      RENEWAL_AMOUNTS.licensePriceCents,
    );
  });

  it("a newer price supersedes the open one: one open proposal per plan (J13.23)", async () => {
    const c = await chain({ endsIn: 100 * DAY_MS });
    await propose(c, RAISED);
    await propose(c, 550_000);
    expect((await proposalsOf(c)).map((p) => p.status)).toEqual([
      "superseded",
      "pending",
    ]);
    expect((await planRow(c.plan.id)).renewalLicensePriceCents).toBe(550_000);
  });

  it("an ended plan supersedes its open proposal", async () => {
    const c = await chain({ endsIn: 100 * DAY_MS });
    await propose(c, RAISED);
    await db.transaction((tx) =>
      applyPlanTransition(tx, c.plan.id, "revoked", {}, RENEWALS),
    );
    expect((await proposalsOf(c)).map((p) => p.status)).toEqual(["superseded"]);
    expect(await propose(c, 550_000)).toMatchObject({
      ok: false,
      reason: "plan_ended",
    });
  });
});

describe("declineRenewalPrice (J13.15, J13.23; 07 D137; Q-239)", () => {
  it("needs the acknowledgement and the plan's email; then declines, turns auto-renewal off and sends one response", async () => {
    const c = await chain({ endsIn: 30 * DAY_MS, open: true });
    const proposed = await propose(c, RAISED, true);
    if (!proposed.ok) throw new Error(proposed.reason);
    const { proposalId } = proposed;
    const buyer = await buyerOf(c);
    expect(
      await declineRenewalPrice(
        buyer,
        { proposalId, acknowledgedAutoRenewOff: false },
        NO_CONTEXT,
      ),
    ).toEqual({ ok: false, reason: "acknowledgement_required" });
    expect(
      await declineRenewalPrice(
        toBuyerActor({ id: "someone", email: "someone@example.com" }),
        { proposalId, acknowledgedAutoRenewOff: true },
        NO_CONTEXT,
      ),
    ).toEqual({ ok: false, reason: "not_found" });

    const since = Date.now();
    expect(
      await declineRenewalPrice(
        buyer,
        { proposalId, acknowledgedAutoRenewOff: true },
        NO_CONTEXT,
      ),
    ).toEqual({ ok: true });
    const plan = await planRow(c.plan.id);
    expect(plan).toMatchObject({
      autoRenew: false,
      autoRenewOffReason: "price_increase_declined",
    });
    const [p] = await proposalsOf(c);
    expect(p?.status).toBe("declined");
    expect(p?.respondedAt).toBeInstanceOf(Date);
    const consents = await db
      .select({ kind: renewalConsent.kind })
      .from(renewalConsent)
      .where(
        and(
          eq(renewalConsent.renewalPlanId, c.plan.id),
          eq(renewalConsent.renewalPriceProposalId, proposalId),
        ),
      );
    expect(consents).toEqual([{ kind: "price_declined" }]);
    const open = (await rowsOf(c)).at(-1);
    expect(open).toMatchObject({
      status: "renewal_canceled",
      statusReason: "price_increase_not_accepted",
    });
    // The extension stays: the license isn't shortened.
    expect((await termOf(c)).endsAt?.getTime()).toBe(
      proposed.extendedTo?.getTime(),
    );
    const sent = await readLatestEmail({
      to: c.request.buyerEmail,
      template: "renewal-price-response",
      since,
    });
    expect(sent.subject).toBe("You declined the new renewal price");
    expect(sent.text).toContain("Auto-renewal is now off.");
    expect(
      await emailKeysStartingWith(`renewal-price-response/${proposalId}`),
    ).toHaveLength(1);
    expect(
      await declineRenewalPrice(
        buyer,
        { proposalId, acknowledgedAutoRenewOff: true },
        NO_CONTEXT,
      ),
    ).toEqual({ ok: false, reason: "not_actionable" });
  });
});

describe("the renewal reminders after a free extension (J13.17; Q-240)", () => {
  it("go out again for the new renewal date", async () => {
    const c = await chain({ endsIn: 30 * DAY_MS + 2 * HOUR_MS, open: true });
    await runRenewalStepsForPlan(c.plan.id);
    const prefix = `renewal-reminder/${c.license.id}/`;
    expect(await emailKeysStartingWith(prefix)).toEqual([`${prefix}d30`]);
    const r = await propose(c, RAISED, true);
    expect(r).toMatchObject({ ok: true, status: "pending" });
    await runRenewalStepsForPlan(c.plan.id);
    expect(await emailKeysStartingWith(prefix)).toEqual([`${prefix}d30`]);
    // 15 days later the new date's d30 is due.
    await shiftLicense(db, {
      licenseId: c.license.id,
      endsInMs: 30 * DAY_MS + 2 * HOUR_MS,
      appEnv: "test",
    });
    await runRenewalStepsForPlan(c.plan.id);
    expect(await emailKeysStartingWith(prefix)).toEqual([
      `${prefix}d30`,
      `${prefix}d30/x1`,
    ]);
  });
});
