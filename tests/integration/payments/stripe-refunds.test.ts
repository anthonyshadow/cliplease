import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { License, MoneyMovement } from "../../../src/db/schema/types";
import type {
  Currency,
  MoneyMovementKind,
  RevokedReason,
} from "../../../src/lib/domain/values";
import { env } from "../../../src/server/env";
import { revokeLicense } from "../../../src/server/licensing/issue";
import { retryMoneyMovement } from "../../../src/server/licensing/money";
import type { PaymentsDriver } from "../../../src/server/payments/driver";
import { flushAfter } from "../../helpers/after";
import {
  approvingCreatorWithVideo,
  authorizeRequest,
  PAID_SOCIAL_YEAR_WORLDWIDE,
  pendingCheckoutRequest,
} from "../../helpers/approval-fixtures";
import { newAdmin, randomHex, requestRow } from "../../helpers/factories";
import { AFTER_FAILED, recordStderr } from "../../helpers/logs";
import { approve } from "../../helpers/request-flow";
import { movementsOf, onlyLicense } from "../../helpers/request-outcomes";
import { finishRecordedTest } from "../../helpers/scripted-suite";
import {
  chargeId,
  holdFor,
  piId,
  type StripeAccount,
  stripeAccount,
} from "../../helpers/stripe-account";
import { stripeError } from "../../helpers/stripe-offline";
import {
  auditsFor,
  cronSweep,
  PRICE,
  touchedMinutesAgo,
} from "../../helpers/transfer-fixtures";

// P21b's revoke and automatic refund (01 A.5, A.6; 03 §5.5; 07 D75, D86; owner answers OQ-13, Q-206) running over the
// Stripe driver (P25b): the license is approved and paid out on a small model of the CAD account, then revoked; the
// refund (the request's total) and the take-back (the creator's transfer) reach Stripe as P25b sends them, and Stripe's
// refusals come back as the driver sorts them (research §4.3, §4.4).

const offline = vi.hoisted(() => ({
  driver: null as PaymentsDriver | null,
  currencies: [] as Currency[],
}));
vi.mock("@/server/payments/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/payments/registry")>()),
  paymentsDriver: (currency: Currency) => {
    offline.currencies.push(currency);
    if (!offline.driver) throw new Error("no offline Stripe driver installed");
    return offline.driver;
  },
}));

// after() runs at once: approve's transfer, and the revoke's refund and take-back.
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (await import("../../helpers/after")).runAfter,
}));

let account: StripeAccount;

beforeEach(() => {
  const installed = stripeAccount();
  offline.driver = installed.driver;
  offline.currencies = [];
  account = installed.account;
  recordStderr(AFTER_FAILED);
});
afterEach(async () => {
  try {
    await finishRecordedTest();
    expect(account.unhandled).toEqual([]);
    expect(new Set(offline.currencies)).toEqual(new Set(["cad"]));
  } finally {
    offline.driver = null;
  }
});

const TOTAL = PAID_SOCIAL_YEAR_WORLDWIDE.amountTotalCents;

/** A license approved on the account: J4.7's request held, captured and its creator paid; Stripe's ids for it. */
async function paidOutLicense() {
  const { creator, actor, live } = await approvingCreatorWithVideo({
    stripeAccountId: `acct_int${randomHex(6)}`,
  });
  const { row } = await pendingCheckoutRequest(
    live,
    PAID_SOCIAL_YEAR_WORLDWIDE,
  );
  account.paymentIntents.set(piId(row), holdFor(row));
  await authorizeRequest(row.id, {
    paymentIntentId: piId(row),
    chargeId: chargeId(row),
  });
  await approve(row.id, actor);
  await flushAfter();
  const transfer = account.transfers.at(-1);
  if (typeof transfer?.id !== "string") throw new Error("no transfer");
  expect(transfer).toMatchObject({
    amount: PRICE,
    destination: creator.stripeAccountId,
  });
  const [license, admin] = await Promise.all([onlyLicense(row.id), newAdmin()]);
  return { id: row.id, pi: piId(row), transferId: transfer.id, license, admin };
}

type Paid = Awaited<ReturnType<typeof paidOutLicense>>;

/** revokeLicense, which must revoke now; its refund and take-back run after it, as after() runs them. */
async function revoke(
  paid: Paid,
  reason: RevokedReason = "issued_in_error",
): Promise<void> {
  expect(await revokeLicense(paid.admin, paid.license.id, reason)).toEqual({
    ok: true,
    changed: true,
  });
  await flushAfter();
}

/** The request's movements by kind. */
async function moneyOf(
  requestId: string,
): Promise<Partial<Record<MoneyMovementKind, MoneyMovement>>> {
  return Object.fromEntries(
    (await movementsOf(requestId)).map((row) => [row.kind, row]),
  );
}

