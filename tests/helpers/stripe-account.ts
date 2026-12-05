import type { LicenseRequest, RenewalPlan } from "../../src/db/schema/types";
import { DAY_MS } from "../../src/lib/time";
import { env } from "../../src/server/env";
import { STRIPE_NETWORK_RETRIES } from "../../src/server/payments/stripe-driver";
import { randomHex } from "./factories";
import {
  list,
  lostConnection,
  offlineStripeDriver,
  type SeenStripeRequest,
  type StripeAnswer,
  stripeError,
  stripeFixture,
  v2Account,
  withValues,
} from "./stripe-offline";
import { txDepth } from "./tx-depth";

// A small model of the CAD platform account for [int] tests on the Stripe driver (P25, P25b, P25c, P25d): its
// PaymentIntents, sessions, transfers, refunds, reversals and saved cards by id, answered in process by an offline
// client. Capture and cancel move a PaymentIntent, a transfer joins its group's list, a refund gives the payment back in
// full and a reversal takes the transfer back in full; a second of either is refused as Stripe refuses it (spike S6). A
// session is created open, expires only while open (spike R8) and is paid as the buyer would pay it (paySession, spike
// R7); an off-session renewal charge succeeds at once on the Customer's card (spike R3); a card detached twice is
// refused as spike R2 recorded.

export type Json = Record<string, unknown>;

/** The account as tests see it: its objects, every request the driver sent, and any it had no answer for. */
export type StripeAccount = {
  paymentIntents: Map<string, Json>;
  sessions: Map<string, Json>;
  transfers: Json[];
  /** Every refund, newest first, as Stripe lists them. */
  refunds: Json[];
  /** Each transfer's reversals by transfer id, newest first. */
  reversals: Map<string, Json[]>;
  seen: SeenStripeRequest[];
  /** The routes the driver called inside a db.transaction (tx-depth.ts; none unless trackTransactions runs). */
  inTransaction: string[];
  unhandled: string[];
  /** The driver's POSTs to a path ending in `suffix`, in order: their idempotency key and form. */
  posts(suffix: string): { key: string | null; form: Record<string, string> }[];
  /**
   * The next request to `route` ("POST /v1/refunds") is answered with `answer` instead of the model; a function runs
   * just before the model answers it (a change made outside the app, as the Dashboard would, landing first).
   */
  next(route: string, answer: StripeAnswer | (() => void)): void;
  /**
   * The next request to `route` is carried out by the model, but the driver gets `answer` (Stripe acted, the reply was
   * lost); a function's answer is its return, and a throw is a lost connection, which the SDK retries under the same key.
   */
  actedThen(route: string, answer: StripeAnswer | (() => StripeAnswer)): void;
  /** Every try the SDK makes at the next request to `route` loses its connection; with `acted`, Stripe acted first. */
  connectionLost(route: string, o?: { acted?: boolean }): void;
  /** A full refund made outside the app (the Dashboard's): no metadata. */
  refundOutside(paymentIntentId: string): void;
  /** A full reversal made outside the app (the Dashboard's): no metadata. */
  reverseOutside(transferId: string): void;
  /**
   * The buyer pays open session `sessionId` on the hosted page with `card` at `paidAt` (spike R7; R7's card, now, unless
   * said): a succeeded, automatically captured PaymentIntent with the session's PaymentIntent data, on its Customer; the
   * session complete. No event is sent.
   */
  paySession(sessionId: string, o?: { card?: PaidCard; paidAt?: Date }): Json;
};

/** The card a buyer pays a recovery session with (spike R7's Visa ending 3184 by default). */
export type PaidCard = { id: string; brand: string; last4: string };
export const RECOVERY_CARD: PaidCard = {
  id: "pm_test_new",
  brand: "visa",
  last4: "3184",
};

/** `node[key]` when node is an object. */
export const at = (node: unknown, key: string): unknown =>
  typeof node === "object" && node !== null
    ? Reflect.get(node, key)
    : undefined;

/** The `metadata[key]` fields of a form as Stripe stores them (`under[metadata][key]` for a nested object's). */
function metadataOf(
  form: URLSearchParams,
  under?: string,
): Record<string, string> {
  const metadata: Record<string, string> = {};
  const opening = under ? `${under}[metadata][` : "metadata[";
  for (const [key, value] of form) {
    if (key.startsWith(opening) && key.endsWith("]")) {
      metadata[key.slice(opening.length, -1)] = value;
    }
  }
  return metadata;
}

