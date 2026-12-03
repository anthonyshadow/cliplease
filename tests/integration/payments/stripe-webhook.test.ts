import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "../../../src/app/api/stripe/webhook/[currency]/route";
import { db } from "../../../src/db/client";
import { stripeEvent } from "../../../src/db/schema";
import type {
  LicenseRequest,
  NewLicenseRequest,
} from "../../../src/db/schema/types";
import { DAY_MS } from "../../../src/lib/time";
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
import {
  AFTER_FAILED,
  dropStderr,
  endStderr,
  recordStderr,
} from "../../helpers/logs";
import {
  emailTemplatesOf,
  licensesOf,
  movementsOf,
  onlyLicense,
} from "../../helpers/request-outcomes";
import {
  offlineStripeDriver,
  type SeenStripeRequest,
  type StripeAnswer,
  signWebhook,
  stripeError,
  stripeFixture,
  v2Account,
  withValues,
} from "../../helpers/stripe-offline";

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

type Json = Record<string, unknown>;

/** The CAD account as these tests see it: its objects by id, and every request the driver sent. */
type Account = {
  paymentIntents: Map<string, Json>;
  sessions: Map<string, Json>;
  transfers: Json[];
  seen: SeenStripeRequest[];
  unhandled: string[];
};

let account: Account;

const list = (data: Json[], url: string): StripeAnswer => ({
  json: { object: "list", data, has_more: false, url },
});

/** Stripe's answers: reads of the model, capture and cancel move a PaymentIntent, a transfer joins its group's list. */
function installAccount(): Account {
  const paymentIntents = new Map<string, Json>();
  const sessions = new Map<string, Json>();
  const transfers: Json[] = [];
  const unhandled: string[] = [];
  const missing = () =>
    stripeError(404, "invalid_request_error", "resource_missing");
  const { driver, seen } = offlineStripeDriver((r) => {
    const [, version, kind, id, verb] = r.path.split("/");
    if (version === "v1" && kind === "payment_intents" && id) {
      const pi = paymentIntents.get(id);
      if (!pi) return missing();
      if (r.method === "GET") return { json: pi };
      if (verb === "capture") {
        const captured = withValues(pi, {
          status: "succeeded",
          "latest_charge.captured": true,
        });
        paymentIntents.set(id, captured);
        return { json: captured };
      }
      if (verb === "cancel") {
        const canceled = withValues(pi, { status: "canceled" });
        paymentIntents.set(id, canceled);
        return { json: canceled };
      }
    }
    if (version === "v1" && kind === "checkout" && id === "sessions" && verb) {
      const session = sessions.get(verb);
      return session ? { json: session } : missing();
    }
    if (version === "v1" && kind === "transfers" && r.method === "GET") {
      const group = r.query.get("transfer_group");
      return list(
        transfers.filter((t) => t.transfer_group === group),
        "/v1/transfers",
      );
    }
    if (version === "v1" && kind === "transfers" && r.method === "POST") {
      const form = new URLSearchParams(r.body);
      // money_movement.stripe_object_id is unique: each transfer is named apart from earlier runs'.
      const transferId = `tr_int_${randomHex(8)}`;
      const transfer = {
        id: transferId,
        object: "transfer",
        amount: Number(form.get("amount")),
        amount_reversed: 0,
        currency: form.get("currency"),
        destination: form.get("destination"),
        source_transaction: form.get("source_transaction"),
        transfer_group: form.get("transfer_group"),
        metadata: {
          license_request_id: form.get("metadata[license_request_id]"),
        },
        reversals: list([], `/v1/transfers/${transferId}/reversals`).json,
      };
      transfers.push(transfer);
      return { json: transfer };
    }
    if (version === "v2" && kind === "core" && id === "accounts" && verb) {
      return v2Account(verb, "active");
    }
    if (r.path === "/v1/balance_settings") {
      return {
        json: {
          object: "balance_settings",
          payments: { debit_negative_balances: true },
        },
      };
    }
    unhandled.push(`${r.method} ${r.path}`);
    return stripeError(400, "invalid_request_error", "offline_unhandled");
  }, env.APP_URL);
  offline.driver = driver;
  offline.driverCalls = 0;
  return { paymentIntents, sessions, transfers, seen, unhandled };
}

beforeEach(() => {
  account = installAccount();
  recordStderr(AFTER_FAILED);
});
afterEach(async () => {
  try {
    await flushAfter();
    endStderr();
    expect(account.unhandled).toEqual([]);
  } finally {
    dropStderr();
    offline.driver = null;
    vi.restoreAllMocks();
  }
});

const piId = (row: LicenseRequest) => `pi_int_${row.id}`;
const chargeId = (row: LicenseRequest) => `ch_int_${row.id}`;
const seconds = (ms: number) => Math.floor(ms / 1000);

/**
 * The request's PaymentIntent as checkout leaves it (spike S3's shape, `latest_charge` expanded): held for the total in
 * the request's currency, grouped for the transfer, authorized now with a 7-day hold; `edits` by path change it.
 */
function holdFor(row: LicenseRequest, edits: Json = {}): Json {
  return withValues(stripeFixture("pi-requires-capture"), {
    id: piId(row),
    status: "requires_capture",
    amount: row.amountTotalCents,
    amount_capturable: row.amountTotalCents,
    currency: row.currency,
    transfer_group: `license-request:${row.id}`,
    metadata: { license_request_id: row.id, app_url: env.APP_URL },
    "latest_charge.id": chargeId(row),
    "latest_charge.payment_intent": piId(row),
    "latest_charge.created": seconds(Date.now()),
    "latest_charge.payment_method_details.card.capture_before": seconds(
      Date.now() + 7 * DAY_MS,
    ),
    "latest_charge.outcome.risk_level": "normal",
    ...edits,
  });
}

