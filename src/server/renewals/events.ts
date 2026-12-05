import "server-only";
import { db } from "@/db/client";
import type { Currency } from "@/lib/domain/values";
import { writeAudit } from "../audit";
import { WEBHOOK } from "../auth/actor";
import { logEvent } from "../log";
import { retrieveCheckout } from "../payments";
import type { RequestEvent } from "../payments/events";
import { settleFailedRenewalPayment } from "./charge";
import { clearStoredSession } from "./claim";
import { adoptRenewalPayment } from "./paid";

// The webhook's renewal branch (02 §8.1; 03 T16; 07 D120): a renewal row's events. The license checkout's handlers never
// see one. Nothing here holds a transaction around a payments call; markRenewalPaid is idempotent, so the charge's
// finish, the Checkout return and this backup can each see the payment first.

/** Records a succeeded PaymentIntent on the row (the flags of a late, duplicate or wrong one are markRenewalPaid's). */
async function paidBy(
  row: { id: string; currency: Currency },
  paymentIntentId: string,
): Promise<void> {
  const outcome = await adoptRenewalPayment(row, paymentIntentId, WEBHOOK);
  if (outcome === null) {
    logEvent("info", "renewals.webhook_not_succeeded", { requestId: row.id });
  }
}

/**
 * Routes one event for renewal row `row` (the caller checked its account, 07 D96): a completed recovery Checkout and a
 * succeeded PaymentIntent are re-read from Stripe and recorded paid; an expired session clears the row's stored one
 * (only that one, only while the row waits; no status change); a failed PaymentIntent is audited, and finishes a row that
 * waited on it while it processed (settleFailedRenewalPayment, Q-272); the others don't apply to a charged-now renewal.
 */
export async function handleRenewalEvent(
  e: RequestEvent,
  row: { id: string; currency: Currency },
): Promise<"processed" | "ignored"> {
  switch (e.type) {
    case "checkout.session.completed": {
      // Re-read, never the event body (02 §8.1 step 3; P25d): the session Stripe holds now must be this row's, and its
      // PaymentIntent, re-read in paidBy, must have succeeded. The PaymentIntent decides, not the session's status: the
      // stateless fake reads a renewal session as open until the row is approved.
      const session = await retrieveCheckout(row.currency, e.sessionId);
      if (session.requestId !== row.id || !session.paymentIntentId) {
        return "ignored";
      }
      await paidBy(row, session.paymentIntentId);
      return "processed";
    }
    case "payment_intent.succeeded":
      await paidBy(row, e.paymentIntentId);
      return "processed";
    case "checkout.session.expired":
      await clearStoredSession(row.id, e.sessionId);
      return "processed";
    case "payment_intent.payment_failed":
      await writeAudit(db, WEBHOOK, {
        action: "renewal.payment_failed",
        entityType: "license_request",
        entityId: row.id,
        data: { paymentIntentId: e.paymentIntentId },
      });
      await settleFailedRenewalPayment(row.id);
      return "processed";
    case "payment_intent.amount_capturable_updated":
    case "payment_intent.canceled":
      return "ignored";
  }
}
