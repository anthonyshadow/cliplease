import { after } from "next/server";
import { retryEmailOutbox } from "@/server/email/send";
import { enabledCurrencies, env } from "@/server/env";
import { errorName, logEvent } from "@/server/log";
import type { PaymentsEvent } from "@/server/payments/driver";
import { onWebhookEvent } from "@/server/payments/events";
import { paymentsDriver } from "@/server/payments/registry";

// Stripe's events for one platform account (02 §8.1; 07 D96, D107): `/api/stripe/webhook/cad` in the MVP. The account is
// the path's currency, checked before the body is read; its own secret verifies the signature, so another account's
// event fails. Nothing here logs a payload.

/** A capture an auto-approve runs in after() and a transfer stay inside this, and the money claims' 2-minute lease. */
export const maxDuration = 60;

export async function POST(
  request: Request,
  ctx: RouteContext<"/api/stripe/webhook/[currency]">,
): Promise<Response> {
  const { currency: segment } = await ctx.params;
  const currency = enabledCurrencies().find((c) => c === segment);
  if (!currency) return new Response("Not found", { status: 404 });
  const signature = request.headers.get("stripe-signature");
  if (!signature) return new Response("Missing signature", { status: 400 });
  const raw = await request.text();

  let event: PaymentsEvent;
  try {
    event = await paymentsDriver(currency).parseWebhook(raw, signature);
  } catch {
    return new Response("Invalid signature", { status: 400 });
  }
  if (event.livemode) {
    return new Response("Live events not accepted", { status: 400 });
  }
  // Another environment on the same test account (07 D51): not ours, and nothing is stored. A card Checkout saved has no
  // metadata, so a card update is matched by the plan holding the card instead (owner answer Q-278).
  if (
    event.type !== "ignored" &&
    event.type !== "payment_method.automatically_updated" &&
    event.appUrl !== env.APP_URL
  ) {
    return Response.json({ outcome: "ignored" });
  }
  try {
    const outcome = await onWebhookEvent(event, currency);
    after(() => retryEmailOutbox({ limit: 20 }));
    // Another delivery still handles the event: a non-2xx, so Stripe sends it again later (AUDIT-014).
    return Response.json(
      { outcome },
      { status: outcome === "in_progress" ? 409 : 200 },
    );
  } catch (error) {
    logEvent("error", "stripe.webhook_failed", {
      eventId: event.id,
      currency,
      error: errorName(error),
    });
    return new Response("Handler error", { status: 500 });
  }
}