/** The request's completed session, and its PaymentIntent (holdFor with `edits`) on the account. */
function paid(row: LicenseRequest, edits: Json = {}): Json {
  const sessionId = row.stripeCheckoutSessionId ?? "";
  const session = {
    id: sessionId,
    object: "checkout.session",
    client_reference_id: row.id,
    payment_intent: piId(row),
    amount_total: row.amountTotalCents,
    currency: row.currency,
    status: "complete",
    url: null,
    expires_at: seconds(Date.now() + DAY_MS),
    metadata: { license_request_id: row.id, app_url: env.APP_URL },
  };
  account.sessions.set(sessionId, session);
  account.paymentIntents.set(piId(row), holdFor(row, edits));
  return session;
}

/** A Stripe event's body: `object` as its data.object, test mode unless said. */
function eventBody(type: string, object: Json, livemode = false): string {
  return JSON.stringify({
    id: `evt_int_${randomUUID()}`,
    object: "event",
    api_version: "2026-09-30.endive",
    created: seconds(Date.now()),
    livemode,
    type,
    data: { object },
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
  });
}

/** The PaymentIntent as an event carries it: `latest_charge` unexpanded. */
const piObject = (row: LicenseRequest): Json => ({
  ...(account.paymentIntents.get(piId(row)) ?? {}),
  latest_charge: chargeId(row),
});

/** POSTs `body` to the route for `currency` with `signature` (none when null): the response and whether the body was read. */
async function deliver(
  body: string,
  {
    currency = "cad",
    signature,
  }: { currency?: string; signature?: string | null } = {},
) {
  const headers = new Headers({ "content-type": "application/json" });
  const header = signature === undefined ? await signWebhook(body) : signature;
  if (header) headers.set("stripe-signature", header);
  const request = new Request(`${env.APP_URL}/api/stripe/webhook/${currency}`, {
    method: "POST",
    headers,
    body,
  });
  const response = await POST(request, {
    params: Promise.resolve({ currency }),
  });
  return {
    status: response.status,
    text: await response.text(),
    bodyRead: request.bodyUsed,
  };
}

/** The outcome the route answered with, after its 200. */
async function outcomeOf(body: string): Promise<string> {
  const response = await deliver(body);
  expect(response.status).toBe(200);
  return (JSON.parse(response.text) as { outcome: string }).outcome;
}

const eventIdOf = (body: string): string =>
  (JSON.parse(body) as { id: string }).id;

async function storedEvent(id: string) {
  const [row] = await db
    .select()
    .from(stripeEvent)
    .where(eq(stripeEvent.id, id));
  return row;
}

/** The driver's POSTs to `suffix` (capture, cancel, transfers): their idempotency key and form. */
const posts = (suffix: string) =>
  account.seen
    .filter((r) => r.method === "POST" && r.path.endsWith(suffix))
    .map((r) => ({
      key: r.headers.get("idempotency-key"),
      form: Object.fromEntries(new URLSearchParams(r.body)),
    }));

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
    expect(await storedEvent(eventIdOf(body))).toBeUndefined();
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
    expect(await storedEvent(eventIdOf(body))).toBeUndefined();
    expect((await requestRow(row.id)).status).toBe("checkout_pending");
  });

  it("answers a live-mode event with 400 and stores nothing", async () => {
    const { row } = await pendingRequest();
    const body = eventBody("checkout.session.completed", paid(row), true);
    expect(await deliver(body)).toMatchObject({
      status: 400,
      text: "Live events not accepted",
    });
    expect(await storedEvent(eventIdOf(body))).toBeUndefined();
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
    expect(await storedEvent(eventIdOf(body))).toBeUndefined();
    expect((await requestRow(row.id)).status).toBe("checkout_pending");
    expect(account.seen).toEqual([]);
  });

  it("stores a type it doesn't handle as ignored", async () => {
    const body = eventBody("charge.refunded", { id: "ch_int_other" });
    expect(await outcomeOf(body)).toBe("ignored");
    expect(await storedEvent(eventIdOf(body))).toMatchObject({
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
    expect(await storedEvent(eventIdOf(body))).toMatchObject({
      type: "checkout.session.completed",
      platformCurrency: "cad",
      licenseRequestId: row.id,
      attempts: 1,
      processedAt: expect.any(Date),
    });
    expect(await transitionsTo(row.id, "awaiting_approval")).toHaveLength(1);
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
    expect(posts("/cancel")).toEqual([]);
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
    expect(posts("/cancel")).toEqual([]);
    expect(posts("/capture")).toEqual([]);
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
    expect(await storedEvent(eventIdOf(body))).toMatchObject({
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
      expect(posts(`/v1/payment_intents/${piId(row)}/cancel`)).toEqual([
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
    expect(posts(`/v1/payment_intents/${piId(row)}/capture`)).toEqual([
      { key: `pi-capture:${row.id}:1`, form: {} },
    ]);
    expect(posts("/v1/transfers")).toEqual([
      {
        key: `transfer:${row.id}:1`,
        form: {
          amount: "157500",
          currency: "cad",
          destination: creator.stripeAccountId,
          source_transaction: chargeId(row),
          transfer_group: `license-request:${row.id}`,
          "metadata[license_request_id]": row.id,
        },
      },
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
    expect(posts("/capture")).toEqual([]);
    expect(posts("/v1/transfers")).toEqual([]);
    expect(await licensesOf(row.id)).toEqual([]);
  });
});
