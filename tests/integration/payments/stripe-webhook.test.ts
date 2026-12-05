import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../../src/db/client";
import { stripeEvent } from "../../../src/db/schema";
import type {
  LicenseRequest,
  NewLicenseRequest,
} from "../../../src/db/schema/types";
import { MINUTE_MS } from "../../../src/lib/time";
import { env } from "../../../src/server/env";
import type { PaymentsDriver } from "../../../src/server/payments/driver";
import { flushAfter } from "../../helpers/after";
import {
  AUTO_REQUEST,
  approvingCreatorWithVideo,
  pendingCheckoutRequest,
} from "../../helpers/approval-fixtures";
import { auditsOf } from "../../helpers/connect-flow";
import { randomHex, requestRow } from "../../helpers/factories";
import { AFTER_FAILED, recordStderr } from "../../helpers/logs";
import {
  emailTemplatesOf,
  licensesOf,
  movementsOf,
  onlyLicense,
} from "../../helpers/request-outcomes";
import { finishRecordedTest } from "../../helpers/scripted-suite";
import {
  chargeId,
  holdFor,
  type Json,
  piId,
  type StripeAccount,
  stripeAccount,
  transferPost,
} from "../../helpers/stripe-account";
import {
  completedSession,
  deliver,
  eventBody,
  eventIdOf,
  storedEvent,
} from "../../helpers/stripe-events";
import { signWebhook } from "../../helpers/stripe-offline";

// The Stripe webhook route (P25; 02 §8.1; 07 D24, D25, D32, D51, D74, D81, D95, D96, D107; owner answer Q-266) on the
// test database: bodies signed with the async helper and the CAD account's secret, verified by the Stripe driver, whose
// calls to Stripe are answered in process from a small model of the account (PaymentIntents, sessions, transfers).

const offline = vi.hoisted(() => ({
  driver: null as PaymentsDriver | null,
  driverCalls: 0,
}));
vi.mock("@/server/payments/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/payments/registry")>()),
  paymentsDriver: () => {
    offline.driverCalls += 1;
    if (!offline.driver) throw new Error("no offline Stripe driver installed");
    return offline.driver;
  },
}));

// after() runs at once: the authorization's emails, auto-approve's capture and the transfer it schedules.
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (await import("../../helpers/after")).runAfter,
}));

let account: StripeAccount;

/** A fresh account whose driver the registry hands out. */
function installAccount(): StripeAccount {
  const installed = stripeAccount();
  offline.driver = installed.driver;
  offline.driverCalls = 0;
  return installed.account;
}

beforeEach(() => {
  account = installAccount();
  recordStderr(AFTER_FAILED);
});
afterEach(async () => {
  try {
    await finishRecordedTest();
    expect(account.unhandled).toEqual([]);
  } finally {
    offline.driver = null;
  }
});

/** The request's completed session, and its PaymentIntent (holdFor with `edits`) on the account. */
const paid = (row: LicenseRequest, edits: Json = {}): Json =>
  completedSession(account, row, holdFor(row, edits));

/** The PaymentIntent as an event carries it: `latest_charge` unexpanded. */
const piObject = (row: LicenseRequest): Json => ({
  ...(account.paymentIntents.get(piId(row)) ?? {}),
  latest_charge: chargeId(row),
});

/** The outcome the route answered with, after its 200. */
async function outcomeOf(body: string): Promise<string> {
  const response = await deliver(body);
  expect(response.status).toBe(200);
  return (JSON.parse(response.text) as { outcome: string }).outcome;
}

const transitionsTo = async (id: string, to: string) =>
  (await auditsOf(id, "license_request.transition")).filter(
    ({ data }) => data.to === to,
  );

/** A checkout_pending request at the J4.7 quote on a creator whose Stripe account pays out. */
async function pendingRequest(overrides: Partial<NewLicenseRequest> = {}) {
  const { creator, live } = await approvingCreatorWithVideo({
    stripeAccountId: `acct_int${randomHex(6)}`,
  });
  const { row } = await pendingCheckoutRequest(live, {
    ...AUTO_REQUEST,
    autoApprove: false,
    stripeCheckoutSessionId: `cs_int_${randomHex(8)}`,
    ...overrides,
  });
  return { row, creator };
}