/** A movement given back (or found given back) with Stripe's `id`. */
const returned = (
  stripeObjectId: string,
  amountCents: number,
  attempt = 1,
) => ({
  status: "succeeded",
  stripeObjectId,
  amountCents,
  currency: "cad",
  attempt,
  claimedAt: null,
  lastError: null,
});

const REFUNDS = "/v1/refunds";
const reversalsOf = (paid: Paid) =>
  `/v1/transfers/${paid.transferId}/reversals`;

/** What the revoke's refund and take-back carry (07 D86). */
const revokeMetadata = (id: string) => ({
  "metadata[license_request_id]": id,
  "metadata[cause]": "admin_revoke",
  "metadata[app_url]": env.APP_URL,
});

/** The license's audits of `actions`. */
const licenseAudits = (l: License, actions: readonly string[]) =>
  auditsFor("license", l.id, actions);

/** The newest refund or reversal on the account: Stripe's id. */
const newestId = (objects: Record<string, unknown>[]): string =>
  String(objects[0]?.id);

/** The newest reversal of `paid`'s transfer on the account: Stripe's id. */
const newestReversal = (paid: Paid) =>
  newestId(account.reversals.get(paid.transferId) ?? []);

/** The refund reached Stripe before the take-back (07 D86's order). */
function expectRefundBeforeTakeBack(paid: Paid) {
  const order = account.seen
    .filter((r) => r.method === "POST")
    .map((r) => r.path);
  expect(order.indexOf(REFUNDS)).toBeLessThan(order.indexOf(reversalsOf(paid)));
}

