import "server-only";
import type { Currency } from "@/lib/domain/values";
import {
  type Env,
  enabledCurrencies,
  env,
  isDevAppEnv,
  type StripeKeysEnv,
  stripeKeysFor,
} from "@/server/env";
import type { PaymentsDriver } from "./driver";
import { createFakeDriver } from "./fake-driver";
import { createStripeDriver, stripeClient } from "./stripe-driver";

// One payments driver per currency (07 D95): each currency has its own Stripe platform account.

export { CURRENCY_ACCOUNT_COUNTRY } from "./driver";

export class CurrencyNotEnabledError extends Error {
  constructor(currency: Currency) {
    super(`Currency ${currency} is not in ENABLED_CURRENCIES`);
    this.name = "CurrencyNotEnabledError";
  }
}

type RegistryEnv = Pick<
  Env,
  "APP_ENV" | "PAYMENTS_DRIVER" | "ENABLED_CURRENCIES" | "APP_URL"
> &
  StripeKeysEnv;

/** A memoized currency → driver lookup for `e` (the app's env in production code, an injected one in tests). */
export function createPaymentsRegistry(
  e: RegistryEnv,
): (currency: Currency) => PaymentsDriver {
  const drivers = new Map<Currency, PaymentsDriver>();
  return (currency) => {
    const known = drivers.get(currency);
    if (known) return known;
    if (!enabledCurrencies(e).includes(currency)) {
      throw new CurrencyNotEnabledError(currency);
    }
    if (e.PAYMENTS_DRIVER === "fake" && !isDevAppEnv(e.APP_ENV)) {
      throw new Error(
        "The fake payments driver runs only when APP_ENV is development or test",
      );
    }
    const driver =
      e.PAYMENTS_DRIVER === "stripe"
        ? createStripeDriver({
            client: stripeClient(currency, e),
            currency,
            appUrl: e.APP_URL,
            webhookSecret: stripeKeysFor(currency, e).webhookSecret,
          })
        : createFakeDriver({ currency, appUrl: e.APP_URL });
    drivers.set(currency, driver);
    return driver;
  };
}

let fromEnv: ((currency: Currency) => PaymentsDriver) | undefined;

/** The driver for `currency`'s platform account, by env.PAYMENTS_DRIVER; memoized per currency. */
export function paymentsDriver(currency: Currency): PaymentsDriver {
  fromEnv ??= createPaymentsRegistry(env);
  return fromEnv(currency);
}