describe("the route's gate (07 D51, D96, D107)", () => {
  it.each(["usd", "eur"])(
    "answers /%s with 404 before reading the body or asking for a driver",
    async (currency) => {
      const body = eventBody("checkout.session.completed", {});
      const response = await deliver(body, { currency });
      expect(response).toEqual({
        status: 404,
        text: "Not found",
        bodyRead: false,
      });
      expect(offline.driverCalls).toBe(0);
    },
  );

  it("answers a missing signature with 400 Missing signature", async () => {
    const body = eventBody("checkout.session.completed", {});
    const response = await deliver(body, { signature: null });
    expect(response).toMatchObject({ status: 400, text: "Missing signature" });
    expect(await storedEvent(body)).toBeUndefined();
  });

  it("answers a bad signature, or one made with another account's secret, with 400 and stores nothing", async () => {
    const { row } = await pendingRequest();
    const body = eventBody("checkout.session.completed", paid(row));
    for (const signature of [
      "t=1,v1=not-a-signature",
      await signWebhook(body, "whsec_another_account"),
    ]) {
      expect(await deliver(body, { signature })).toMatchObject({
        status: 400,
        text: "Invalid signature",
      });
    }
    expect(await storedEvent(body)).toBeUndefined();
    expect((await requestRow(row.id)).status).toBe("checkout_pending");
  });

  it("answers a live-mode event with 400 and stores nothing", async () => {
    const { row } = await pendingRequest();
    const body = eventBody("checkout.session.completed", paid(row), true);
    expect(await deliver(body)).toMatchObject({
      status: 400,
      text: "Live events not accepted",
    });
    expect(await storedEvent(body)).toBeUndefined();
  });

  it("ignores another environment's event (its app_url) without touching the database", async () => {
    const { row } = await pendingRequest();
    const session = paid(row);
    const body = eventBody("checkout.session.completed", {
      ...session,
      metadata: {
        license_request_id: row.id,
        app_url: "https://staging.example.test",
      },
    });
    expect(await outcomeOf(body)).toBe("ignored");
    expect(await storedEvent(body)).toBeUndefined();
    expect((await requestRow(row.id)).status).toBe("checkout_pending");
    expect(account.seen).toEqual([]);
  });

  it("stores a type it doesn't handle as ignored", async () => {
    const body = eventBody("charge.refunded", { id: "ch_int_other" });
    expect(await outcomeOf(body)).toBe("ignored");
    expect(await storedEvent(body)).toMatchObject({
      type: "charge.refunded",
      platformCurrency: "cad",
      processedAt: expect.any(Date),
    });
  });
});

