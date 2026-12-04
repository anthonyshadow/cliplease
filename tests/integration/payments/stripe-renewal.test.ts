import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LicenseRequest } from "../../../src/db/schema/types";
import { APP_NAME } from "../../../src/lib/app-name";
import { buildRenewalConsentLine } from "../../../src/lib/renewals/opt-in";
import { HOUR_MS, MINUTE_MS } from "../../../src/lib/time";
import { appHost, env } from "../../../src/server/env";
import { declineLicenseRequest } from "../../../src/server/licensing/requests";
import type { PaymentsDriver } from "../../../src/server/payments/driver";
import {
  attemptDueRenewalCharges,
  attemptRenewalCharge,
  failOverdueRenewals,
} from "../../../src/server/renewals/charge";
import { flushAfter } from "../../helpers/after";
import { auditsOf } from "../../helpers/connect-flow";
import { resetDb } from "../../helpers/db";
import {
  dueChain,
  dueNow,
  payNowEmailKeys,
  setRow,
} from "../../helpers/due-renewal";
import { randomHex, requestRow } from "../../helpers/factories";
import { AFTER_FAILED, recordStderr } from "../../helpers/logs";
import {
  approve,
  EXCLUSIVE,
  offeringVideo,
  optedIn,
  requested,
} from "../../helpers/request-flow";
import {
  consentsOf,
  movementsOf,
  onlyLicense,
  planStartedBy,
} from "../../helpers/request-outcomes";
import { finishRecordedTest } from "../../helpers/scripted-suite";
import {
  at,
  chargeId,
  FIXTURE_CARD,
  type Json,
  piId,
  SECOND_DETACH,
  type StripeAccount,
  savedCardHoldFor,
  stripeAccount,
  transferPost,
} from "../../helpers/stripe-account";
import {
  completedSession,
  deliver,
  eventBody,
} from "../../helpers/stripe-events";
import { type StripeAnswer, stripeError } from "../../helpers/stripe-offline";
import { trackTransactions } from "../../helpers/tx-depth";

// The saved card and the off-session renewal on the Stripe driver (P25c; 02 §5.8; 07 D114, D115, D120, D125, D136;
// owner answer Q-272) against the test database: an opted-in Checkout's session, T2's saved-card asserts through the
// signed webhook, T5's plan with the card, the card detached when nothing needs it, and the renewal charge's classes,
// reconcile and processing wait, on the real renewal domain. Stripe is answered in process by the CAD account model
// (stripe-account.ts) with spike R1's and R3's objects; every call is checked to run outside any db.transaction.

const offline = vi.hoisted(() => ({ driver: null as PaymentsDriver | null }));

vi.mock("@/server/payments/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/payments/registry")>()),
  paymentsDriver: () => {
    if (!offline.driver) throw new Error("no offline Stripe driver installed");
    return offline.driver;
  },
}));

// after() runs at once: the authorization's emails, the capture's transfer, the card's detach.
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (await import("../../helpers/after")).runAfter,
}));

let account: StripeAccount;

beforeEach(() => {
  const installed = stripeAccount();
  offline.driver = installed.driver;
  account = installed.account;
  trackTransactions();
  recordStderr(AFTER_FAILED);
});
afterEach(async () => {
  try {
    await finishRecordedTest();
    expect(account.unhandled).toEqual([]);
    // 07 D24, D120: no Stripe call ever runs inside db.transaction.
    expect(account.inTransaction).toEqual([]);
  } finally {
    offline.driver = null;
  }
});

const CHARGE_ROUTE = "POST /v1/payment_intents";
const DETACH_ROUTE = "POST /v1/payment_methods/pm_FIXTURE/detach";
const newAccountId = () => `acct_int${randomHex(6)}`;

/** An opted-in request (request-flow's optedIn: Exclusive · 1 year) on a creator whose Stripe account pays out. */
async function optedInOnStripe() {
  const owner = await offeringVideo({ stripeAccountId: newAccountId() });
  const { row } = await optedIn(owner);
  return { owner, row };
}

/** The request's session completed with `pi` (R1's saved-card hold by default), delivered signed to the CAD route. */
async function complete(row: LicenseRequest, pi: Json = savedCardHoldFor(row)) {
  const body = eventBody(
    "checkout.session.completed",
    completedSession(account, row, pi),
  );
  expect((await deliver(body)).status).toBe(200);
  await flushAfter();
}

