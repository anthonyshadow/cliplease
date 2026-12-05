import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shiftLicense } from "../../../scripts/lib/shift-license";
import { db } from "../../../src/db/client";
import {
  emailLog,
  license,
  renewalPlan,
  renewalReservation,
} from "../../../src/db/schema";
import type { LicenseRequest } from "../../../src/db/schema/types";
import { APP_NAME } from "../../../src/lib/app-name";
import {
  isPaymentNeeded,
  paymentFailureVariant,
} from "../../../src/lib/renewals/charge-rules";
import { buildRenewalConsentLine } from "../../../src/lib/renewals/opt-in";
import { DAY_MS, HOUR_MS, MINUTE_MS } from "../../../src/lib/time";
import { appHost, env } from "../../../src/server/env";
import { declineLicenseRequest } from "../../../src/server/licensing/requests";
import type { PaymentsDriver } from "../../../src/server/payments/driver";
import { onWebhookEvent } from "../../../src/server/payments/events";
import {
  attemptDueRenewalCharges,
  attemptRenewalCharge,
  failOverdueRenewals,
} from "../../../src/server/renewals/charge";
import {
  reconcileRenewalCheckoutReturn,
  startRenewalCheckout,
} from "../../../src/server/renewals/checkout";
import { openDueRenewals } from "../../../src/server/renewals/lock";
import { closeEndedTerms } from "../../../src/server/renewals/reservation";
import { flushAfter } from "../../helpers/after";
import { auditsOf } from "../../helpers/connect-flow";
import { resetDb } from "../../helpers/db";
import {
  buyerOf,
  type Due,
  dueChain,
  dueNow,
  payNowEmailKeys,
  renewalRowOf,
  sentReminder,
  setRow,
  TERM_MS,
} from "../../helpers/due-renewal";
import { planRow, randomHex, requestRow } from "../../helpers/factories";
import { AFTER_FAILED, recordStderr } from "../../helpers/logs";
import {
  approve,
  EXCLUSIVE,
  offeringVideo,
  optedIn,
  requested,
} from "../../helpers/request-flow";
import {
  auditActionsOn,
  consentsOf,
  emailKeysOf,
  emailKeysStartingWith,
  licensesOf,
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
  RECOVERY_CARD,
  SECOND_DETACH,
  type StripeAccount,
  savedCardHoldFor,
  seconds,
  stripeAccount,
  transferPost,
} from "../../helpers/stripe-account";
import {
  cardUpdateBody,
  completedSession,
  deliver,
  eventBody,
  storedEvent,
} from "../../helpers/stripe-events";
import {
  list,
  type StripeAnswer,
  signWebhook,
  stripeError,
  stripeFixture,
  withValues,
} from "../../helpers/stripe-offline";
import { trackTransactions } from "../../helpers/tx-depth";

// The saved card and the off-session renewal on the Stripe driver (P25c, P25d; 02 §5.8; 07 D114, D115, D120, D125,
// D136; owner answers Q-272, Q-278) against the test database: an opted-in Checkout's session, T2's saved-card asserts
// through the signed webhook, T5's plan with the card, the card detached when nothing needs it, the renewal charge's
// classes, reconcile and processing wait, and the recovery Checkout, session expiry and card updates, on the real
// renewal domain. Stripe is answered in process by the CAD account model (stripe-account.ts) with spike R1's, R3's and
// R5–R11's objects; every call is checked to run outside any db.transaction.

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