describe("a revoke's refund and take-back on Stripe (07 D86; owner answer OQ-13)", () => {
  it("refunds the whole payment, then takes the creator's transfer back, each once under the domain's key", async () => {
    const paid = await paidOutLicense();
    const statusBefore = (await requestRow(paid.id)).status;
    await revoke(paid);

    expect(account.posts(REFUNDS)).toEqual([
      {
        key: `refund:${paid.id}:1`,
        form: { payment_intent: paid.pi, ...revokeMetadata(paid.id) },
      },
    ]);
    expect(account.posts(reversalsOf(paid))).toEqual([
      { key: `transfer-reversal:${paid.id}:1`, form: revokeMetadata(paid.id) },
    ]);
    expectRefundBeforeTakeBack(paid);

    const money = await moneyOf(paid.id);
    expect(money.buyer_refund).toMatchObject(
      returned(newestId(account.refunds), TOTAL),
    );
    expect(money.transfer_reversal).toMatchObject(
      returned(newestReversal(paid), PRICE),
    );
    expect(money.creator_transfer).toMatchObject(
      returned(paid.transferId, PRICE),
    );
    expect(account.refunds).toHaveLength(1);
    expect(account.refunds[0]).toMatchObject({
      amount: TOTAL,
      currency: "cad",
    });
    expect(transferOf(paid)).toMatchObject({
      amount_reversed: PRICE,
      reversed: true,
    });

    expect((await requestRow(paid.id)).status).toBe(statusBefore);
    const after = await onlyLicense(paid.id);
    expect({
      ...after,
      revokedAt: null,
      revokedReason: null,
      revokedNote: null,
      revokedByUserId: null,
      updatedAt: paid.license.updatedAt,
    }).toEqual(paid.license);
    expect(after).toMatchObject({
      revokedReason: "issued_in_error",
      revokedByUserId: paid.admin.userId,
    });
  });

  it("finishes a payment refunded first in the Dashboard with that refund, and still takes the transfer back", async () => {
    const paid = await paidOutLicense();
    account.refundOutside(paid.pi);
    const dashboardRefund = newestId(account.refunds);
    await revoke(paid);

    expect(account.posts(REFUNDS)).toEqual([]);
    expect(account.refunds).toHaveLength(1);
    const money = await moneyOf(paid.id);
    expect(money.buyer_refund).toMatchObject(returned(dashboardRefund, TOTAL));
    expect(account.posts(reversalsOf(paid))).toHaveLength(1);
    expect(money.transfer_reversal).toMatchObject({ status: "succeeded" });
  });

  it("finishes with the Dashboard's refund when it lands between the read and the call: Stripe's refusal is read, never retried", async () => {
    const paid = await paidOutLicense();
    account.next(`POST ${REFUNDS}`, () => account.refundOutside(paid.pi));
    await revoke(paid);

    expect(account.posts(REFUNDS)).toHaveLength(1);
    expect(account.refunds).toHaveLength(1);
    expect(account.refunds[0]?.metadata).toEqual({});
    expect((await moneyOf(paid.id)).buyer_refund).toMatchObject(
      returned(newestId(account.refunds), TOTAL),
    );
  });

  it("fails a disputed charge's refund for the admin, and the take-back still runs after it (research §4.2)", async () => {
    const paid = await paidOutLicense();
    account.next(
      `POST ${REFUNDS}`,
      stripeError(400, "invalid_request_error", "charge_disputed"),
    );
    await revoke(paid, "rights_claim");

    const money = await moneyOf(paid.id);
    expect(money.buyer_refund).toMatchObject({
      status: "failed",
      lastError: "charge_disputed",
      claimedAt: null,
    });
    expect(
      await licenseAudits(paid.license, ["license.refund_failed"]),
    ).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({
          code: "charge_disputed",
          amountCents: TOTAL,
        }),
      }),
    ]);
    expect(money.transfer_reversal).toMatchObject({ status: "succeeded" });
    expectRefundBeforeTakeBack(paid);
  });

  it("lets a transient refund go for the sweep, which refunds under the next attempt's key", async () => {
    const paid = await paidOutLicense();
    account.next(`POST ${REFUNDS}`, stripeError(503, "api_error"));
    await revoke(paid);

    expect((await moneyOf(paid.id)).buyer_refund).toMatchObject({
      status: "pending",
      claimedAt: null,
      attempt: 1,
    });
    expect(account.refunds).toEqual([]);

    await touchedMinutesAgo(paid.id, 11, "buyer_refund");
    await cronSweep();
    await flushAfter();
    expect(account.posts(REFUNDS).map((p) => p.key)).toEqual([
      `refund:${paid.id}:1`,
      `refund:${paid.id}:2`,
    ]);
    expect((await moneyOf(paid.id)).buyer_refund).toMatchObject(
      returned(newestId(account.refunds), TOTAL, 2),
    );
  });

  it("fails a take-back Stripe refuses for the creator's balance, leaves the refund alone, and the admin's Retry sends it", async () => {
    const paid = await paidOutLicense();
    account.next(
      `POST ${reversalsOf(paid)}`,
      stripeError(400, "invalid_request_error", "balance_insufficient"),
    );
    await revoke(paid);

    const money = await moneyOf(paid.id);
    expect(money.transfer_reversal).toMatchObject({
      status: "failed",
      lastError: "balance_insufficient",
    });
    expect(money.buyer_refund).toMatchObject(
      returned(newestId(account.refunds), TOTAL),
    );
    expect(
      await licenseAudits(paid.license, ["license.reversal_failed"]),
    ).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({
          code: "balance_insufficient",
          amountCents: PRICE,
        }),
      }),
    ]);

    const failed = money.transfer_reversal;
    if (!failed) throw new Error("no transfer_reversal");
    expect(await retryMoneyMovement(paid.admin, failed.id)).toEqual({
      outcome: "succeeded",
    });
    expect(account.posts(reversalsOf(paid)).map((p) => p.key)).toEqual([
      `transfer-reversal:${paid.id}:1`,
      `transfer-reversal:${paid.id}:2`,
    ]);
    expect((await moneyOf(paid.id)).transfer_reversal).toMatchObject(
      returned(newestReversal(paid), PRICE, 2),
    );
    expect(account.posts(REFUNDS)).toHaveLength(1);
  });

  it("finishes a transfer reversed already with its reversal: found first, or refused and read", async () => {
    const before = await paidOutLicense();
    account.reverseOutside(before.transferId);
    const outside = newestReversal(before);
    await revoke(before);
    expect(account.posts(reversalsOf(before))).toEqual([]);
    expect((await moneyOf(before.id)).transfer_reversal).toMatchObject(
      returned(outside, PRICE),
    );

    const racing = await paidOutLicense();
    account.next(`POST ${reversalsOf(racing)}`, () =>
      account.reverseOutside(racing.transferId),
    );
    await revoke(racing);
    expect(account.posts(reversalsOf(racing))).toHaveLength(1);
    expect(account.seen.map((r) => `${r.method} ${r.path}`)).toEqual(
      expect.arrayContaining([
        `GET /v1/transfers/${racing.transferId}`,
        `GET /v1/transfers/${racing.transferId}/reversals`,
      ]),
    );
    expect((await moneyOf(racing.id)).transfer_reversal).toMatchObject(
      returned(newestReversal(racing), PRICE),
    );
  });

  it("refunds nothing for a payment reversed already, and takes the transfer back once (J9.6)", async () => {
    const paid = await paidOutLicense();
    account.refundOutside(paid.pi);
    await revoke(paid, "payment_reversed");

    expect(account.posts(REFUNDS)).toEqual([]);
    const money = await moneyOf(paid.id);
    expect(money.buyer_refund).toBeUndefined();
    expect(account.posts(reversalsOf(paid))).toHaveLength(1);
    expect(money.transfer_reversal).toMatchObject({ status: "succeeded" });
  });
});

/** `paid`'s transfer as the account has it now. */
const transferOf = (paid: Paid) =>
  account.transfers.find((t) => t.id === paid.transferId);