/** The POST paths the driver sent, in order, without the host. */
const postPaths = () =>
  account.seen.filter((r) => r.method === "POST").map((r) => r.path);

/** A due chain (dueChain) on spike R1's saved card, its creator paid out to `accountId`; ends in 3 h unless said. */
async function due(o: { endsIn?: number } = {}) {
  const accountId = newAccountId();
  const d = await dueChain({
    ...o,
    creator: { stripeAccountId: accountId },
    card: FIXTURE_CARD,
  });
  return { ...d, accountId };
}

/** The off-session creates the driver sent, by key. */
const chargeKeys = () => account.posts("/v1/payment_intents").map((p) => p.key);

/** The PaymentIntent the account made for renewal row `requestId`. */
function chargedFor(requestId: string): Json {
  const made = [...account.paymentIntents.values()].find(
    (pi) => at(pi.metadata, "license_request_id") === requestId,
  );
  if (!made) throw new Error("no PaymentIntent made");
  return made;
}

/** A card error as Stripe answers an off-session confirm, with the failed PaymentIntent it made. */
const declined = (code: string, extra: Json): StripeAnswer =>
  stripeError(402, "card_error", code, {
    payment_intent: {
      id: `pi_int_declined_${randomHex(4)}`,
      object: "payment_intent",
      status: "requires_payment_method",
    },
    ...extra,
  });

describe("an opted-in Checkout saves the card, and Approve keeps it on the plan (07 D114, D115, D125; T1, T2, T5)", () => {
  it("sends Task 2's session, waits with cus_FIXTURE, then the plan holds the card and the creator is paid from the charge", async () => {
    const { owner, row } = await optedInOnStripe();
    const [consent] = await consentsOf(row.id);
    const [session] = account.posts("/v1/checkout/sessions");
    expect(session?.key).toBe(`checkout-session:${row.id}`);
    expect(session?.form).toMatchObject({
      customer_creation: "always",
      "payment_intent_data[setup_future_usage]": "off_session",
      "payment_intent_data[metadata][auto_renew]": "1",
      "consent_collection[payment_method_reuse_agreement][position]": "auto",
      "custom_text[submit][message]": buildRenewalConsentLine({
        totalCents: 519_750,
        currency: "cad",
        renewalDate: consent?.shownRenewalDate ?? new Date(0),
        termKey: "y1",
        appHost: appHost(),
      }),
    });
    expect(session?.form).not.toHaveProperty("customer");

    await complete(row);
    expect(await requestRow(row.id)).toMatchObject({
      status: "awaiting_approval",
      stripeCustomerId: "cus_FIXTURE",
    });
    const read = account.seen.find(
      (r) =>
        r.method === "GET" && r.path === `/v1/payment_intents/${piId(row)}`,
    );
    expect(Object.fromEntries(read?.query ?? [])).toEqual({
      "expand[0]": "latest_charge.refunds",
      "expand[1]": "payment_method",
    });

    await approve(row.id, owner.actor);
    await flushAfter();
    expect(await planStartedBy(row.id)).toMatchObject({
      autoRenew: true,
      ...FIXTURE_CARD,
      renewalLicensePriceCents: 472_500,
      renewalPlatformFeeCents: 47_250,
      renewalAmountTotalCents: 519_750,
    });
    expect((await consentsOf(row.id)).map((c) => c.cardLast4)).toEqual([
      "4242",
    ]);
    expect(account.posts("/v1/transfers")).toEqual([
      transferPost({
        requestId: row.id,
        amountCents: 472_500,
        destination: owner.creator.stripeAccountId,
        sourceCharge: chargeId(row),
      }),
    ]);
  });
});

