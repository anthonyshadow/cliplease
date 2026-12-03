import "server-only";
import { randomUUID } from "node:crypto";
import Stripe from "stripe";
import { APP_NAME } from "@/lib/app-name";
import type { Currency } from "@/lib/domain/values";
import { payoutsSetupHref } from "@/lib/payouts";
import { env, type StripeKeysEnv, stripeKeysFor } from "../env";
import { errorName } from "../log";
import {
  CURRENCY_ACCOUNT_COUNTRY,
  FAKE_ACCOUNT_PREFIX,
  type MoneyCallFailure,
  onboardingReturnUrl,
  type PaymentsDriver,
  type PayoutsReading,
} from "./driver";
import { balanceSettingsKey, connectAccountKey } from "./keys";

// The Stripe driver (02 §5.8, 07 D74, D95, D139): one per currency's platform account, separate charges and transfers.
// P24 builds the Connect half; Checkout, webhooks, capture and transfers are P25's, refunds P25b's, renewals P25c/P25d's.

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

/**
 * A Stripe call's failure as a money-call outcome (07 D25): a lost connection or timeout, a rate limit or a 5xx may pass
 * on a retry (transient); any other Stripe error is Stripe's answer (permanent, its code, else its type).
 */
export function stripeFailure(error: unknown): MoneyCallFailure {
  if (!(error instanceof Stripe.errors.StripeError)) {
    return { ok: false, kind: "transient", code: errorName(error) };
  }
  const transient =
    error instanceof Stripe.errors.StripeConnectionError ||
    error instanceof Stripe.errors.StripeRateLimitError ||
    (error.statusCode ?? 0) >= 500;
  return {
    ok: false,
    kind: transient ? "transient" : "permanent",
    code: error.code ?? error.type,
  };
}

/**
 * payouts_status from a v2 account (research stripe.md §4.4; gating is on stripe_transfers only). Spike S2: right after
 * hosted onboarding, while Stripe verifies, the capability is still `restricted` with nothing due: that window reads as
 * `pending` ("Stripe is checking your details"), so the status and needsInfo always agree.
 */
function mapPayoutsStatus(account: Stripe.V2.Core.Account): PayoutsReading {
  const balance =
    account.configuration?.recipient?.capabilities?.stripe_balance;
  const transfers = balance?.stripe_transfers?.status;
  const deadline = account.requirements?.summary?.minimum_deadline?.status;
  const needsInfo = deadline === "currently_due" || deadline === "past_due";
  return {
    status:
      transfers === "restricted" && !needsInfo
        ? "pending"
        : (transfers ?? "not_started"),
    payoutsActive: balance?.payouts?.status === "active",
    needsInfo,
  };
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

/** The driver for `currency`'s platform account through `client` (stripeClient in the app, an offline one in tests). */
export function createStripeDriver({
  client,
  currency,
  appUrl,
}: {
  client: Stripe;
  currency: Currency;
  appUrl: string;
}): PaymentsDriver {
  const checkout = arrivesIn("checkout arrives in P25");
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
      try {
        await client.balanceSettings.update(
          { payments: { debit_negative_balances: true } },
          {
            stripeAccount: accountId,
            idempotencyKey: balanceSettingsKey(accountId, randomUUID()),
          },
        );
        return { ok: true };
      } catch (error) {
        return stripeFailure(error);
      }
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
      if (accountId.startsWith(FAKE_ACCOUNT_PREFIX))
        return FAKE_ACCOUNT_READING;
      const account = await client.v2.core.accounts.retrieve(accountId, {
        include: ["configuration.recipient", "requirements"],
      });
      return mapPayoutsStatus(account);
    },
    createCheckout: checkout,
    retrieveCheckout: checkout,
    getAuthorization: checkout,
    capture: checkout,
    cancel: checkout,
    createTransfer: checkout,
    findTransfers: checkout,
    parseWebhook: checkout,
    refund: refunds,
    reverseTransfer: refunds,
    detachPaymentMethod: renewals,
    chargeRenewal: renewals,
    findRenewalPayments: renewals,
    createRenewalCheckout: recovery,
    expireCheckout: recovery,
  };
}
