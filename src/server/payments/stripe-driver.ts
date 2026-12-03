import "server-only";
import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import { APP_NAME } from "@/lib/app-name";
import type { Currency } from "@/lib/domain/values";
import { payoutsSetupHref } from "@/lib/payouts";
import { env, type StripeKeysEnv, stripeKeysFor } from "../env";
import {
  CURRENCY_ACCOUNT_COUNTRY,
  FAKE_ACCOUNT_PREFIX,
  onboardingReturnUrl,
  type PaymentsDriver,
  type PayoutsReading,
  type StripeCallOutcome,
} from "./driver";
import {
  balanceSettingsKey,
  checkoutSessionKey,
  connectAccountKey,
  transferGroupFor,
} from "./keys";
import {
  buildCheckoutSessionParams,
  classifyStripeError,
  mapPayoutsStatus,
  toAuthorization,
  toCheckoutReading,
  toFoundTransfer,
  toPaymentsEvent,
} from "./stripe-mapping";

// The Stripe driver (02 §5.8, 07 D74, D95, D139): one per currency's platform account, separate charges and transfers.
// P24 built the Connect half and P25 the license checkout; refunds are P25b's, renewals P25c/P25d's.

/** Must equal Stripe.API_VERSION of the pinned stripe@23.0.0 (unit-tested). */
export const STRIPE_API_VERSION = "2026-09-30.endive";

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
    maxNetworkRetries: 2,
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

/** A driver method a later prompt builds: it throws until then. */
const arrivesIn = (what: string) => async (): Promise<never> => {
  throw new Error(`Stripe ${what}`);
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
  const refunds = arrivesIn("refunds arrive in P25b");
  const renewals = arrivesIn("renewal charges arrive in P25c");
  const recovery = arrivesIn("renewal Checkout arrives in P25d");
  return {
    name: "stripe",
    currency,
    async createConnectedAccount({ id, email, displayName }) {
      const account = await client.v2.core.accounts.create(
        {
          contact_email: email,
          display_name: displayName,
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
      // Saving the card for auto-renewal is P25c's (owner answer Q-265's note): never a checkout that silently doesn't.
      if (input.saveCardForRenewal) {
        throw new Error("Stripe checkout with auto-renewal arrives in P25c");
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
      return toAuthorization(
        await client.paymentIntents.retrieve(paymentIntentId, {
          expand: ["latest_charge"],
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
    async parseWebhook(rawBody, signature) {
      // Async verification with the default tolerance, never 0 (07 D107); a bad or foreign signature rejects.
      return toPaymentsEvent(
        await client.webhooks.constructEventAsync(
          rawBody,
          signature,
          webhookSecret,
        ),
      );
    },
    refund: refunds,
    reverseTransfer: refunds,
    detachPaymentMethod: renewals,
    chargeRenewal: renewals,
    findRenewalPayments: renewals,
    createRenewalCheckout: recovery,
    expireCheckout: recovery,
  };
}