/** A due chain (dueChain) on spike R1's saved card unless `card`, its creator paid out to `accountId`; ends in 3 h unless said. */
async function due(
  o: Pick<NonNullable<Parameters<typeof dueChain>[0]>, "endsIn" | "card"> = {},
) {
  const accountId = newAccountId();
  const d = await dueChain({
    card: FIXTURE_CARD,
    ...o,
    creator: { stripeAccountId: accountId },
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

  it("a lost connection after the detach acted: the card read back on no Customer is done, no pm_detach_failed", async () => {
    const { owner, row } = await optedInOnStripe();
    await complete(row);
    account.connectionLost(DETACH_ROUTE, { acted: true });
    await declineLicenseRequest(row.id, owner.actor);
    await flushAfter();
    expect(
      account.seen
        .filter((r) => r.method === "GET")
        .map((r) => r.path)
        .filter((path) => path.startsWith("/v1/payment_methods/")),
    ).toEqual(["/v1/payment_methods/pm_FIXTURE"]);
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
      "authentication_required",
    ],
    [
      "expired_card",
      declined("expired_card", { decline_code: "expired_card" }),
      "needs_new_card",
      "expired_card",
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
      "needs_new_card",
    ],
    [
      "an invalid request (a card detached in the Dashboard)",
      stripeError(400, "invalid_request_error", "resource_missing"),
      "needs_new_card",
      "resource_missing",
      "needs_new_card",
    ],
  ] as const)(
    "%s: the buyer is needed, Pay now emailed once, no more off-session tries",
    async (_case, answer, kind, code, stored) => {
      const d = await due();
      account.next(CHARGE_ROUTE, answer);
      expect(await attemptRenewalCharge(d.row.id)).toBe("needs_buyer");
      const row = await requestRow(d.row.id);
      // Stripe's code when it names the class, else the class: the email and the panel ask what the class does.
      expect(row).toMatchObject({
        status: "renewal_pending",
        renewalLastDeclineCode: stored,
        renewalNextAttemptAt: null,
        stripeAttempt: 1,
      });
      expect(paymentFailureVariant(stored)).toBe(
        kind === "needs_new_card" ? "new_card" : "needs_authentication",
      );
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

  it("two payments for one row: the earliest is the row's and the later one is flagged, though Stripe lists newest first (02 §8.6)", async () => {
    const d = await due();
    account.connectionLost(CHARGE_ROUTE, { acted: true });
    expect(await attemptRenewalCharge(d.row.id)).toBe("skipped");
    const first = chargedFor(d.row.id);
    const later = { ...first, id: `pi_int_later_${randomHex(4)}` };
    account.paymentIntents.set(String(later.id), later);

    await dueNow(d.row.id);
    expect(await attemptRenewalCharge(d.row.id)).toBe("paid");
    await flushAfter();
    expect(await requestRow(d.row.id)).toMatchObject({
      status: "approved",
      stripePaymentIntentId: first.id,
    });
    expect(await auditsOf(d.row.id, "renewal.duplicate_payment")).toMatchObject(
      [{ data: { paymentIntentId: later.id } }],
    );
    expect(account.posts("/v1/transfers")).toHaveLength(1);
  });

  /** Row `requestId`'s next off-session charge is left processing by Stripe (owner answer Q-272). */
  function nextChargeProcesses(requestId: string): void {
    account.actedThen(CHARGE_ROUTE, () => {
      const made = chargedFor(requestId);
      const processing = { ...made, status: "processing" };
      account.paymentIntents.set(String(made.id), processing);
      return { json: processing };
    });
  }

  /** Row `requestId`'s processing PaymentIntent, failed as Stripe fails one: its last_payment_error with `decline`. */
  function processingFails(requestId: string, decline: Json): Json {
    const made = chargedFor(requestId);
    const failed = {
      ...made,
      status: "requires_payment_method",
      last_payment_error: {
        type: "card_error",
        code: "card_declined",
        ...decline,
      },
    };
    account.paymentIntents.set(String(made.id), failed);
    return failed;
  }

  it("a payment still processing gets no second PaymentIntent and no Pay now; at the deadline the row fails anyway", async () => {
    const d = await due();
    nextChargeProcesses(d.row.id);
    expect(await attemptRenewalCharge(d.row.id)).toBe("skipped");
    const waiting = await requestRow(d.row.id);
    expect(waiting).toMatchObject({
      status: "renewal_pending",
      renewalLastDeclineCode: "payment_processing",
      renewalBuyerActionAt: null,
      paymentAction: null,
    });
    expect(waiting.renewalNextAttemptAt).not.toBeNull();
    expect(isPaymentNeeded(waiting)).toBe(false);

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

  it("a second attempt that processes, then fails: the look charges nothing more and the row waits on Pay now (07 D136's cap)", async () => {
    const d = await due();
    account.next(
      CHARGE_ROUTE,
      declined("card_declined", { decline_code: "insufficient_funds" }),
    );
    expect(await attemptRenewalCharge(d.row.id)).toBe("retry_later");
    await dueNow(d.row.id);
    nextChargeProcesses(d.row.id);
    expect(await attemptRenewalCharge(d.row.id)).toBe("skipped");
    processingFails(d.row.id, { decline_code: "insufficient_funds" });

    await dueNow(d.row.id);
    expect(await attemptRenewalCharge(d.row.id)).toBe("retry_later");
    expect(chargeKeys()).toEqual([
      `renewal-charge:${d.row.id}:1`,
      `renewal-charge:${d.row.id}:2`,
    ]);
    const row = await requestRow(d.row.id);
    expect(row).toMatchObject({
      status: "renewal_pending",
      renewalLastDeclineCode: "insufficient_funds",
      renewalNextAttemptAt: null,
      paymentAction: null,
    });
    expect(isPaymentNeeded(row)).toBe(true);
    // A second soft decline sends nothing more (07 D136): the first one's Pay now stands.
    expect(await payNowEmailKeys(d.row.id)).toEqual([
      `renewal-payment-failed/${d.row.id}/1`,
    ]);
  });

  it("the look comes before the guards: a card awaiting reconfirmation since leaves the marker, and the payment's decline finishes the row", async () => {
    const d = await due();
    nextChargeProcesses(d.row.id);
    expect(await attemptRenewalCharge(d.row.id)).toBe("skipped");
    processingFails(d.row.id, { decline_code: "expired_card" });
    await db
      .update(renewalPlan)
      .set({ cardReconfirmRequiredAt: new Date() })
      .where(eq(renewalPlan.id, d.plan.id));

    await dueNow(d.row.id);
    expect(await attemptRenewalCharge(d.row.id)).toBe("needs_buyer");
    const row = await requestRow(d.row.id);
    expect(row).toMatchObject({
      status: "renewal_pending",
      renewalLastDeclineCode: "expired_card",
      renewalNextAttemptAt: null,
      stripeAttempt: 2,
    });
    expect(row.renewalBuyerActionAt).not.toBeNull();
    expect(chargeKeys()).toEqual([`renewal-charge:${d.row.id}:1`]);
    expect(await payNowEmailKeys(d.row.id)).toEqual([
      `renewal-payment-failed/${d.row.id}/2`,
    ]);
  });

  it("the webhook's payment_failed finishes a row waiting on that payment at once: the buyer's, Pay now sent, nothing charged", async () => {
    const d = await due();
    nextChargeProcesses(d.row.id);
    expect(await attemptRenewalCharge(d.row.id)).toBe("skipped");
    const failed = processingFails(d.row.id, { decline_code: "expired_card" });

    const response = await deliver(
      eventBody("payment_intent.payment_failed", failed),
    );
    expect(response.status).toBe(200);
    await flushAfter();
    const row = await requestRow(d.row.id);
    expect(row).toMatchObject({
      status: "renewal_pending",
      renewalLastDeclineCode: "expired_card",
      paymentAction: null,
    });
    expect(row.renewalBuyerActionAt).not.toBeNull();
    expect(chargeKeys()).toEqual([`renewal-charge:${d.row.id}:1`]);
    const key = `renewal-payment-failed/${d.row.id}/2`;
    expect(await payNowEmailKeys(d.row.id)).toEqual([key]);
    const [email] = await db
      .select({ status: emailLog.status })
      .from(emailLog)
      .where(eq(emailLog.idempotencyKey, key));
    expect(email?.status).toBe("sent");
    expect(await auditActionsOn(d.row.id)).toContain("renewal.payment_failed");
  });
});

describe("recovery, expiry and card updates (P25d; 02 §5.8, §8.1; 07 D120, D125, D136; owner answer Q-278)", () => {
  /** A saved card of the chain's own (the plan's card lookup and the Customer's list stay apart from other tests'). */
  const testCard = () => ({
    ...FIXTURE_CARD,
    stripeCustomerId: `cus_test_${randomHex(6)}`,
    stripePaymentMethodId: `pm_test_old_${randomHex(6)}`,
  });

  /** A due chain on its own card (due) whose off-session charge needed authentication (spike R5): Pay now's row. */
  async function needsAuthentication() {
    const card = testCard();
    const d = await due({ card });
    account.next(
      CHARGE_ROUTE,
      declined("authentication_required", {
        decline_code: "authentication_required",
      }),
    );
    expect(await attemptRenewalCharge(d.row.id)).toBe("needs_buyer");
    return { ...d, card };
  }

  /** The buyer taps Pay now (02 §6.1): the start's answer, the row after it and the session it stored. */
  async function payNow(d: Due) {
    const started = await startRenewalCheckout(buyerOf(d), {
      licenseId: d.license.id,
      autoRenew: false,
    });
    expect(started.ok).toBe(true);
    const row = await requestRow(d.row.id);
    if (!row.stripeCheckoutSessionId) throw new Error("no session stored");
    return { started, row, sessionId: row.stripeCheckoutSessionId };
  }

  /** The route's outcome for a signed `body`, after its 200 and the work it scheduled. */
  async function outcomeOf(body: string): Promise<string> {
    const response = await deliver(body);
    expect(response.status).toBe(200);
    await flushAfter();
    return (JSON.parse(response.text) as { outcome: string }).outcome;
  }

  /** `body` as the driver parses it, signed with the test secret. */
  async function parsed(body: string) {
    if (!offline.driver) throw new Error("no offline Stripe driver installed");
    return offline.driver.parseWebhook(body, await signWebhook(body));
  }

  /** Session `sessionId`'s `type` event, as the account holds the session now. */
  const sessionEvent = (type: string, sessionId: string) =>
    eventBody(type, account.sessions.get(sessionId) ?? {});

  /** A `payment_intent.*` event for `pi`, its card unexpanded as events send it. */
  const paymentEvent = (type: string, pi: Json) =>
    eventBody(type, { ...pi, payment_method: at(pi.payment_method, "id") });

  /** What a paid recovery leaves, counted: terms, movements, transfer and detach calls, renewal-succeeded emails. */
  const leftBy = async (d: Due) => {
    const [licenses, movements, emails] = await Promise.all([
      licensesOf(d.row.id),
      movementsOf(d.row.id),
      emailKeysStartingWith(`renewal-succeeded/${d.row.id}`),
    ]);
    return {
      licenses: licenses.length,
      movements: movements.length,
      transfers: account.posts("/v1/transfers").length,
      detaches: account.posts("/detach").length,
      emails: emails.length,
    };
  };
  const ONCE = {
    licenses: 1,
    movements: 1,
    transfers: 1,
    detaches: 1,
    emails: 1,
  };

  const shiftEnd = (licenseId: string, endsInMs: number) =>
    shiftLicense(db, { licenseId, endsInMs, appEnv: "test" });

  async function licenseRow(id: string) {
    const [row] = await db.select().from(license).where(eq(license.id, id));
    if (!row) throw new Error(`no license ${id}`);
    return row;
  }

  describe("a. the recovery session completes", () => {
    it("Pay now sends Task 2's session once and reuses it; its signed completion renews the term on the new card", async () => {
      const d = await needsAuthentication();
      const { started, row, sessionId } = await payNow(d);
      const creates = account.posts("/v1/checkout/sessions");
      expect(creates).toHaveLength(1);
      expect(creates[0]?.key).toBe(
        `renewal-checkout:${d.row.id}:${row.stripeAttempt}`,
      );
      expect(creates[0]?.form).toMatchObject({
        mode: "payment",
        customer: d.card.stripeCustomerId,
        "adaptive_pricing[enabled]": "false",
        "payment_intent_data[capture_method]": "automatic",
        "payment_intent_data[setup_future_usage]": "off_session",
        "payment_intent_data[metadata][kind]": "renewal_checkout",
        "line_items[0][price_data][currency]": "cad",
        "line_items[0][price_data][unit_amount]": "472500",
        "line_items[1][price_data][currency]": "cad",
        "line_items[1][price_data][unit_amount]": "47250",
        success_url: expect.stringContaining(
          `/licenses/${d.license.id}?session_id={CHECKOUT_SESSION_ID}`,
        ),
      });
      expect(creates[0]?.form).not.toHaveProperty("customer_email");
      // 07 D136: the session closes with the term (min(now + 24 h, ends_at)), not a day later.
      const endsAt = d.license.endsAt?.getTime() ?? 0;
      expect(
        Math.abs(Number(creates[0]?.form.expires_at) - seconds(endsAt)),
      ).toBeLessThanOrEqual(2);
      expect(row).toMatchObject({ paymentAction: null });
      expect(sessionId).toMatch(/^cs_int_/);

      expect(
        await startRenewalCheckout(buyerOf(d), { licenseId: d.license.id }),
      ).toEqual(started);
      expect(account.posts("/v1/checkout/sessions")).toHaveLength(1);

      const paid = account.paySession(sessionId);
      expect(
        await outcomeOf(sessionEvent("checkout.session.completed", sessionId)),
      ).toBe("processed");
      expect(await requestRow(d.row.id)).toMatchObject({
        status: "approved",
        stripePaymentIntentId: paid.id,
      });
      expect(await onlyLicense(d.row.id)).toMatchObject({
        exclusive: true,
        renewsLicenseId: d.license.id,
        startsAt: d.license.endsAt,
        endsAt: new Date(endsAt + TERM_MS.y1),
      });
      expect(account.posts("/v1/transfers")).toEqual([
        transferPost({
          requestId: d.row.id,
          amountCents: 472_500,
          destination: d.accountId,
          sourceCharge: at(paid.latest_charge, "id"),
        }),
      ]);
      expect(await planRow(d.plan.id)).toMatchObject({
        stripePaymentMethodId: RECOVERY_CARD.id,
        cardLast4: "3184",
        cardReconfirmRequiredAt: null,
      });
      expect(account.posts("/detach")).toEqual([
        { key: `pm-detach:${d.card.stripePaymentMethodId}`, form: {} },
      ]);
      expect(await leftBy(d)).toEqual(ONCE);

      expect(
        await outcomeOf(paymentEvent("payment_intent.succeeded", paid)),
      ).toBe("processed");
      expect(
        await reconcileRenewalCheckoutReturn(d.plan.id, sessionId),
      ).toMatchObject({ state: "paid" });
      await flushAfter();
      expect(await leftBy(d)).toEqual(ONCE);
    });

    it("the PaymentIntent's event first, then the session's: the same end state", async () => {
      const d = await needsAuthentication();
      const { sessionId } = await payNow(d);
      const paid = account.paySession(sessionId);
      expect(
        await outcomeOf(paymentEvent("payment_intent.succeeded", paid)),
      ).toBe("processed");
      await outcomeOf(sessionEvent("checkout.session.completed", sessionId));
      expect(await requestRow(d.row.id)).toMatchObject({
        status: "approved",
        stripePaymentIntentId: paid.id,
      });
      expect(await leftBy(d)).toEqual(ONCE);
    });

    it("Pay now closes 30 minutes before the end (07 D136): renewal_closed at 29, and no session", async () => {
      const d = await needsAuthentication();
      await shiftEnd(d.license.id, 29 * MINUTE_MS);
      expect(
        await startRenewalCheckout(buyerOf(d), { licenseId: d.license.id }),
      ).toEqual({ ok: false, reason: "renewal_closed" });
      expect(account.posts("/v1/checkout/sessions")).toEqual([]);
    });
  });

  describe("b. an expired session clears; an abandoned one is expired before a retry", () => {
    const expiredEvent = (d: Due, sessionId: string) =>
      eventBody("checkout.session.expired", {
        id: sessionId,
        object: "checkout.session",
        status: "expired",
        client_reference_id: d.row.id,
        payment_intent: null,
        metadata: { license_request_id: d.row.id, app_url: env.APP_URL },
      });

    it("clears only the session it names, with no status change or email", async () => {
      const d = await due({ card: testCard() });
      const emails = await emailKeysOf(d.row.id);
      await setRow(d.row.id, { stripeCheckoutSessionId: "cs_test_a" });
      expect(await outcomeOf(expiredEvent(d, "cs_test_a"))).toBe("processed");
      expect(await requestRow(d.row.id)).toMatchObject({
        status: "renewal_pending",
        stripeCheckoutSessionId: null,
      });
      await setRow(d.row.id, { stripeCheckoutSessionId: "cs_test_b" });
      await outcomeOf(expiredEvent(d, "cs_test_a"));
      expect(await requestRow(d.row.id)).toMatchObject({
        stripeCheckoutSessionId: "cs_test_b",
      });
      expect(await emailKeysOf(d.row.id)).toEqual(emails);
    });

    /** A soft decline (Pay now emailed, one more try in an hour) whose buyer opened Pay now and left; the try is due. */
    async function abandonedAfterSoftDecline() {
      await resetDb();
      const d = await due({ card: testCard() });
      account.next(
        CHARGE_ROUTE,
        declined("card_declined", { decline_code: "insufficient_funds" }),
      );
      expect(await attemptRenewalCharge(d.row.id)).toBe("retry_later");
      expect(await payNowEmailKeys(d.row.id)).toEqual([
        `renewal-payment-failed/${d.row.id}/1`,
      ]);
      const { sessionId } = await payNow(d);
      await dueNow(d.row.id);
      return { d, sessionId };
    }

    it("the next off-session try expires the open session first, then charges", async () => {
      const { d, sessionId } = await abandonedAfterSoftDecline();
      expect(await attemptDueRenewalCharges({ limit: 10 })).toMatchObject({
        charged: 1,
      });
      expect(
        account.posts(`/v1/checkout/sessions/${sessionId}/expire`),
      ).toEqual([{ key: `checkout-expire:${sessionId}`, form: {} }]);
      const paths = postPaths();
      expect(paths.indexOf(`/v1/checkout/sessions/${sessionId}/expire`)).toBe(
        paths.lastIndexOf("/v1/payment_intents") - 1,
      );
      const row = await requestRow(d.row.id);
      expect(row).toMatchObject({
        status: "approved",
        stripeCheckoutSessionId: null,
      });
      const creates = account.posts("/v1/payment_intents");
      expect(creates.map((c) => c.key)).toEqual([
        `renewal-charge:${d.row.id}:1`,
        `renewal-charge:${d.row.id}:${row.stripeAttempt}`,
      ]);
      expect(creates[1]?.form.off_session).toBe("true");
    });

    it("a session the buyer paid can't be expired (R8): it is read back and adopted, with no second charge", async () => {
      const { d, sessionId } = await abandonedAfterSoftDecline();
      const paid = account.paySession(sessionId);
      await attemptDueRenewalCharges({ limit: 10 });
      expect(
        account.posts(`/v1/checkout/sessions/${sessionId}/expire`),
      ).toEqual([{ key: `checkout-expire:${sessionId}`, form: {} }]);
      expect(await requestRow(d.row.id)).toMatchObject({
        status: "approved",
        stripePaymentIntentId: paid.id,
      });
      expect(chargeKeys()).toEqual([`renewal-charge:${d.row.id}:1`]);
    });
  });

  describe("c. a brand change blocks off-session until an on-session payment", () => {
    it("a brand change updates the card and asks for reconfirmation, without an email; the same brand doesn't; an unknown card is ignored", async () => {
      const card = testCard();
      const d = await due({ card });
      const emails = await db.$count(emailLog);
      expect(
        await outcomeOf(
          cardUpdateBody(card.stripePaymentMethodId, card.stripeCustomerId),
        ),
      ).toBe("processed");
      const plan = await planRow(d.plan.id);
      expect(plan).toMatchObject({
        stripePaymentMethodId: card.stripePaymentMethodId,
        cardBrand: "mastercard",
        cardLast4: "4444",
        cardExpMonth: 12,
        cardExpYear: 2031,
      });
      expect(plan.cardReconfirmRequiredAt).not.toBeNull();
      expect(await auditActionsOn(d.plan.id)).toEqual(
        expect.arrayContaining([
          "renewal_plan.card_updated",
          "renewal_plan.card_reconfirm_required",
        ]),
      );
      expect(await db.$count(emailLog)).toBe(emails);

      const same = testCard();
      const s = await due({ card: same });
      expect(
        await outcomeOf(
          cardUpdateBody(same.stripePaymentMethodId, same.stripeCustomerId, {
            "data.object.card.brand": "visa",
            "data.object.card.display_brand": "visa",
            "data.previous_attributes": { card: { exp_year: 2029 } },
          }),
        ),
      ).toBe("processed");
      expect(await planRow(s.plan.id)).toMatchObject({
        cardBrand: "visa",
        cardExpYear: 2031,
        cardReconfirmRequiredAt: null,
      });

      expect(
        await outcomeOf(
          cardUpdateBody(`pm_test_unknown_${randomHex(6)}`, "cus_test_none"),
        ),
      ).toBe("ignored");
    });

    it("a brand change the event's previous_attributes leave out is caught from the plan's stored brand", async () => {
      const card = testCard();
      const d = await due({ card });
      expect(
        await outcomeOf(
          cardUpdateBody(card.stripePaymentMethodId, card.stripeCustomerId, {
            "data.previous_attributes": { card: { exp_year: 2029 } },
          }),
        ),
      ).toBe("processed");
      const plan = await planRow(d.plan.id);
      expect(plan.cardBrand).toBe("mastercard");
      expect(plan.cardReconfirmRequiredAt).not.toBeNull();
      expect(
        await auditsOf(d.plan.id, "renewal_plan.card_reconfirm_required"),
      ).toMatchObject([
        { data: { previousBrand: "visa", brand: "mastercard" } },
      ]);
    });

    it("the card event needs no app_url (Q-278), while a checkout event from another app leaves no stripe_event row", async () => {
      const card = testCard();
      const d = await due({ card });
      const update = cardUpdateBody(
        card.stripePaymentMethodId,
        card.stripeCustomerId,
      );
      expect(await outcomeOf(update)).toBe("processed");
      expect(await storedEvent(update)).toMatchObject({
        processedAt: expect.any(Date),
      });

      const foreign = eventBody("checkout.session.completed", {
        id: "cs_test_foreign",
        object: "checkout.session",
        status: "complete",
        client_reference_id: d.row.id,
        payment_intent: "pi_test_foreign",
        metadata: {
          license_request_id: d.row.id,
          app_url: "https://elsewhere.test",
        },
      });
      expect(await outcomeOf(foreign)).toBe("ignored");
      expect(await storedEvent(foreign)).toBeUndefined();
    });

    it("a card update for a CAD plan from the USD account is audited as currency_mismatch and changes nothing", async () => {
      const card = testCard();
      const d = await due({ card });
      // The USD route is off in tests (one enabled currency): the event goes to the handler the route calls.
      const event = await parsed(
        cardUpdateBody(card.stripePaymentMethodId, card.stripeCustomerId),
      );
      expect(await onWebhookEvent(event, "usd")).toBe("ignored");
      expect(await planRow(d.plan.id)).toMatchObject({
        cardBrand: "visa",
        cardReconfirmRequiredAt: null,
      });
      expect(
        await auditsOf(event.id, "stripe_event.currency_mismatch"),
      ).toEqual([expect.objectContaining({ data: { planId: d.plan.id } })]);
    });

    it("then no off-session charge (the buyer is asked); Pay now clears it, and the next term charges the new card", async () => {
      const card = testCard();
      const d = await due({ card });
      await outcomeOf(
        cardUpdateBody(card.stripePaymentMethodId, card.stripeCustomerId),
      );
      expect(await attemptRenewalCharge(d.row.id)).toBe("needs_buyer");
      expect(chargeKeys()).toEqual([]);
      const asked = await requestRow(d.row.id);
      expect(asked.renewalBuyerActionAt).not.toBeNull();
      expect(asked.renewalLastDeclineCode).toBe("card_reconfirm_required");
      expect(await payNowEmailKeys(d.row.id)).toHaveLength(1);

      const { sessionId } = await payNow(d);
      account.paySession(sessionId);
      expect(
        await reconcileRenewalCheckoutReturn(d.plan.id, sessionId),
      ).toMatchObject({ state: "paid" });
      await flushAfter();
      expect(await planRow(d.plan.id)).toMatchObject({
        stripePaymentMethodId: RECOVERY_CARD.id,
        cardReconfirmRequiredAt: null,
      });

      const next = await onlyLicense(d.row.id);
      await shiftEnd(next.id, 3 * HOUR_MS);
      await openDueRenewals({ limit: 1, planId: d.plan.id });
      const nextRow = await renewalRowOf(next.id);
      if (!nextRow.renewalDueAt) throw new Error("no renewal row opened");
      await sentReminder(
        next.id,
        new Date(nextRow.renewalDueAt.getTime() - 8 * DAY_MS),
      );
      expect(await attemptRenewalCharge(nextRow.id)).toBe("paid");
      expect(account.posts("/v1/payment_intents")).toEqual([
        expect.objectContaining({
          key: `renewal-charge:${nextRow.id}:1`,
          form: expect.objectContaining({
            customer: card.stripeCustomerId,
            payment_method: RECOVERY_CARD.id,
            off_session: "true",
          }),
        }),
      ]);
    });
  });

  describe("d. a late session vs the deadline", () => {
    /** The term ended a minute ago (the dev clock's shift); the row's deadline with it. */
    async function pastDeadline(d: Due): Promise<Date> {
      await shiftEnd(d.license.id, -MINUTE_MS);
      const { expiresAt } = await requestRow(d.row.id);
      if (!expiresAt) throw new Error("no deadline");
      return expiresAt;
    }

    /** The buyer paid session `sessionId` seconds before the (passed) deadline, with no event yet. */
    const paidJustBefore = (sessionId: string, deadline: Date) =>
      account.paySession(sessionId, {
        paidAt: new Date(deadline.getTime() - 5_000),
      });

    it("a session paid just before the deadline is found in the list and adopted, with no expire; its late event adds nothing", async () => {
      const d = await needsAuthentication();
      const { sessionId } = await payNow(d);
      const paid = paidJustBefore(sessionId, await pastDeadline(d));
      await failOverdueRenewals({ limit: 10, planId: d.plan.id });
      await flushAfter();
      expect(await requestRow(d.row.id)).toMatchObject({
        status: "approved",
        stripePaymentIntentId: paid.id,
      });
      expect(account.posts("/expire")).toEqual([]);
      await outcomeOf(sessionEvent("checkout.session.completed", sessionId));
      expect(await leftBy(d)).toEqual(ONCE);
    });

    it("an open session at the deadline is expired, the row fails needing authentication, and the reservation charges nothing", async () => {
      await resetDb();
      const d = await needsAuthentication();
      const { sessionId } = await payNow(d);
      await pastDeadline(d);
      expect(await failOverdueRenewals({ limit: 10, planId: d.plan.id })).toBe(
        1,
      );
      expect(account.posts("/expire")).toEqual([
        { key: `checkout-expire:${sessionId}`, form: {} },
      ]);
      const failed = await requestRow(d.row.id);
      expect(failed).toMatchObject({
        status: "renewal_failed",
        statusReason: "needs_authentication",
      });
      expect(failed.renewalClosedAt).not.toBeNull();
      expect((await planRow(d.plan.id)).autoRenew).toBe(false);

      await closeEndedTerms({ limit: 10, planId: d.plan.id });
      const [reservation] = await db
        .select()
        .from(renewalReservation)
        .where(eq(renewalReservation.renewalPlanId, d.plan.id));
      const endedAt = (await licenseRow(d.license.id)).endsAt;
      expect(reservation).toMatchObject({
        status: "active",
        startsAt: endedAt,
        amountTotalCents: 519_750,
      });
      await attemptDueRenewalCharges({ limit: 10 });
      expect(chargeKeys()).toEqual([`renewal-charge:${d.row.id}:1`]);
    });

    it("an empty list, but the session can't be expired because it was paid: adopted", async () => {
      const d = await needsAuthentication();
      const { sessionId } = await payNow(d);
      const paid = paidJustBefore(sessionId, await pastDeadline(d));
      account.next("GET /v1/payment_intents", list([], "/v1/payment_intents"));
      await failOverdueRenewals({ limit: 10, planId: d.plan.id });
      expect(account.posts("/expire")).toHaveLength(1);
      expect(await requestRow(d.row.id)).toMatchObject({
        status: "approved",
        stripePaymentIntentId: paid.id,
      });
    });

    it("money that moves after the row failed is flagged money_moved_late: status, terms and movements unchanged", async () => {
      const d = await needsAuthentication();
      await pastDeadline(d);
      await failOverdueRenewals({ limit: 10, planId: d.plan.id });
      expect((await requestRow(d.row.id)).status).toBe("renewal_failed");
      const late = withValues(stripeFixture("pi-renewal-checkout-succeeded"), {
        id: `pi_int_late_${randomHex(6)}`,
        customer: d.card.stripeCustomerId,
        transfer_group: `license-request:${d.row.id}`,
        metadata: {
          license_request_id: d.row.id,
          renews_license_id: d.license.id,
          kind: "renewal_checkout",
          app_url: env.APP_URL,
        },
      });
      account.paymentIntents.set(String(late.id), late);
      expect(
        await outcomeOf(paymentEvent("payment_intent.succeeded", late)),
      ).toBe("processed");
      expect(await auditActionsOn(d.row.id)).toContain(
        "renewal.money_moved_late",
      );
      expect((await requestRow(d.row.id)).status).toBe("renewal_failed");
      expect(await licensesOf(d.row.id)).toEqual([]);
      expect(await movementsOf(d.row.id)).toEqual([]);
    });
  });

  describe("e. a Customer Stripe no longer has starts the chain fresh (owner answer Q-284)", () => {
    const customerMissing = () =>
      stripeError(400, "invalid_request_error", "resource_missing", {
        param: "customer",
      });

    /** The plan's Customer and card cleared, flagged once with the `step` that found it; auto-renewal as it was. */
    async function startedFresh(d: Due, step: string) {
      expect(await planRow(d.plan.id)).toMatchObject({
        stripeCustomerId: null,
        stripePaymentMethodId: null,
        cardBrand: null,
        cardLast4: null,
        autoRenew: true,
      });
      expect(
        await auditsOf(d.plan.id, "renewal_plan.customer_missing"),
      ).toMatchObject([{ data: { step } }]);
    }

    it("at the off-session charge: the buyer is asked for another card, and Pay now's Checkout has no Customer and saves one", async () => {
      const d = await due({ card: testCard() });
      account.next(CHARGE_ROUTE, customerMissing());
      expect(await attemptRenewalCharge(d.row.id)).toBe("needs_buyer");
      await startedFresh(d, "charge");
      const row = await requestRow(d.row.id);
      expect(row).toMatchObject({
        renewalLastDeclineCode: "no_saved_card",
        paymentAction: null,
      });
      expect(row.renewalBuyerActionAt).not.toBeNull();
      expect(await payNowEmailKeys(d.row.id)).toEqual([
        `renewal-payment-failed/${d.row.id}/1`,
      ]);

      await payNow(d);
      const [session] = account.posts("/v1/checkout/sessions");
      expect(session?.form).not.toHaveProperty("customer");
      expect(session?.form).toMatchObject({
        customer_email: d.request.buyerEmail,
        customer_creation: "always",
        "payment_intent_data[setup_future_usage]": "off_session",
      });
    });

    it("at the reconcile's list: nothing is charged, and the row waits on the buyer the same way", async () => {
      const d = await due({ card: testCard() });
      account.next("GET /v1/payment_intents", customerMissing());
      expect(await attemptRenewalCharge(d.row.id)).toBe("needs_buyer");
      expect(chargeKeys()).toEqual([]);
      await startedFresh(d, "reconcile");
      expect((await requestRow(d.row.id)).renewalLastDeclineCode).toBe(
        "no_saved_card",
      );
    });

    it("at Pay now's Checkout: opened again at once with no Customer, on a new claim's key", async () => {
      const d = await needsAuthentication();
      account.next("POST /v1/checkout/sessions", customerMissing());
      const { row } = await payNow(d);
      const creates = account.posts("/v1/checkout/sessions");
      expect(creates.map((p) => p.key)).toEqual([
        `renewal-checkout:${d.row.id}:${row.stripeAttempt - 1}`,
        `renewal-checkout:${d.row.id}:${row.stripeAttempt}`,
      ]);
      expect(creates[0]?.form).toMatchObject({
        customer: d.card.stripeCustomerId,
      });
      expect(creates[1]?.form).not.toHaveProperty("customer");
      expect(creates[1]?.form).toMatchObject({
        customer_email: d.request.buyerEmail,
        customer_creation: "always",
      });
      await startedFresh(d, "checkout");
    });

    it("at Pay now's reconcile: one Checkout, with no Customer, on the claim's key", async () => {
      const d = await needsAuthentication();
      account.next("GET /v1/payment_intents", customerMissing());
      const { row } = await payNow(d);
      const creates = account.posts("/v1/checkout/sessions");
      expect(creates.map((p) => p.key)).toEqual([
        `renewal-checkout:${d.row.id}:${row.stripeAttempt}`,
      ]);
      expect(creates[0]?.form).not.toHaveProperty("customer");
      expect(creates[0]?.form).toMatchObject({
        customer_email: d.request.buyerEmail,
        customer_creation: "always",
      });
      await startedFresh(d, "reconcile");
    });

    it("at the deadline's reconcile: the plan starts fresh and the row fails as an unpaid one does", async () => {
      const d = await needsAuthentication();
      await shiftEnd(d.license.id, -MINUTE_MS);
      account.next("GET /v1/payment_intents", customerMissing());
      expect(await failOverdueRenewals({ limit: 10, planId: d.plan.id })).toBe(
        1,
      );
      expect(await requestRow(d.row.id)).toMatchObject({
        status: "renewal_failed",
        statusReason: "needs_authentication",
      });
      expect(await planRow(d.plan.id)).toMatchObject({
        stripeCustomerId: null,
        stripePaymentMethodId: null,
        autoRenew: false,
      });
      expect(
        await auditsOf(d.plan.id, "renewal_plan.customer_missing"),
      ).toMatchObject([{ data: { step: "reconcile" } }]);
    });
  });
});