describe("authorization through the route (02 §8.1 row 1; 07 D24, D32, D74, D95)", () => {
  it("processes an event once: the redelivery is a duplicate, and the stored event is the CAD account's", async () => {
    const { row } = await pendingRequest();
    const body = eventBody("checkout.session.completed", paid(row));
    expect(await outcomeOf(body)).toBe("processed");
    expect(await outcomeOf(body)).toBe("duplicate");
    expect(await requestRow(row.id)).toMatchObject({
      status: "awaiting_approval",
      stripePaymentIntentId: piId(row),
      stripeChargeId: chargeId(row),
    });
    expect(await storedEvent(body)).toMatchObject({
      type: "checkout.session.completed",
      platformCurrency: "cad",
      licenseRequestId: row.id,
      attempts: 1,
      processedAt: expect.any(Date),
    });
    expect(await transitionsTo(row.id, "awaiting_approval")).toHaveLength(1);
  });

  it("leases the claim (AUDIT-014): a delivery while another holds the event is 409 in_progress; a stale or failed one is taken again", async () => {
    const { row } = await pendingRequest();
    const body = eventBody("checkout.session.completed", paid(row));
    const claimedAgo = (
      event: string,
      ms: number,
      lastError: string | null = null,
    ) => {
      const updatedAt = new Date(Date.now() - ms);
      return db
        .insert(stripeEvent)
        .values({
          id: eventIdOf(event),
          platformCurrency: "cad",
          type: "checkout.session.completed",
          livemode: false,
          lastError,
          updatedAt,
        })
        .onConflictDoUpdate({
          target: stripeEvent.id,
          set: { lastError, updatedAt },
        });
    };

    await claimedAgo(body, MINUTE_MS);
    const held = await deliver(body);
    expect(held.status).toBe(409);
    expect(JSON.parse(held.text)).toEqual({ outcome: "in_progress" });
    expect(await storedEvent(body)).toMatchObject({
      attempts: 1,
      processedAt: null,
    });
    expect((await requestRow(row.id)).status).toBe("checkout_pending");

    await claimedAgo(body, MINUTE_MS, "Error");
    expect(await outcomeOf(body)).toBe("processed");
    expect(await storedEvent(body)).toMatchObject({
      attempts: 2,
      lastError: null,
      processedAt: expect.any(Date),
    });
    expect((await requestRow(row.id)).status).toBe("awaiting_approval");

    const other = await pendingRequest();
    const stale = eventBody("checkout.session.completed", paid(other.row));
    await claimedAgo(stale, 3 * MINUTE_MS);
    expect(await outcomeOf(stale)).toBe("processed");
    expect(await storedEvent(stale)).toMatchObject({ attempts: 2 });
  });

  it("takes the PaymentIntent's event before the session's: one transition, then a no-op", async () => {
    const { row } = await pendingRequest();
    const session = paid(row);
    const early = eventBody(
      "payment_intent.amount_capturable_updated",
      piObject(row),
    );
    expect(await outcomeOf(early)).toBe("processed");
    expect((await requestRow(row.id)).status).toBe("awaiting_approval");
    const late = eventBody("checkout.session.completed", session);
    expect(await outcomeOf(late)).toBe("processed");
    expect(await transitionsTo(row.id, "awaiting_approval")).toHaveLength(1);
    expect(await auditsOf(row.id, "license_request.ignored_event")).toEqual([
      {
        data: { from: "awaiting_approval", event: "authorized" },
        actorType: "stripe",
      },
    ]);
    expect(account.posts("/cancel")).toEqual([]);
  });

  it("flags a PaymentIntent captured while the request is still in checkout, once, and changes nothing (owner answer Q-266)", async () => {
    const { row } = await pendingRequest();
    paid(row, { status: "succeeded", "latest_charge.captured": true });
    // Stripe's event, then the same charge found again by another delivery: one flag.
    const succeeded = () =>
      eventBody("payment_intent.succeeded", piObject(row));
    expect(await outcomeOf(succeeded())).toBe("processed");
    expect(await outcomeOf(succeeded())).toBe("processed");
    expect(await requestRow(row.id)).toMatchObject({
      status: "checkout_pending",
      stripePaymentIntentId: null,
    });
    expect(await auditsOf(row.id, "license_request.money_moved_late")).toEqual([
      {
        data: {
          piStatus: "succeeded",
          status: "checkout_pending",
          amountCents: row.amountTotalCents,
          currency: "cad",
          fields: [],
          paymentIntentId: piId(row),
        },
        actorType: "stripe",
      },
    ]);
    expect(await licensesOf(row.id)).toEqual([]);
    expect(account.posts("/cancel")).toEqual([]);
    expect(account.posts("/capture")).toEqual([]);
  });

  it("ignores an event for a request it doesn't know, storing it processed", async () => {
    const { row } = await pendingRequest();
    const session = paid(row);
    const stranger = randomUUID();
    const body = eventBody("checkout.session.completed", {
      ...session,
      id: `cs_int_${randomHex(8)}`,
      client_reference_id: stranger,
      metadata: { license_request_id: stranger, app_url: env.APP_URL },
    });
    expect(await outcomeOf(body)).toBe("ignored");
    expect(await storedEvent(body)).toMatchObject({
      platformCurrency: "cad",
      licenseRequestId: null,
      processedAt: expect.any(Date),
    });
    expect((await requestRow(row.id)).status).toBe("checkout_pending");
  });

  it.each([
    ["an amount other than the total", { amount: 173_249 }, ["amountCents"]],
    ["another currency", { currency: "usd" }, ["currency"]],
    [
      "a destination (transfer_data)",
      { transfer_data: { destination: "acct_int_elsewhere", amount: null } },
      ["destination"],
    ],
    [
      "an application fee",
      { application_fee_amount: 17_325 },
      ["applicationFeeCents"],
    ],
    [
      "another transfer group",
      { transfer_group: "license-request:other" },
      ["transferGroup"],
    ],
  ] as const)(
    "abandons a hold with %s as amount_mismatch, then cancels it after the commit",
    async (_, edits, fields) => {
      const { row } = await pendingRequest();
      const body = eventBody("checkout.session.completed", paid(row, edits));
      expect(await outcomeOf(body)).toBe("processed");
      expect(await requestRow(row.id)).toMatchObject({
        status: "abandoned",
        statusReason: "amount_mismatch",
        stripePaymentIntentId: piId(row),
        authorizedAt: null,
        stripeAttempt: 1,
      });
      expect(await auditsOf(row.id, "license_request.amount_mismatch")).toEqual(
        [{ data: { fields }, actorType: "stripe" }],
      );
      expect(account.posts(`/v1/payment_intents/${piId(row)}/cancel`)).toEqual([
        {
          key: `pi-cancel:${row.id}:amount_mismatch:1`,
          form: { cancellation_reason: "abandoned" },
        },
      ]);
      expect(account.paymentIntents.get(piId(row))?.status).toBe("canceled");
    },
  );
});

