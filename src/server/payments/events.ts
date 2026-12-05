import "server-only";
import { and, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { licenseRequest, stripeEvent } from "@/db/schema";
import type {
  Currency,
  LicenseRequestOrigin,
  LicenseRequestStatus,
} from "@/lib/domain/values";
import { isUuid } from "@/lib/validation/uuid";
import { writeAudit } from "../audit";
import { WEBHOOK } from "../auth/actor";
import { runEffects } from "../licensing/effects";
import {
  handlePaymentIntentCanceled,
  markAuthorized,
} from "../licensing/requests";
import {
  applyTransition,
  ignoredEvent,
  reconcileFromStripe,
  STUCK_CLAIM_MINUTES,
} from "../licensing/state-machine";
import { errorName, logEvent } from "../log";
import { applyPaymentMethodUpdate } from "../renewals/card";
import { handleRenewalEvent } from "../renewals/events";
import type { PaymentsEvent } from "./driver";
import { retrieveCheckout } from "./index";

// Stripe's events, as the webhook route (P25) and the dev fake checkout pass them (02 §8.1; 07 D24, D96). Each event is
// claimed once in stripe_event, its request resolved, then routed; nothing here holds a transaction around a payments
// call. Imported from this file, never through ./index: licensing/requests imports ./index.

/** `in_progress`: another delivery of the event is still being handled (the route answers 409; AUDIT-014). */
export type WebhookOutcome =
  | "processed"
  | "duplicate"
  | "ignored"
  | "in_progress";

/** The events that name a request (a session or a PaymentIntent); a card update names a payment method. */
export type RequestEvent = Exclude<
  PaymentsEvent,
  { type: "ignored" | "payment_method.automatically_updated" }
>;

type Handled = {
  outcome: "processed" | "ignored";
  requestId: string | null;
  lastError: string | null;
};

/**
 * Handles one Stripe event (02 §8.1 steps 1–6). `platformCurrency` is the Stripe platform account it came from: the
 * route's [currency], or the request's for a fake event (07 D96). An event seen before is a duplicate once processed;
 * one that never finished is processed again (attempts + 1) once its last delivery failed or its claim went stale (a
 * delivery that died), and is `in_progress` while another delivery still handles it. An exception is stored on the event,
 * which lets the claim go, then rethrown, so Stripe retries it.
 */
export async function onWebhookEvent(
  e: PaymentsEvent,
  platformCurrency: Currency,
): Promise<WebhookOutcome> {
  const claimed = await claim(e, platformCurrency);
  if (claimed !== "claimed") return claimed;
  try {
    const handled = await handle(e, platformCurrency);
    await db
      .update(stripeEvent)
      .set({
        processedAt: sql`now()`,
        licenseRequestId: handled.requestId,
        lastError: handled.lastError,
      })
      .where(eq(stripeEvent.id, e.id));
    return handled.outcome;
  } catch (error) {
    // The stored error lets the claim go, so Stripe's retry runs. Fenced on processed_at: a stale claim's event is taken
    // again, so another delivery of it may have finished meanwhile, and its outcome stands.
    await db
      .update(stripeEvent)
      .set({ lastError: failureOf(error) })
      .where(and(eq(stripeEvent.id, e.id), isNull(stripeEvent.processedAt)));
    throw error;
  }
}

/**
 * Step 1, with a lease (AUDIT-014): `claimed` when this delivery should process the event, a new one or an unfinished
 * one whose last delivery failed (last_error) or whose claim is over STUCK_CLAIM_MINUTES old (longer than any route
 * runs); else `duplicate` once processed, or `in_progress` while another delivery holds it.
 */
async function claim(
  e: PaymentsEvent,
  platformCurrency: Currency,
): Promise<"claimed" | "duplicate" | "in_progress"> {
  // The request is linked once resolved: an unknown id here would break the foreign key.
  const [claimed] = await db
    .insert(stripeEvent)
    .values({
      id: e.id,
      platformCurrency,
      type: e.type === "ignored" ? e.stripeType : e.type,
      livemode: e.livemode,
      objectId: objectIdOf(e),
    })
    .onConflictDoNothing({ target: stripeEvent.id })
    .returning({ id: stripeEvent.id });
  if (claimed) return "claimed";
  const [retried] = await db
    .update(stripeEvent)
    .set({
      attempts: sql`${stripeEvent.attempts} + 1`,
      lastError: null,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(stripeEvent.id, e.id),
        isNull(stripeEvent.processedAt),
        or(
          isNotNull(stripeEvent.lastError),
          sql`${stripeEvent.updatedAt} < now() - make_interval(mins => ${STUCK_CLAIM_MINUTES}::int)`,
        ),
      ),
    )
    .returning({ id: stripeEvent.id });
  if (retried) return "claimed";
  const [held] = await db
    .select({ processedAt: stripeEvent.processedAt })
    .from(stripeEvent)
    .where(eq(stripeEvent.id, e.id));
  return held?.processedAt ? "duplicate" : "in_progress";
}

/** Another platform account's event (07 D96): audited on the event, changes nothing, and stays ignored. */
async function currencyMismatch(
  e: PaymentsEvent,
  data: { requestId: string } | { planId: string },
  requestId: string | null,
): Promise<Handled> {
  await writeAudit(db, WEBHOOK, {
    action: "stripe_event.currency_mismatch",
    entityType: "stripe_event",
    entityId: e.id,
    data,
  });
  return { outcome: "ignored", requestId, lastError: "currency_mismatch" };
}

function objectIdOf(e: PaymentsEvent): string | null {
  if (e.type === "ignored") return null;
  if (e.type === "payment_method.automatically_updated") {
    return e.paymentMethodId;
  }
  return "sessionId" in e ? e.sessionId : e.paymentIntentId;
}

/** Steps 2–4: the request, the account check, then the route by type. */
async function handle(
  e: PaymentsEvent,
  platformCurrency: Currency,
): Promise<Handled> {
  if (e.type === "ignored") {
    return { outcome: "ignored", requestId: null, lastError: null };
  }
  if (e.type === "payment_method.automatically_updated") {
    // A saved card the network updated: its plan's card (07 D120). No request: the event links none. A plan on another
    // platform account is that account's, as for a request (07 D96; owner answer Q-278).
    const updated = await applyPaymentMethodUpdate(
      e,
      platformCurrency,
      WEBHOOK,
    );
    if (updated.outcome === "currency_mismatch") {
      return currencyMismatch(e, { planId: updated.planId }, null);
    }
    return { outcome: updated.outcome, requestId: null, lastError: null };
  }
  const row = await resolveRequest(e);
  if (!row) {
    logEvent("warn", "stripe_event.unmatched", { eventId: e.id, type: e.type });
    return { outcome: "ignored", requestId: null, lastError: null };
  }
  const requestId = row.id;
  // Another account's event for this request: before any transition or payments call (07 D96).
  if (row.currency !== platformCurrency) {
    return currencyMismatch(e, { requestId }, requestId);
  }
  // A renewal row (07 D120): its own branch; the license checkout's handlers never see one.
  if (row.origin !== "checkout") {
    const outcome = await handleRenewalEvent(e, row);
    return { outcome, requestId, lastError: null };
  }
  switch (e.type) {
    case "checkout.session.completed":
    case "payment_intent.amount_capturable_updated":
      await markAuthorized(requestId, WEBHOOK);
      break;
    case "checkout.session.expired":
      await checkoutExpired(row, e.sessionId);
      break;
    case "payment_intent.payment_failed":
      // T12: the buyer can try another card on the same Checkout; nothing changes.
      await writeAudit(db, WEBHOOK, {
        action: "license_request.payment_failed",
        entityType: "license_request",
        entityId: requestId,
        data: { from: row.status },
      });
      break;
    case "payment_intent.succeeded":
      // Always re-read the PaymentIntent (02 §8.1 step 3). A request still in checkout stored none yet: markAuthorized
      // reads the session's and flags a charge made before approval, changing nothing (owner answer Q-266).
      if (row.status === "checkout_pending") {
        await markAuthorized(requestId, WEBHOOK);
      } else {
        await reconcileFromStripe(requestId, { actor: WEBHOOK });
      }
      break;
    case "payment_intent.canceled":
      // A request still in checkout holds no PaymentIntent of its own yet: its session's expiry ends it (T11).
      if (row.status === "checkout_pending") {
        return { outcome: "ignored", requestId, lastError: null };
      }
      await handlePaymentIntentCanceled(requestId);
      break;
  }
  return { outcome: "processed", requestId, lastError: null };
}

type ResolvedRequest = {
  id: string;
  status: LicenseRequestStatus;
  origin: LicenseRequestOrigin;
  currency: Currency;
  sessionId: string | null;
};

/** Step 2: the event's request id, else the session or PaymentIntent the request stored; null when none matches. */
async function resolveRequest(
  e: RequestEvent,
): Promise<ResolvedRequest | null> {
  const columns = {
    id: licenseRequest.id,
    status: licenseRequest.status,
    origin: licenseRequest.origin,
    currency: licenseRequest.currency,
    sessionId: licenseRequest.stripeCheckoutSessionId,
  };
  if (e.requestId && isUuid(e.requestId)) {
    const [byId] = await db
      .select(columns)
      .from(licenseRequest)
      .where(eq(licenseRequest.id, e.requestId));
    if (byId) return byId;
  }
  const [byObject] = await db
    .select(columns)
    .from(licenseRequest)
    .where(
      "sessionId" in e
        ? eq(licenseRequest.stripeCheckoutSessionId, e.sessionId)
        : eq(licenseRequest.stripePaymentIntentId, e.paymentIntentId),
    );
  return byObject ?? null;
}

/**
 * T11 (03 §5.1; 07 D27): the request's own session ended unpaid. Stripe is asked first: a session it calls complete was
 * paid, so the late event changes nothing and is only recorded. A checkout that ends unpaid charges nothing, so there
 * is nothing to cancel.
 */
async function checkoutExpired(
  row: ResolvedRequest,
  sessionId: string,
): Promise<void> {
  if (row.sessionId !== sessionId) {
    logEvent("info", "stripe_event.stale_session", { requestId: row.id });
    return;
  }
  const session = await retrieveCheckout(row.currency, sessionId);
  if (session.status === "complete") {
    await writeAudit(
      db,
      WEBHOOK,
      ignoredEvent(row.id, row.status, "checkout_expired"),
    );
    return;
  }
  const result = await db.transaction((tx) =>
    applyTransition(
      tx,
      row.id,
      "checkout_expired",
      { abandonedAt: new Date(), statusReason: "checkout_expired" },
      WEBHOOK,
    ),
  );
  runEffects(result.effects);
}

/**
 * What last_error keeps of a failure: the error's class and its Postgres code, never its message, which can hold a
 * query's bound values (a buyer's name or email).
 */
function failureOf(error: unknown): string {
  const cause = error instanceof Error ? error.cause : undefined;
  const pgCode =
    cause && typeof cause === "object" && "code" in cause
      ? cause.code
      : undefined;
  return typeof pgCode === "string"
    ? `${errorName(error)} ${pgCode}`
    : errorName(error);
}