describe("the saved card's asserts fail closed (07 D115, D125; owner answers Q-224, Q-273)", () => {
  it.each([
    [
      "no off-session saving",
      { setup_future_usage: null },
      ["setupFutureUsage"],
      true,
    ],
    [
      "no Customer",
      {
        customer: null,
        "latest_charge.customer": null,
        "payment_method.customer": null,
      },
      ["customerId", "paymentMethodId"],
      false,
    ],
  ] as const)(
    "an opted-in payment with %s is abandoned as amount_mismatch: one cancel, then the card detached when there is one",
    async (_case, edits, fields, detached) => {
      const { row } = await optedInOnStripe();
      await complete(row, savedCardHoldFor(row, edits));
      expect(await requestRow(row.id)).toMatchObject({
        status: "abandoned",
        statusReason: "amount_mismatch",
        stripeCustomerId: null,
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
      expect(account.posts("/detach")).toEqual(
        detached ? [{ key: "pm-detach:pm_FIXTURE", form: {} }] : [],
      );
    },
  );

  it("a request that didn't opt in but shows a saved card is abandoned and its card left alone (Ask 2 = a)", async () => {
    const owner = await offeringVideo({ stripeAccountId: newAccountId() });
    const row = await requested(owner.live.id, EXCLUSIVE);
    await complete(
      row,
      savedCardHoldFor(row, {
        metadata: { license_request_id: row.id, app_url: env.APP_URL },
      }),
    );
    expect(await requestRow(row.id)).toMatchObject({
      status: "abandoned",
      statusReason: "amount_mismatch",
    });
    expect(account.posts("/detach")).toEqual([]);
  });
});

describe("the unused card is detached (J13.4; 07 D115)", () => {
  it("a declined opted-in request: the hold canceled, then the card detached under its key; the consent stays", async () => {
    const { owner, row } = await optedInOnStripe();
    await complete(row);
    await declineLicenseRequest(row.id, owner.actor);
    await flushAfter();
    expect(await requestRow(row.id)).toMatchObject({ status: "declined" });
    expect(postPaths().slice(-2)).toEqual([
      `/v1/payment_intents/${piId(row)}/cancel`,
      "/v1/payment_methods/pm_FIXTURE/detach",
    ]);
    expect(account.posts("/detach")).toEqual([
      { key: "pm-detach:pm_FIXTURE", form: {} },
    ]);
    expect(await consentsOf(row.id)).toHaveLength(1);
  });

  it("a card already detached (spike R2's code-less refusal) is done: no pm_detach_failed", async () => {
    const { owner, row } = await optedInOnStripe();
    await complete(row);
    account.next(DETACH_ROUTE, SECOND_DETACH);
    await declineLicenseRequest(row.id, owner.actor);
    await flushAfter();
    expect(account.posts("/detach")).toHaveLength(1);
    expect(await auditsOf(row.id, "renewal_plan.pm_detach_failed")).toEqual([]);
  });

  it("a lost connection writes one pm_detach_failed and leaves the request declined", async () => {
    const { owner, row } = await optedInOnStripe();
    await complete(row);
    account.connectionLost(DETACH_ROUTE);
    await declineLicenseRequest(row.id, owner.actor);
    await flushAfter();
    expect(await requestRow(row.id)).toMatchObject({ status: "declined" });
    expect(await auditsOf(row.id, "renewal_plan.pm_detach_failed")).toEqual([
      {
        data: expect.objectContaining({
          paymentMethodId: "pm_FIXTURE",
          code: "StripeConnectionError",
        }),
        actorType: "system",
      },
    ]);
  });
});

describe("the off-session charge, paid (J13.10; 07 D116, D120, D134; spike R3)", () => {
  it("lists the Customer's payments, charges once with Task 4's params and key :1, issues the next term and pays the creator", async () => {
    await resetDb();
    const d = await due();
    expect(await attemptRenewalCharge(d.row.id)).toBe("paid");
    await flushAfter();

    const reads = account.seen.filter(
      (r) => r.method === "GET" && r.path === "/v1/payment_intents",
    );
    expect(reads.map((r) => Object.fromEntries(r.query))).toEqual([
      { customer: "cus_FIXTURE", limit: "20" },
    ]);
    expect(account.posts("/v1/payment_intents")).toEqual([
      {
        key: `renewal-charge:${d.row.id}:1`,
        form: {
          amount: "519750",
          currency: "cad",
          customer: "cus_FIXTURE",
          payment_method: "pm_FIXTURE",
          off_session: "true",
          confirm: "true",
          capture_method: "automatic",
          "allowed_payment_method_types[0]": "card",
          transfer_group: `license-request:${d.row.id}`,
          description: `${APP_NAME} renewal ${d.row.id}`,
          "metadata[license_request_id]": d.row.id,
          "metadata[renews_license_id]": d.license.id,
          "metadata[kind]": "auto_renewal",
          "metadata[app_url]": env.APP_URL,
          "expand[0]": "latest_charge",
        },
      },
    ]);

    const charged = chargedFor(d.row.id);
    const charge = at(charged.latest_charge, "id");
    expect(await requestRow(d.row.id)).toMatchObject({
      status: "approved",
      stripePaymentIntentId: charged.id,
      stripeChargeId: charge,
    });
    expect(await onlyLicense(d.row.id)).toMatchObject({
      renewsLicenseId: d.license.id,
      startsAt: d.license.endsAt,
    });
    expect(account.posts("/v1/transfers")).toEqual([
      transferPost({
        requestId: d.row.id,
        amountCents: 472_500,
        destination: d.accountId,
        sourceCharge: charge,
      }),
    ]);
    expect(await movementsOf(d.row.id)).toMatchObject([
      {
        kind: "creator_transfer",
        status: "succeeded",
        currency: "cad",
        amountCents: 472_500,
      },
    ]);

    expect(await attemptDueRenewalCharges({ limit: 10 })).toEqual({
      charged: 0,
      chargeFailures: 0,
    });
    expect(chargeKeys()).toHaveLength(1);
  });
});

describe("each error class from Stripe (07 D120, D136; research §2.3)", () => {
  it.each([
    [
      "authentication_required",
      declined("authentication_required", {
        decline_code: "authentication_required",
      }),
      "needs_authentication",
      "authentication_required",
    ],
    [
      "expired_card",
      declined("expired_card", { decline_code: "expired_card" }),
      "needs_new_card",
      "expired_card",
    ],
    [
      "do_not_try_again",
      declined("card_declined", {
        decline_code: "generic_decline",
        advice_code: "do_not_try_again",
      }),
      "needs_new_card",
      "generic_decline",
    ],
    [
      "an invalid request (a card detached in the Dashboard)",
      stripeError(400, "invalid_request_error", "resource_missing"),
      "needs_new_card",
      "resource_missing",
    ],
  ] as const)(
    "%s: the buyer is needed, Pay now emailed once, no more off-session tries",
    async (_case, answer, kind, code) => {
      const d = await due();
      account.next(CHARGE_ROUTE, answer);
      expect(await attemptRenewalCharge(d.row.id)).toBe("needs_buyer");
      const row = await requestRow(d.row.id);
      expect(row).toMatchObject({
        status: "renewal_pending",
        renewalLastDeclineCode: code,
        renewalNextAttemptAt: null,
        stripeAttempt: 1,
      });
      expect(row.renewalBuyerActionAt).not.toBeNull();
      expect(await payNowEmailKeys(d.row.id)).toEqual([
        `renewal-payment-failed/${d.row.id}/1`,
      ]);
      expect(await auditsOf(d.row.id, "renewal.charge_attempted")).toEqual([
        {
          data: expect.objectContaining({ attempt: 1, kind, code }),
          actorType: "system",
        },
      ]);
      await attemptRenewalCharge(d.row.id);
      expect(chargeKeys()).toEqual([`renewal-charge:${d.row.id}:1`]);
    },
  );

  it("insufficient_funds: Pay now at once and one more try in an hour before the cutoff; the second decline adds nothing (07 D120)", async () => {
    const d = await due();
    const funds = () =>
      declined("card_declined", { decline_code: "insufficient_funds" });
    account.next(CHARGE_ROUTE, funds());
    expect(await attemptRenewalCharge(d.row.id)).toBe("retry_later");
    const first = await requestRow(d.row.id);
    expect(first).toMatchObject({
      status: "renewal_pending",
      renewalLastDeclineCode: "insufficient_funds",
      renewalBuyerActionAt: null,
    });
    const next = first.renewalNextAttemptAt?.getTime() ?? 0;
    expect(Math.abs(next - (Date.now() + 60 * MINUTE_MS))).toBeLessThan(
      MINUTE_MS,
    );
    expect(await payNowEmailKeys(d.row.id)).toEqual([
      `renewal-payment-failed/${d.row.id}/1`,
    ]);

    await dueNow(d.row.id);
    account.next(CHARGE_ROUTE, funds());
    expect(await attemptRenewalCharge(d.row.id)).toBe("retry_later");
    expect((await requestRow(d.row.id)).renewalNextAttemptAt).toBeNull();
    expect(chargeKeys()).toEqual([
      `renewal-charge:${d.row.id}:1`,
      `renewal-charge:${d.row.id}:2`,
    ]);
    expect(await payNowEmailKeys(d.row.id)).toEqual([
      `renewal-payment-failed/${d.row.id}/1`,
    ]);
  });

  it("insufficient_funds with 80 minutes left: no second try (the hour would pass the cutoff)", async () => {
    const d = await due({ endsIn: 80 * MINUTE_MS });
    account.next(
      CHARGE_ROUTE,
      declined("card_declined", { decline_code: "insufficient_funds" }),
    );
    expect(await attemptRenewalCharge(d.row.id)).toBe("retry_later");
    expect((await requestRow(d.row.id)).renewalNextAttemptAt).toBeNull();
  });

  it("a lost connection: the claim released, still pending, no email, attempt 1 used", async () => {
    const d = await due();
    account.connectionLost(CHARGE_ROUTE);
    expect(await attemptRenewalCharge(d.row.id)).toBe("skipped");
    expect(await requestRow(d.row.id)).toMatchObject({
      status: "renewal_pending",
      paymentAction: null,
      stripeAttempt: 1,
      renewalBuyerActionAt: null,
    });
    expect(await payNowEmailKeys(d.row.id)).toEqual([]);
  });
});

describe("reconcile before a new attempt (07 D120; owner answer Q-272; spike R12)", () => {
  it("a charge Stripe made while the connection was lost is found and adopted: no second create, one transfer", async () => {
    const d = await due();
    account.paymentIntents.set(
      piId(d.request),
      savedCardHoldFor(d.request, { status: "succeeded" }),
    );
    account.connectionLost(CHARGE_ROUTE, { acted: true });
    expect(await attemptRenewalCharge(d.row.id)).toBe("skipped");
    expect(account.posts("/v1/payment_intents")).toHaveLength(3);

    await dueNow(d.row.id);
    expect(await attemptRenewalCharge(d.row.id)).toBe("paid");
    await flushAfter();
    const charged = chargedFor(d.row.id);
    expect(await requestRow(d.row.id)).toMatchObject({
      status: "approved",
      stripePaymentIntentId: charged.id,
    });
    expect(new Set(chargeKeys())).toEqual(
      new Set([`renewal-charge:${d.row.id}:1`]),
    );
    expect(account.posts("/v1/transfers")).toHaveLength(1);
  });

  it("a payment still processing gets no second PaymentIntent and no Pay now; at the deadline the row fails anyway", async () => {
    const d = await due();
    account.actedThen(CHARGE_ROUTE, () => {
      const made = chargedFor(d.row.id);
      const processing = { ...made, status: "processing" };
      account.paymentIntents.set(String(made.id), processing);
      return { json: processing };
    });
    expect(await attemptRenewalCharge(d.row.id)).toBe("skipped");
    const waiting = await requestRow(d.row.id);
    expect(waiting).toMatchObject({
      status: "renewal_pending",
      renewalLastDeclineCode: null,
      renewalBuyerActionAt: null,
      paymentAction: null,
    });
    expect(waiting.renewalNextAttemptAt).not.toBeNull();

    await dueNow(d.row.id);
    expect(await attemptRenewalCharge(d.row.id)).toBe("skipped");
    expect(chargeKeys()).toEqual([`renewal-charge:${d.row.id}:1`]);
    expect(await payNowEmailKeys(d.row.id)).toEqual([]);

    await setRow(d.row.id, { expiresAt: new Date(Date.now() - HOUR_MS) });
    expect(await failOverdueRenewals({ limit: 10, planId: d.plan.id })).toBe(1);
    expect(await requestRow(d.row.id)).toMatchObject({
      status: "renewal_failed",
    });
    expect(chargeKeys()).toHaveLength(1);
  });
});