/** An expandable field as Stripe returns it unexpanded: the object's id, or the id itself. */
const collapsed = (value: unknown): unknown => at(value, "id") ?? value ?? null;

/**
 * A PaymentIntent as a read returns it: `latest_charge` and `payment_method` ids unless expanded, and the charge's
 * refunds only when `latest_charge.refunds` is (Stripe lists them only on request since API 2022-11).
 */
function asRead(pi: Json, query: URLSearchParams): Json {
  const expand = [...query]
    .filter(([key]) => key.startsWith("expand["))
    .map(([, value]) => value);
  const read = expand.includes("payment_method")
    ? pi
    : { ...pi, payment_method: collapsed(pi.payment_method) };
  if (!expand.some((path) => path.split(".")[0] === "latest_charge")) {
    return { ...read, latest_charge: collapsed(read.latest_charge) };
  }
  return expand.includes("latest_charge.refunds") || !at(read, "latest_charge")
    ? read
    : withValues(read, { "latest_charge.refunds": undefined });
}

/** Spike R2: a second detach of the same card under another key, a 400 with no code (07 D115: the driver calls it done). */
export const SECOND_DETACH: StripeAnswer = stripeError(
  400,
  "invalid_request_error",
);

/** Spike R8: Stripe refuses to expire a session that isn't open, a 400 with no code (the driver reads the session back). */
const EXPIRE_REFUSED: StripeAnswer = stripeError(400, "invalid_request_error");

