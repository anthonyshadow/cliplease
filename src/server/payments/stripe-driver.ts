import "server-only";
import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import { APP_NAME } from "@/lib/app-name";
import type { Currency } from "@/lib/domain/values";
import { payoutsSetupHref } from "@/lib/payouts";
import { env, type StripeKeysEnv, stripeKeysFor } from "../env";
import { logEvent } from "../log";
import {
  CURRENCY_ACCOUNT_COUNTRY,
  CustomerMissingError,
  FAKE_ACCOUNT_PREFIX,
  type MoneyCallFailure,
  onboardingReturnUrl,
  type PaymentsDriver,
  type PayoutsReading,
  type RefundResult,
  type ReversalResult,
  type StripeCallOutcome,
} from "./driver";
import { PaymentsEventSchema } from "./event-schema";
import {
  balanceSettingsKey,
  checkoutSessionKey,
  connectAccountKey,
  transferGroupFor,
} from "./keys";
import {
  buildCheckoutSessionParams,
  buildRefundParams,
  buildRenewalChargeParams,
  buildRenewalCheckoutParams,
  buildReversalParams,
  classifyMoneyError,
  classifyRenewalChargeError,
  classifyStripeError,
  isMissingCustomer,
  mapPayoutsStatus,
  newestGivenBack,
  sessionEnded,
  toAuthorization,
  toCheckoutReading,
  toFoundTransfer,
  toPaymentsEvent,
  toRefundResult,
  toRenewalChargeResult,
  toRenewalPayment,
} from "./stripe-mapping";

// The Stripe driver (02 §5.8, 07 D74, D95, D139): one per currency's platform account, separate charges and transfers.
// P24 built the Connect half, P25 the license checkout, P25b the revoke's refund and take-back, P25c the saved card and
// the off-session renewal charge, and P25d the renewal Checkout and the expiry of a stored session.

/** Must equal Stripe.API_VERSION of the pinned stripe@23.0.0 (unit-tested). */
export const STRIPE_API_VERSION = "2026-09-30.endive";

/** The SDK's own retries of a request that got no answer, under the same idempotency key (P24). */
export const STRIPE_NETWORK_RETRIES = 2;

/**
 * Per request: three tries at most keep a hung call well inside a route's 60 s and the money claims' 2-minute lease
 * (P19b's follow-up for P24/P25); the SDK's default is 80 s a try.
 */
const STRIPE_TIMEOUT_MS = 15_000;

/** A Stripe client for one platform account's secret key; tests pass an offline `httpClient`. */
export function createStripeClient(
  secretKey: string,
  options: Pick<Stripe.StripeConfig, "httpClient"> = {},
): Stripe {
  return new Stripe(secretKey, {
    ...options,
    apiVersion: STRIPE_API_VERSION,
    maxNetworkRetries: STRIPE_NETWORK_RETRIES,
    timeout: STRIPE_TIMEOUT_MS,
    appInfo: { name: APP_NAME, version: "0.1.0" },
  });
}

const clients = new Map<string, Stripe>();

/** `currency`'s platform-account client (07 D95), built on first use from `e`'s keys and kept for the process. */
export function stripeClient(
  currency: Currency,
  e: StripeKeysEnv = env,
): Stripe {
  const { secretKey } = stripeKeysFor(currency, e);
  let client = clients.get(secretKey);
  if (!client) {
    client = createStripeClient(secretKey);
    clients.set(secretKey, client);
  }
  return client;
}

/** A fake-driver account (P24 Ask 4) as Stripe would never see it: unavailable, so no read or money call is tried. */
const FAKE_ACCOUNT_READING: PayoutsReading = {
  status: "unsupported",
  payoutsActive: false,
  needsInfo: false,
};

/** Runs a Stripe write; its failure is the money-call outcome classifyStripeError makes of it. */
async function outcome(
  call: () => Promise<unknown>,
): Promise<StripeCallOutcome> {
  try {
    await call();
    return { ok: true };
  } catch (error) {
    return classifyStripeError(error);
  }
}

/**
 * A refund or take-back that didn't happen, logged with its code and kind only (P25b Task 3): never a message or id.
 * `stripeCode`, not `code`: log lines redact a `code` key (sign-in codes), as the domain's money logs do.
 */
function moneyFailure(
  op: "refund" | "reversal",
  requestId: string,
  { kind, code }: Omit<MoneyCallFailure, "ok">,
): MoneyCallFailure {
  logEvent("warn", `payments.${op}_failed`, {
    requestId,
    stripeCode: code,
    kind,
  });
  return { ok: false, kind, code };
}

