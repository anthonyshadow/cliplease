import "server-only";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { license, renewalPlan } from "@/db/schema";
import type { Currency } from "@/lib/domain/values";
import { isUuid } from "@/lib/validation/uuid";
import { env } from "../env";
import type { PaymentsEvent } from "../payments/driver";
import { onWebhookEvent } from "../payments/events";
import {
  fakeEventBase,
  isFakeCheckoutEnabled,
} from "../payments/fake-checkout";

// The dev card update, /dev/fake-card-update/[licenseId] (owner answer Q-231; 07 D35, D120): a synthetic
// `payment_method.automatically_updated` for the license's chain's saved card, through the webhook's own path, so a
// development or e2e run can reach Payment needed (the fake driver never declines). Same guard as the fake checkout:
// the fake driver in development or test only; otherwise a 404.

/** The brands the page offers (Stripe's `card.brand` values). */
export const FAKE_CARD_BRANDS = ["mastercard", "visa", "amex"] as const;
export type FakeCardBrand = (typeof FAKE_CARD_BRANDS)[number];

/** The card a network update hands over (P22e prompt Task 6). */
const UPDATED_CARD = { last4: "4444", expMonth: 12, expYear: 2031 } as const;

export type FakeCardUpdate = {
  licenseId: string;
  currency: Currency;
  paymentMethodId: string;
  customerId: string | null;
  card: { brand: string | null; last4: string } | null;
};

/** License `licenseId`'s chain's saved card, or null for a 404: the guard is off, the id unknown, or no card saved. */
export async function openFakeCardUpdate(
  licenseId: string,
): Promise<FakeCardUpdate | null> {
  if (!isFakeCheckoutEnabled(env) || !isUuid(licenseId)) return null;
  const [row] = await db
    .select({
      currency: renewalPlan.currency,
      paymentMethodId: renewalPlan.stripePaymentMethodId,
      customerId: renewalPlan.stripeCustomerId,
      brand: renewalPlan.cardBrand,
      last4: renewalPlan.cardLast4,
    })
    .from(license)
    .innerJoin(renewalPlan, eq(renewalPlan.id, license.renewalPlanId))
    .where(eq(license.id, licenseId));
  if (!row?.paymentMethodId) return null;
  return {
    licenseId,
    currency: row.currency,
    paymentMethodId: row.paymentMethodId,
    customerId: row.customerId,
    card: row.last4 ? { brand: row.brand, last4: row.last4 } : null,
  };
}

/** Send card update: the network moved the saved card to `brand` ending 4444 (a brand change needs the buyer). */
export async function sendFakeCardUpdate(
  update: FakeCardUpdate,
  brand: FakeCardBrand,
): Promise<void> {
  const event: PaymentsEvent = {
    ...fakeEventBase(),
    type: "payment_method.automatically_updated",
    paymentMethodId: update.paymentMethodId,
    customerId: update.customerId,
    card: { brand, ...UPDATED_CARD },
    previousBrand: update.card?.brand ?? null,
  };
  await onWebhookEvent(event, update.currency);
}