/** The account, and the CAD Stripe driver whose calls it answers (for the app at APP_URL). */
export function stripeAccount() {
  const paymentIntents = new Map<string, Json>();
  const sessions = new Map<string, Json>();
  /** Each session's create form: the PaymentIntent data paySession carries over. */
  const sessionForms = new Map<string, URLSearchParams>();
  const transfers: Json[] = [];
  const refunds: Json[] = [];
  const reversals = new Map<string, Json[]>();
  const unhandled: string[] = [];
  const detached = new Set<string>();
  const inTransaction: string[] = [];
  const planned = new Map<string, (StripeAnswer | (() => void))[]>();
  const afterwards = new Map<string, (StripeAnswer | (() => StripeAnswer))[]>();
  /** Each off-session charge's answer by idempotency key: a retry under the same key replays it, as Stripe does. */
  const charges = new Map<string, StripeAnswer>();
  const missing = () =>
    stripeError(404, "invalid_request_error", "resource_missing");

  /** Refunds what is left of the payment; Stripe refuses a payment refunded in full already. */
  function giveBack(paymentIntentId: string, metadata: Json): StripeAnswer {
    const pi = paymentIntents.get(paymentIntentId);
    if (!pi) return missing();
    const amount = Number(pi.amount);
    const own = () =>
      refunds.filter((r) => r.payment_intent === paymentIntentId);
    const already = own().reduce((sum, r) => sum + Number(r.amount), 0);
    if (already >= amount) {
      return stripeError(
        400,
        "invalid_request_error",
        "charge_already_refunded",
      );
    }
    const made = withValues(stripeFixture("refund-succeeded"), {
      id: `re_int_${randomHex(8)}`,
      amount: amount - already,
      currency: pi.currency,
      payment_intent: paymentIntentId,
      charge: at(pi.latest_charge, "id"),
      payment_method: pi.payment_method,
      metadata,
    });
    refunds.unshift(made);
    paymentIntents.set(
      paymentIntentId,
      withValues(pi, {
        "latest_charge.amount_refunded": amount,
        "latest_charge.refunded": true,
        "latest_charge.refunds": list(own(), "/v1/refunds").json,
      }),
    );
    return { json: made };
  }

  /** Takes back what is left of the transfer; a transfer reversed in full is refused with no code (spike S6). */
  function takeBack(transferId: string, metadata: Json): StripeAnswer {
    const index = transfers.findIndex((t) => t.id === transferId);
    const transfer = transfers[index];
    if (!transfer) return missing();
    if (transfer.reversed === true) {
      return stripeError(400, "invalid_request_error");
    }
    const amount = Number(transfer.amount);
    const made = withValues(stripeFixture("transfer-reversal"), {
      id: `trr_int_${randomHex(8)}`,
      amount: amount - Number(transfer.amount_reversed),
      currency: transfer.currency,
      transfer: transferId,
      metadata,
    });
    const own = [made, ...(reversals.get(transferId) ?? [])];
    reversals.set(transferId, own);
    transfers[index] = withValues(transfer, {
      amount_reversed: amount,
      reversed: true,
      reversals: list(own, `/v1/transfers/${transferId}/reversals`).json,
    });
    return { json: made };
  }

  /** A session as Stripe creates it: open, at its URL, for the form's line items. */
  function openSession(form: URLSearchParams): StripeAnswer {
    const sessionId = `cs_int_${randomHex(8)}`;
    let total = 0;
    for (const [key, value] of form) {
      if (/^line_items\[\d+\]\[price_data\]\[unit_amount\]$/.test(key)) {
        total += Number(value);
      }
    }
    const session = {
      id: sessionId,
      object: "checkout.session",
      client_reference_id: form.get("client_reference_id"),
      customer: form.get("customer"),
      payment_intent: null,
      amount_total: total,
      currency: form.get("line_items[0][price_data][currency]"),
      status: "open",
      url: `https://checkout.stripe.com/c/pay/${sessionId}`,
      expires_at: Number(form.get("expires_at")),
      metadata: metadataOf(form),
    };
    sessions.set(sessionId, session);
    sessionForms.set(sessionId, form);
    return { json: session };
  }

  /** Expires an open session; any other is refused as spike R8 recorded. */
  function expireSession(sessionId: string): StripeAnswer {
    const session = sessions.get(sessionId);
    if (!session) return missing();
    if (session.status !== "open") return EXPIRE_REFUSED;
    const expired = { ...session, status: "expired", url: null };
    sessions.set(sessionId, expired);
    return { json: expired };
  }

  /** paySession: the recovery PaymentIntent spike R7 recorded, made from the session's form, its charge as R3's reads. */
  function paySession(
    sessionId: string,
    {
      card = RECOVERY_CARD,
      paidAt = new Date(),
    }: { card?: PaidCard; paidAt?: Date } = {},
  ): Json {
    const session = sessions.get(sessionId);
    const form = sessionForms.get(sessionId);
    if (!session || !form || session.status !== "open") {
      throw new Error(`no open session ${sessionId}`);
    }
    const paymentIntentId = `pi_int_${randomHex(8)}`;
    const customer =
      form.get("customer") ??
      (form.get("customer_creation") ? `cus_int_${randomHex(6)}` : null);
    const amount = Number(session.amount_total);
    const charge = withValues(stripeFixture("pi-renewal-succeeded"), {
      "latest_charge.id": `ch_int_${randomHex(8)}`,
      "latest_charge.amount": amount,
      "latest_charge.amount_captured": amount,
      "latest_charge.currency": session.currency,
      "latest_charge.customer": customer,
      "latest_charge.payment_intent": paymentIntentId,
      "latest_charge.payment_method": card.id,
      "latest_charge.created": seconds(paidAt.getTime()),
    }).latest_charge;
    const paid = withValues(stripeFixture("pi-renewal-checkout-succeeded"), {
      id: paymentIntentId,
      amount,
      amount_received: amount,
      currency: session.currency,
      customer,
      created: seconds(paidAt.getTime()),
      latest_charge: charge,
      setup_future_usage: form.get("payment_intent_data[setup_future_usage]"),
      transfer_group: form.get("payment_intent_data[transfer_group]"),
      description: form.get("payment_intent_data[description]"),
      metadata: metadataOf(form, "payment_intent_data"),
      "payment_method.id": card.id,
      "payment_method.customer": customer,
      "payment_method.card.brand": card.brand,
      "payment_method.card.display_brand": card.brand,
      "payment_method.card.last4": card.last4,
    });
    paymentIntents.set(paymentIntentId, paid);
    sessions.set(sessionId, {
      ...session,
      status: "complete",
      url: null,
      payment_intent: paymentIntentId,
    });
    return paid;
  }

  /** An off-session renewal charge (spike R3's shape): succeeded at once on the Customer's saved card. */
  function chargeSavedCard(form: URLSearchParams): StripeAnswer {
    const paymentIntentId = `pi_int_${randomHex(8)}`;
    const amount = Number(form.get("amount"));
    const made = withValues(stripeFixture("pi-renewal-succeeded"), {
      id: paymentIntentId,
      amount,
      amount_received: amount,
      currency: form.get("currency"),
      customer: form.get("customer"),
      payment_method: withValues(stripeFixture("payment-method-card"), {
        id: form.get("payment_method"),
        customer: form.get("customer"),
      }),
      transfer_group: form.get("transfer_group"),
      metadata: metadataOf(form),
      "latest_charge.id": `ch_int_${randomHex(8)}`,
      "latest_charge.amount": amount,
      "latest_charge.amount_captured": amount,
      "latest_charge.payment_intent": paymentIntentId,
      "latest_charge.created": seconds(Date.now()),
    });
    paymentIntents.set(paymentIntentId, made);
    return { json: asRead(made, form) };
  }

  /** Detaches a saved card from its Customer; a second detach is refused as spike R2 recorded. */
  function detach(paymentMethodId: string): StripeAnswer {
    if (detached.has(paymentMethodId)) return SECOND_DETACH;
    detached.add(paymentMethodId);
    return {
      json: withValues(stripeFixture("payment-method-card"), {
        id: paymentMethodId,
        customer: null,
      }),
    };
  }

  /** The Customer's PaymentIntents, newest first, as `paymentIntents.list({ customer, limit })` pages them. */
  function customerPayments(query: URLSearchParams): StripeAnswer {
    const customer = query.get("customer");
    const own = [...paymentIntents.values()]
      .filter((pi) => pi.customer === customer)
      .reverse()
      .slice(0, Number(query.get("limit") ?? 10))
      .map((pi) => asRead(pi, query));
    return list(own, "/v1/payment_intents");
  }

  const { driver, seen } = offlineStripeDriver((r) => {
    const route = `${r.method} ${r.path}`;
    if (txDepth() > 0) inTransaction.push(route);
    const next = planned.get(route)?.shift();
    if (typeof next === "function") next();
    else if (next) return next;
    const answer = model(r);
    const lost = afterwards.get(route)?.shift();
    return (typeof lost === "function" ? lost() : lost) ?? answer;
  }, env.APP_URL);

  /** What the account does with request `r`, and its answer. */
  function model(r: SeenStripeRequest): StripeAnswer {
    const [, version, kind, id, verb, action] = r.path.split("/");
    const form = new URLSearchParams(r.body);
    if (version === "v1" && kind === "payment_intents" && !id) {
      if (r.method === "GET") return customerPayments(r.query);
      const key = r.headers.get("idempotency-key") ?? "";
      const made = charges.get(key) ?? chargeSavedCard(form);
      charges.set(key, made);
      return made;
    }
    if (
      version === "v1" &&
      kind === "payment_methods" &&
      id &&
      verb === "detach"
    ) {
      return detach(id);
    }
    if (
      version === "v1" &&
      kind === "payment_methods" &&
      id &&
      !verb &&
      r.method === "GET"
    ) {
      // The card as a read returns it: on no Customer once detached, else on spike R1's.
      return {
        json: withValues(stripeFixture("payment-method-card"), {
          id,
          ...(detached.has(id) && { customer: null }),
        }),
      };
    }
    if (r.path === "/v1/checkout/sessions" && r.method === "POST") {
      return openSession(form);
    }
    if (version === "v1" && kind === "payment_intents" && id) {
      const pi = paymentIntents.get(id);
      if (!pi) return missing();
      if (r.method === "GET") return { json: asRead(pi, r.query) };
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
      if (r.method === "POST" && action === "expire")
        return expireSession(verb);
      const session = sessions.get(verb);
      return session ? { json: session } : missing();
    }
    if (version === "v1" && kind === "refunds" && !id) {
      if (r.method === "POST") {
        return giveBack(form.get("payment_intent") ?? "", metadataOf(form));
      }
      const paymentIntentId = r.query.get("payment_intent");
      return list(
        refunds.filter((refund) => refund.payment_intent === paymentIntentId),
        "/v1/refunds",
      );
    }
    if (version === "v1" && kind === "transfers" && id) {
      if (verb === "reversals") {
        return r.method === "POST"
          ? takeBack(id, metadataOf(form))
          : list(reversals.get(id) ?? [], r.path);
      }
      const transfer = transfers.find((t) => t.id === id);
      return transfer && r.method === "GET" ? { json: transfer } : missing();
    }
    if (version === "v1" && kind === "transfers" && r.method === "GET") {
      const group = r.query.get("transfer_group");
      return list(
        transfers.filter((t) => t.transfer_group === group),
        "/v1/transfers",
      );
    }
    if (version === "v1" && kind === "transfers" && r.method === "POST") {
      // money_movement.stripe_object_id is unique: each transfer is named apart from earlier runs'.
      const transferId = `tr_int_${randomHex(8)}`;
      const transfer = {
        id: transferId,
        object: "transfer",
        amount: Number(form.get("amount")),
        amount_reversed: 0,
        reversed: false,
        currency: form.get("currency"),
        destination: form.get("destination"),
        source_transaction: form.get("source_transaction"),
        transfer_group: form.get("transfer_group"),
        metadata: metadataOf(form),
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
  }

  const account: StripeAccount = {
    paymentIntents,
    sessions,
    transfers,
    refunds,
    reversals,
    seen,
    inTransaction,
    unhandled,
    posts(suffix) {
      return seen
        .filter((r) => r.method === "POST" && r.path.endsWith(suffix))
        .map((r) => ({
          key: r.headers.get("idempotency-key"),
          form: Object.fromEntries(new URLSearchParams(r.body)),
        }));
    },
    next(route, answer) {
      queue(planned, route).push(answer);
    },
    actedThen(route, answer) {
      queue(afterwards, route).push(answer);
    },
    connectionLost(route, { acted = false } = {}) {
      for (let i = 0; i <= STRIPE_NETWORK_RETRIES; i += 1) {
        queue(acted ? afterwards : planned, route).push(lostConnection);
      }
    },
    refundOutside(paymentIntentId) {
      giveBack(paymentIntentId, {});
    },
    reverseOutside(transferId) {
      takeBack(transferId, {});
    },
    paySession,
  };
  return { driver, account };
}

/** `route`'s queue in `queues`, made empty the first time. */
function queue<T>(queues: Map<string, T[]>, route: string): T[] {
  const found = queues.get(route);
  if (found) return found;
  const made: T[] = [];
  queues.set(route, made);
  return made;
}

export const piId = (row: LicenseRequest) => `pi_int_${row.id}`;
export const chargeId = (row: LicenseRequest) => `ch_int_${row.id}`;
export const seconds = (ms: number) => Math.floor(ms / 1000);

/**
 * The request's PaymentIntent as checkout leaves it (spike S3's shape, `latest_charge` expanded): held for the total in
 * the request's currency, grouped for the transfer, authorized now with a 7-day hold; `edits` by path change it.
 */
export const holdFor = (row: LicenseRequest, edits: Json = {}): Json =>
  heldPayment("pi-requires-capture", row, edits);

/**
 * An opted-in request's PaymentIntent as checkout leaves it (spike R1's shape, `latest_charge` and `payment_method`
 * expanded): holdFor's hold, plus the Customer `cus_FIXTURE` and its saved Visa `pm_FIXTURE` ending 4242, 12/2034,
 * saved for off-session use.
 */
export const savedCardHoldFor = (row: LicenseRequest, edits: Json = {}): Json =>
  heldPayment("pi-saved-card-requires-capture", row, {
    metadata: {
      license_request_id: row.id,
      app_url: env.APP_URL,
      auto_renew: "1",
    },
    ...edits,
  });

/** Spike R1's saved card as the plan stores it (savedCardHoldFor's Customer and card). */
export const FIXTURE_CARD = {
  stripeCustomerId: "cus_FIXTURE",
  stripePaymentMethodId: "pm_FIXTURE",
  cardBrand: "visa",
  cardLast4: "4242",
  cardExpMonth: 12,
  cardExpYear: 2034,
} as const satisfies Partial<RenewalPlan>;

/** The creator's transfer the driver sends for request `requestId`, from its charge, as `posts("/v1/transfers")` lists it. */
export const transferPost = (t: {
  requestId: string;
  amountCents: number;
  destination: string | null;
  sourceCharge: unknown;
}) => ({
  key: `transfer:${t.requestId}:1`,
  form: {
    amount: String(t.amountCents),
    currency: "cad",
    destination: t.destination,
    source_transaction: t.sourceCharge,
    transfer_group: `license-request:${t.requestId}`,
    "metadata[license_request_id]": t.requestId,
  },
});

function heldPayment(fixture: string, row: LicenseRequest, edits: Json): Json {
  return withValues(stripeFixture(fixture), {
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