/** A session Stripe didn't expire and still reads as open, or couldn't be read: transient, logged with its code only. */
function expireFailed(sessionId: string, code: string): MoneyCallFailure {
  logEvent("warn", "payments.checkout_expire_failed", {
    sessionId,
    stripeCode: code,
  });
  return { ok: false, kind: "transient", code };
}

/** A reconcile read that threw: Stripe's state is unknown, so the domain's next claim reconciles again. */
const unreadable = (error: unknown) =>
  ({ kind: "transient", code: classifyStripeError(error).code }) as const;

/**
 * The driver for `currency`'s platform account through `client` (stripeClient in the app, an offline one in tests).
 * `webhookSecret` is that account's STRIPE_WEBHOOK_SECRET_<CURRENCY> (07 D96): another account's signature fails.
 */
export function createStripeDriver({
  client,
  currency,
  appUrl,
  webhookSecret,
}: {
  client: Stripe;
  currency: Currency;
  appUrl: string;
  webhookSecret: string;
}): PaymentsDriver {
  /** A refund Stripe refused as already made (07 D86): the newest one that gives money back, read from Stripe. */
  async function existingRefund(i: {
    requestId: string;
    paymentIntentId: string;
  }): Promise<RefundResult> {
    try {
      const listed = await client.refunds.list({
        payment_intent: i.paymentIntentId,
        limit: 10,
      });
      const found = newestGivenBack(listed.data);
      return found
        ? toRefundResult(found)
        : moneyFailure("refund", i.requestId, {
            kind: "transient",
            code: "charge_already_refunded",
          });
    } catch (error) {
      return moneyFailure("refund", i.requestId, unreadable(error));
    }
  }

  /** A take-back Stripe refused on a transfer it reads as reversed in full (07 D86): its newest reversal. */
  async function existingReversal(i: {
    requestId: string;
    transferId: string;
  }): Promise<ReversalResult> {
    try {
      const listed = await client.transfers.listReversals(i.transferId, {
        limit: 10,
      });
      const newest = listed.data[0];
      return newest
        ? { ok: true, reversalId: newest.id }
        : moneyFailure("reversal", i.requestId, {
            kind: "transient",
            code: "already_reversed",
          });
    } catch (error) {
      return moneyFailure("reversal", i.requestId, unreadable(error));
    }
  }

  return {
    name: "stripe",
    currency,
    async createConnectedAccount({ id, email }) {
      // Only facts that never change go in the body: its key is fixed per creator, and Stripe refuses a retry whose body
      // differs. The display name can change in Settings, so Stripe's hosted onboarding asks for the name instead.
      const account = await client.v2.core.accounts.create(
        {
          contact_email: email,
          dashboard: "express",
          identity: {
            country: CURRENCY_ACCOUNT_COUNTRY[currency],
            entity_type: "individual",
          },
          defaults: {
            currency,
            responsibilities: {
              fees_collector: "application",
              losses_collector: "application",
            },
          },
          configuration: {
            recipient: {
              capabilities: {
                stripe_balance: { stripe_transfers: { requested: true } },
              },
            },
          },
          metadata: { creator_profile_id: id },
        },
        { idempotencyKey: connectAccountKey(id) },
      );
      return account.id;
    },
    async enableNegativeBalanceDebits(accountId) {
      // A fake-driver account is unavailable here, as fetchPayoutsStatus reads it: `unsupported` writes nothing.
      if (accountId.startsWith(FAKE_ACCOUNT_PREFIX)) {
        return { ok: false, kind: "permanent", code: "unsupported" };
      }
      return outcome(() =>
        client.balanceSettings.update(
          { payments: { debit_negative_balances: true } },
          {
            stripeAccount: accountId,
            idempotencyKey: balanceSettingsKey(accountId, randomUUID()),
          },
        ),
      );
    },
    async createOnboardingLink(accountId, opts) {
      const link = await client.v2.core.accountLinks.create({
        account: accountId,
        use_case: {
          type: "account_onboarding",
          account_onboarding: {
            refresh_url: new URL(
              payoutsSetupHref(opts?.returnTo),
              appUrl,
            ).toString(),
            return_url: onboardingReturnUrl(appUrl, opts?.returnTo),
          },
        },
      });
      return link.url;
    },
    async fetchPayoutsStatus(accountId) {
      if (accountId.startsWith(FAKE_ACCOUNT_PREFIX)) {
        return FAKE_ACCOUNT_READING;
      }
      const account = await client.v2.core.accounts.retrieve(accountId, {
        include: ["configuration.recipient", "requirements"],
      });
      return mapPayoutsStatus(account);
    },
    async createCheckout(input) {
      if (input.currency !== currency) {
        throw new Error(
          `stripe driver: a ${input.currency} checkout on the ${currency} account`,
        );
      }
      const session = await client.checkout.sessions.create(
        buildCheckoutSessionParams(input, appUrl),
        { idempotencyKey: checkoutSessionKey(input.requestId) },
      );
      if (!session.url) throw new Error("stripe driver: a session with no URL");
      return { sessionId: session.id, url: session.url };
    },
    async retrieveCheckout(sessionId) {
      return toCheckoutReading(
        await client.checkout.sessions.retrieve(sessionId),
      );
    },
    async getAuthorization(paymentIntentId) {
      // The charge's refunds too: since API 2022-11 Stripe lists them only when expanded, and the domain finishes a
      // payment refunded already with its refund's id (owner answer Q-206; AD-186). The payment method for the saved
      // card's facts (07 D125).
      return toAuthorization(
        await client.paymentIntents.retrieve(paymentIntentId, {
          expand: ["latest_charge.refunds", "payment_method"],
        }),
      );
    },
    async capture(paymentIntentId, idempotencyKey) {
      return outcome(() =>
        client.paymentIntents.capture(paymentIntentId, {}, { idempotencyKey }),
      );
    },
    async cancel(paymentIntentId, reason, idempotencyKey) {
      try {
        await client.paymentIntents.cancel(
          paymentIntentId,
          { cancellation_reason: reason },
          { idempotencyKey },
        );
        return { ok: true };
      } catch (error) {
        // Already canceled is done (02 §5.8): Stripe's refusal carries the PaymentIntent it found.
        if (
          error instanceof Stripe.errors.StripeError &&
          error.payment_intent?.status === "canceled"
        ) {
          return { ok: true };
        }
        return classifyStripeError(error);
      }
    },
    async createTransfer({
      requestId,
      chargeId,
      destinationAccountId,
      amountCents,
      idempotencyKey,
    }) {
      try {
        // The source charge's own transfer group: Stripe refuses any other (spike S4).
        const transfer = await client.transfers.create(
          {
            amount: amountCents,
            currency,
            destination: destinationAccountId,
            source_transaction: chargeId,
            transfer_group: transferGroupFor(requestId),
            metadata: { license_request_id: requestId },
          },
          { idempotencyKey },
        );
        return { ok: true, transferId: transfer.id };
      } catch (error) {
        return classifyStripeError(error);
      }
    },
    async findTransfers(requestId) {
      const listed = await client.transfers.list({
        transfer_group: transferGroupFor(requestId),
        limit: 100,
      });
      return listed.data.map(toFoundTransfer);
    },
    async refund(i) {
      try {
        const result = toRefundResult(
          await client.refunds.create(buildRefundParams(i, appUrl), {
            idempotencyKey: i.idempotencyKey,
          }),
        );
        return result.ok ? result : moneyFailure("refund", i.requestId, result);
      } catch (error) {
        const sorted = classifyMoneyError(error, "refund");
        return sorted.kind === "reconcile"
          ? existingRefund(i)
          : moneyFailure("refund", i.requestId, sorted);
      }
    },
    async reverseTransfer(i) {
      try {
        const reversal = await client.transfers.createReversal(
          i.transferId,
          buildReversalParams(i, appUrl),
          { idempotencyKey: i.idempotencyKey },
        );
        return { ok: true, reversalId: reversal.id };
      } catch (error) {
        // A refused reversal asks whether Stripe reads the transfer as taken back in full (spike S6: no code says so).
        let transferReversed = false;
        if (error instanceof Stripe.errors.StripeInvalidRequestError) {
          try {
            ({ reversed: transferReversed } = await client.transfers.retrieve(
              i.transferId,
            ));
          } catch (readError) {
            return moneyFailure("reversal", i.requestId, unreadable(readError));
          }
        }
        const sorted = classifyMoneyError(error, "reversal", {
          transferReversed,
        });
        return sorted.kind === "reconcile"
          ? existingReversal(i)
          : moneyFailure("reversal", i.requestId, sorted);
      }
    },
    async parseWebhook(rawBody, signature) {
      // Async verification with the default tolerance, never 0 (07 D107); a bad or foreign signature rejects.
      const raw = await client.webhooks.constructEventAsync(
        rawBody,
        signature,
        webhookSecret,
      );
      const checked = PaymentsEventSchema.safeParse(toPaymentsEvent(raw));
      if (checked.success) return checked.data;
      // A signed event whose ids or card facts aren't well formed: stored as ignored, never acted on (ids only logged).
      logEvent("warn", "stripe.webhook_malformed", {
        eventId: raw.id,
        type: raw.type,
      });
      return {
        id: raw.id,
        livemode: raw.livemode,
        appUrl: null,
        type: "ignored",
        stripeType: raw.type,
      };
    },
    async detachPaymentMethod(paymentMethodId, idempotencyKey) {
      try {
        await client.paymentMethods.detach(
          paymentMethodId,
          {},
          { idempotencyKey },
        );
        return { ok: true };
      } catch (error) {
        // Gone from the Customer already (07 D115). Spike R2: a second detach is a 400 invalid request with no code, and a
        // deleted card is resource_missing; with no code to tell them apart, every invalid request counts (research §1.2).
        if (error instanceof Stripe.errors.StripeInvalidRequestError) {
          return { ok: true };
        }
        const failure = classifyStripeError(error);
        // A transient failure may have detached the card, and Stripe replays a stored 5xx under the same key for 24
        // hours: the card is read back (a GET, no key), and one on no Customer is done.
        if (
          failure.kind === "transient" &&
          (await client.paymentMethods.retrieve(paymentMethodId).then(
            (pm) => pm.customer === null,
            () => false,
          ))
        ) {
          return { ok: true };
        }
        logEvent("warn", "payments.pm_detach_failed", {
          kind: failure.kind,
          stripeCode: failure.code,
        });
        return failure;
      }
    },
    async chargeRenewal({ idempotencyKey, ...i }) {
      try {
        // One call, never retried here: a new attempt is the domain's, under a new key after a reconcile (07 D30).
        return toRenewalChargeResult(
          await client.paymentIntents.create(
            buildRenewalChargeParams(i, currency, appUrl),
            { idempotencyKey },
          ),
        );
      } catch (error) {
        const failure = classifyRenewalChargeError(error);
        logEvent("warn", "payments.renewal_charge_failed", {
          requestId: i.requestId,
          kind: failure.kind,
          stripeCode: failure.code,
          declineCode: failure.declineCode,
        });
        return failure;
      }
    },
    async findRenewalPayments({ customerId, requestId }) {
      // One Customer per chain keeps this short; never `search`, which is eventually consistent (spike R12). Stripe
      // lists newest first; the domain records the earliest payment, so the list is turned around.
      const listed = await client.paymentIntents
        .list({ customer: customerId, limit: 20 })
        .catch((error: unknown) => {
          throw isMissingCustomer(error)
            ? new CustomerMissingError(customerId)
            : error;
        });
      return listed.data
        .filter((pi) => pi.metadata.license_request_id === requestId)
        .map(toRenewalPayment)
        .reverse();
    },
    async createRenewalCheckout({ idempotencyKey, ...i }) {
      try {
        // The domain's renewal-checkout:<id>:<attempt> key, passed through. The input carries no currency: the wrapper
        // picked this driver by the plan's, and the lines are in this account's (owner answer Q-282).
        const session = await client.checkout.sessions.create(
          buildRenewalCheckoutParams(i, { currency, appUrl }),
          { idempotencyKey },
        );
        if (!session.url) {
          throw new Error("stripe driver: a session with no URL");
        }
        return { sessionId: session.id, url: session.url };
      } catch (error) {
        // The domain releases its claim and shows "Couldn't start checkout. Try again." (P22e); a Customer Stripe no
        // longer has starts the chain fresh, with a new Checkout under no Customer (owner answer Q-284).
        logEvent("warn", "payments.renewal_checkout_failed", {
          requestId: i.requestId,
          stripeCode: classifyStripeError(error).code,
        });
        if (i.customerId && isMissingCustomer(error)) {
          throw new CustomerMissingError(i.customerId);
        }
        throw error;
      }
    },
    async expireCheckout(sessionId, idempotencyKey) {
      let status: string | null;
      let code: string;
      try {
        ({ status } = await client.checkout.sessions.expire(
          sessionId,
          {},
          { idempotencyKey },
        ));
        code = `session_${status}`;
      } catch (error) {
        // Spike R8: Stripe refuses to expire a session that isn't open (400, no code), so the session is read back
        // instead of the message: a completed one is adopted by the caller (the double-payment guard, 07 D120). If
        // Stripe can't be read either, it is still unknown and the caller tries again later.
        code = classifyStripeError(error).code;
        status = await client.checkout.sessions.retrieve(sessionId).then(
          (s) => s.status,
          () => null,
        );
      }
      const ended = sessionEnded(status);
      return ended
        ? { ok: true, status: ended }
        : expireFailed(sessionId, code);
    },
  };
}
