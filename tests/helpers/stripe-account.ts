import type { LicenseRequest } from "../../src/db/schema/types";
import { DAY_MS } from "../../src/lib/time";
import { env } from "../../src/server/env";
import { randomHex } from "./factories";
import {
  list,
  offlineStripeDriver,
  type SeenStripeRequest,
  type StripeAnswer,
  stripeError,
  stripeFixture,
  v2Account,
  withValues,
} from "./stripe-offline";

// A small model of the CAD platform account for [int] tests on the Stripe driver (P25, P25b): its PaymentIntents,
// sessions, transfers, refunds and reversals by id, answered in process by an offline client. Capture and cancel move a
// PaymentIntent, a transfer joins its group's list, a refund gives the payment back in full and a reversal takes the
// transfer back in full; a second of either is refused as Stripe refuses it (spike S6).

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
  unhandled: string[];
  /** The driver's POSTs to a path ending in `suffix`, in order: their idempotency key and form. */
  posts(suffix: string): { key: string | null; form: Record<string, string> }[];
  /**
   * The next request to `route` ("POST /v1/refunds") is answered with `answer` instead of the model; a function runs
   * just before the model answers it (a change made outside the app, as the Dashboard would, landing first).
   */
  next(route: string, answer: StripeAnswer | (() => void)): void;
  /** A full refund made outside the app (the Dashboard's): no metadata. */
  refundOutside(paymentIntentId: string): void;
  /** A full reversal made outside the app (the Dashboard's): no metadata. */
  reverseOutside(transferId: string): void;
};

/** `node[key]` when node is an object. */
const at = (node: unknown, key: string): unknown =>
  typeof node === "object" && node !== null
    ? Reflect.get(node, key)
    : undefined;

/** The `metadata[key]` fields of a form as Stripe stores them. */
function metadataOf(form: URLSearchParams): Record<string, string> {
  const metadata: Record<string, string> = {};
  for (const [key, value] of form) {
    const name = /^metadata\[(.+)\]$/.exec(key)?.[1];
    if (name) metadata[name] = value;
  }
  return metadata;
}

/**
 * A PaymentIntent as a read returns it: `latest_charge` an id unless expanded, and the charge's refunds only when
 * `latest_charge.refunds` is (Stripe lists them only on request since API 2022-11).
 */
function asRead(pi: Json, query: URLSearchParams): Json {
  const expand = [...query]
    .filter(([key]) => key.startsWith("expand["))
    .map(([, value]) => value);
  if (!expand.some((path) => path.split(".")[0] === "latest_charge")) {
    return { ...pi, latest_charge: at(pi.latest_charge, "id") ?? null };
  }
  return expand.includes("latest_charge.refunds") || !at(pi, "latest_charge")
    ? pi
    : withValues(pi, { "latest_charge.refunds": undefined });
}

/** The account, and the CAD Stripe driver whose calls it answers (for the app at APP_URL). */
export function stripeAccount() {
  const paymentIntents = new Map<string, Json>();
  const sessions = new Map<string, Json>();
  const transfers: Json[] = [];
  const refunds: Json[] = [];
  const reversals = new Map<string, Json[]>();
  const unhandled: string[] = [];
  const planned = new Map<string, (StripeAnswer | (() => void))[]>();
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

  const { driver, seen } = offlineStripeDriver((r) => {
    const next = planned.get(`${r.method} ${r.path}`)?.shift();
    if (typeof next === "function") next();
    else if (next) return next;
    const [, version, kind, id, verb] = r.path.split("/");
    const form = new URLSearchParams(r.body);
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
  }, env.APP_URL);

  const account: StripeAccount = {
    paymentIntents,
    sessions,
    transfers,
    refunds,
    reversals,
    seen,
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
      planned.set(route, [...(planned.get(route) ?? []), answer]);
    },
    refundOutside(paymentIntentId) {
      giveBack(paymentIntentId, {});
    },
    reverseOutside(transferId) {
      takeBack(transferId, {});
    },
  };
  return { driver, account };
}

export const piId = (row: LicenseRequest) => `pi_int_${row.id}`;
export const chargeId = (row: LicenseRequest) => `ch_int_${row.id}`;
export const seconds = (ms: number) => Math.floor(ms / 1000);

/**
 * The request's PaymentIntent as checkout leaves it (spike S3's shape, `latest_charge` expanded): held for the total in
 * the request's currency, grouped for the transfer, authorized now with a 7-day hold; `edits` by path change it.
 */
export function holdFor(row: LicenseRequest, edits: Json = {}): Json {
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
