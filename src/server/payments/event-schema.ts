import "server-only";
import { z } from "zod";

// The webhook boundary's shape check (AGENTS.md §8): Stripe's signature proves who sent an event, not that the ids and
// card facts the domain reads are well formed. A Stripe event as toPaymentsEvent maps it must match this schema, which
// is also PaymentsEvent's one definition (driver.ts).

const stripeId = (prefix: string) => z.string().startsWith(prefix).max(255);
/** A request id from metadata: anything but a UUID names no request (the event then resolves by its Stripe ids). */
const requestId = z.uuid().nullable().catch(null);

const base = {
  id: stripeId("evt_"),
  livemode: z.boolean(),
  appUrl: z.string().max(2048).nullable(),
};

export const PaymentsEventSchema = z.discriminatedUnion("type", [
  z.object({
    ...base,
    type: z.literal("checkout.session.completed"),
    sessionId: stripeId("cs_"),
    requestId,
    paymentIntentId: stripeId("pi_").nullable(),
  }),
  z.object({
    ...base,
    type: z.literal("checkout.session.expired"),
    sessionId: stripeId("cs_"),
    requestId,
  }),
  z.object({
    ...base,
    type: z.enum([
      "payment_intent.amount_capturable_updated",
      "payment_intent.succeeded",
      "payment_intent.canceled",
      "payment_intent.payment_failed",
    ]),
    paymentIntentId: stripeId("pi_"),
    requestId,
  }),
  // The network updated a saved card (07 D120): a brand change needs the buyer to confirm the next charge.
  z.object({
    ...base,
    type: z.literal("payment_method.automatically_updated"),
    paymentMethodId: stripeId("pm_"),
    customerId: stripeId("cus_").nullable(),
    card: z.object({
      brand: z.string().min(1).max(32),
      last4: z.string().regex(/^\d{4}$/),
      expMonth: z.int().min(1).max(12),
      expYear: z.int().min(2000).max(2100),
    }),
    previousBrand: z.string().min(1).max(32).nullable(),
  }),
  z.object({
    ...base,
    type: z.literal("ignored"),
    stripeType: z.string().min(1).max(255),
  }),
]);