describe("auto-approve through the route (02 §8.1; 07 D74, D75, D81; spike S8's [int] half)", () => {
  it("captures a normal-risk hold in after(), issues the license, then pays the creator in cad from the charge", async () => {
    const { row, creator } = await pendingRequest({ autoApprove: true });
    const body = eventBody("checkout.session.completed", paid(row));
    expect(await outcomeOf(body)).toBe("processed");
    await flushAfter();

    expect(await requestRow(row.id)).toMatchObject({
      status: "approved",
      autoApproveFallbackAt: null,
    });
    await onlyLicense(row.id);
    expect(account.posts(`/v1/payment_intents/${piId(row)}/capture`)).toEqual([
      { key: `pi-capture:${row.id}:1`, form: {} },
    ]);
    expect(account.posts("/v1/transfers")).toEqual([
      transferPost({
        requestId: row.id,
        amountCents: 157_500,
        destination: creator.stripeAccountId,
        sourceCharge: chargeId(row),
      }),
    ]);
    expect(await movementsOf(row.id)).toMatchObject([
      {
        kind: "creator_transfer",
        status: "succeeded",
        currency: "cad",
        amountCents: 157_500,
        stripeObjectId: account.transfers[0]?.id,
      },
    ]);
  });

  it("falls back to the creator for an elevated-risk hold: nothing captured, request-new queued", async () => {
    const { row } = await pendingRequest({ autoApprove: true });
    const body = eventBody(
      "checkout.session.completed",
      paid(row, { "latest_charge.outcome.risk_level": "elevated" }),
    );
    expect(await outcomeOf(body)).toBe("processed");
    await flushAfter();

    expect(await requestRow(row.id)).toMatchObject({
      status: "awaiting_approval",
      autoApproveFallbackAt: expect.any(Date),
    });
    expect(await emailTemplatesOf(row.id)).toEqual([
      "request-new",
      "request-received",
    ]);
    expect(account.posts("/capture")).toEqual([]);
    expect(account.posts("/v1/transfers")).toEqual([]);
    expect(await licensesOf(row.id)).toEqual([]);
  });
});
