import "server-only";
import { and, desc, eq, type SQL } from "drizzle-orm";
import { db } from "@/db/client";
import { license, licenseRequest, renewalPlan, video } from "@/db/schema";
import { CHECKOUT_COPY } from "@/lib/licensing/checkout-copy";
import { licenseLineLabel, scopeLabel } from "@/lib/licensing/selection";
import {
  isPaymentNeeded,
  renewalCheckoutExpiresAt,
} from "@/lib/renewals/charge-rules";
import { RENEWAL_CHECKOUT_REUSE_MINUTES } from "@/lib/renewals/constants";
import { MINUTE_MS } from "@/lib/time";
import { myLicensePath } from "@/lib/urls";
import type { BuyerUserActor } from "../auth/actor";
import { getBuyerLicense } from "../buyers/queries";
import { env } from "../env";
import { errorName, logEvent } from "../log";
import { createRenewalCheckout, retrieveCheckout } from "../payments";
import { CustomerMissingError } from "../payments/driver";
import type { RequestContext } from "../request-context";
import {
  claimRenewalAction,
  type RenewalFence,
  releaseRenewalClaim,
} from "./claim";
import { buyerRenewalRow, type RenewalCheckoutRefusal } from "./manual";
import {
  adoptRenewalPayment,
  reconcileRenewalPayments,
  retireStoredSession,
} from "./paid";
import { forgetMissingCustomer } from "./plan";

// The buyer's renewal Checkouts on /licenses/[licenseId] (03 T20; 07 D120–D122, D136): **recovery** (Pay now: a renewal
// the off-session charge couldn't take), **manual** (Renew now: auto-renewal off, from the lock date) and **reservation**
// (Renew for: during the 30-day reservation, the new term starting at payment). Never call PaymentsDriver inside
// db.transaction (07 D24, D120): claim → reconcile → call → fenced finish.

/** The return URL's literal: Stripe substitutes the session id (the fake does on Pay). */
const SESSION_PLACEHOLDER = "{CHECKOUT_SESSION_ID}";

/** Why no Checkout opened (RENEWAL_COPY.payNow.refused words each). */

export type RenewalCheckoutStart =
  | { ok: true; url: string }
  | { ok: false; reason: RenewalCheckoutRefusal };

const refuse = (reason: RenewalCheckoutRefusal): RenewalCheckoutStart => ({
  ok: false,
  reason,
});

/**
 * A renewal row with what its Checkout needs: the plan's Customer and email, and whether the payment saves the card (an
 * automatic row: while auto-renewal is on; a manual one: its box).
 */
async function checkoutRow(where: SQL | undefined) {
  const [row] = await db
    .select({
      id: licenseRequest.id,
      planId: renewalPlan.id,
      origin: licenseRequest.origin,
      currency: licenseRequest.currency,
      expiresAt: licenseRequest.expiresAt,
      renewsLicenseId: licenseRequest.renewsLicenseId,
      licensePriceCents: licenseRequest.licensePriceCents,
      platformFeeCents: licenseRequest.platformFeeCents,
      useKey: licenseRequest.useKey,
      termKey: licenseRequest.termKey,
      territoryKey: licenseRequest.territoryKey,
      territoryCode: licenseRequest.territoryCode,
      exclusive: licenseRequest.exclusive,
      renewalBuyerActionAt: licenseRequest.renewalBuyerActionAt,
      renewalLastDeclineCode: licenseRequest.renewalLastDeclineCode,
      autoRenewOptIn: licenseRequest.autoRenewOptIn,
      customerId: renewalPlan.stripeCustomerId,
      buyerEmail: renewalPlan.buyerEmail,
      autoRenew: renewalPlan.autoRenew,
      title: video.title,
    })
    .from(licenseRequest)
    .innerJoin(renewalPlan, eq(renewalPlan.id, licenseRequest.renewalPlanId))
    .innerJoin(video, eq(video.id, licenseRequest.videoId))
    .where(and(eq(licenseRequest.status, "renewal_pending"), where));
  // A renewal row always renews a term and has its deadline (its CHECKs).
  if (!row?.renewsLicenseId || !row.expiresAt) return null;
  return {
    ...row,
    renewsLicenseId: row.renewsLicenseId,
    expiresAt: row.expiresAt,
    saveCard:
      row.origin === "auto_renewal" ? row.autoRenew : row.autoRenewOptIn,
  };
}

/** The chain's open automatic row. */
const openAutoRow = (planId: string) =>
  checkoutRow(
    and(
      eq(licenseRequest.renewalPlanId, planId),
      eq(licenseRequest.origin, "auto_renewal"),
    ),
  );

type OpenRow = NonNullable<Awaited<ReturnType<typeof checkoutRow>>>;

/** Whether the chain paid the renewal of term `licenseId` already. */
async function renewalPaidFor(
  planId: string,
  licenseId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ id: licenseRequest.id })
    .from(licenseRequest)
    .where(
      and(
        eq(licenseRequest.renewalPlanId, planId),
        eq(licenseRequest.renewsLicenseId, licenseId),
        eq(licenseRequest.status, "approved"),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * A renewal Checkout for license `licenseId`'s chain, as signed-in buyer `a` (getBuyerLicense re-checks the email):
 * Pay now while the chain's automatic row needs the buyer (recovery); else, with auto-renewal off, Renew now (manual) or,
 * during the reservation, Renew for (reservation), with the box ("Renew automatically …") as `autoRenew` and the
 * request's address and user agent for the consents.
 */
export async function startRenewalCheckout(
  a: BuyerUserActor,
  i: { licenseId: string; autoRenew?: boolean; expectedTotalCents?: number },
  ctx: RequestContext = { ip: null, userAgent: null },
): Promise<RenewalCheckoutStart> {
  const found = await getBuyerLicense({ email: a.email }, i.licenseId);
  const planId = found?.license.renewalPlanId;
  if (!planId) return refuse("renewal_closed");
  const row = await openAutoRow(planId);
  if (row) return payNow(a, row);
  const [plan] = await db
    .select({ autoRenew: renewalPlan.autoRenew })
    .from(renewalPlan)
    .where(eq(renewalPlan.id, planId));
  if (plan?.autoRenew) {
    return refuse(
      (await renewalPaidFor(planId, i.licenseId))
        ? "already_paid"
        : "renewal_closed",
    );
  }
  const manual = await buyerRenewalRow(
    a,
    planId,
    { box: i.autoRenew === true, expectedTotalCents: i.expectedTotalCents },
    ctx,
  );
  if (!manual.ok) return manual;
  const created = await checkoutRow(eq(licenseRequest.id, manual.rowId));
  const expiresAt = created
    ? renewalCheckoutExpiresAt(new Date(), created.expiresAt)
    : null;
  if (!created || !expiresAt) return refuse("renewal_closed");
  return openCheckout(a, created, expiresAt);
}

/**
 * Pay now (T20 recovery; 07 D120, D136): the automatic row in payment_needed. A payment Stripe already has is adopted
 * (owner answer Q-233: never paid twice) → `already_paid`, and one still processing → `retry` (Q-272: no Checkout beside
 * it); not payment_needed, or under 30 minutes to its deadline → `renewal_closed`; then the Checkout, saving the card
 * while auto-renewal is on, with no Customer once the reconcile found Stripe no longer has the plan's (Q-284).
 */
async function payNow(
  a: BuyerUserActor,
  row: OpenRow,
): Promise<RenewalCheckoutStart> {
  let found: Awaited<ReturnType<typeof reconcileRenewalPayments>>;
  try {
    found = await reconcileRenewalPayments(row, a);
  } catch (error) {
    logEvent("warn", "renewals.checkout_reconcile_failed", {
      requestId: row.id,
      error: errorName(error),
    });
    return refuse("retry");
  }
  if (found === "paid") return refuse("already_paid");
  if (found && found !== "customer_missing") return refuse("retry");
  const expiresAt = renewalCheckoutExpiresAt(new Date(), row.expiresAt);
  if (!isPaymentNeeded(row) || !expiresAt) return refuse("renewal_closed");
  // A Customer Stripe no longer has was forgotten: the Checkout collects a card under a new one (Q-284).
  const customerId = found === "customer_missing" ? null : row.customerId;
  return openCheckout(a, { ...row, customerId }, expiresAt);
}

/**
 * The Checkout of `row`: the claim (`renewal_checkout`; taken → `retry`); a stored session reused while open with ≥ 5
 * minutes left, else retired (expired; a complete one adopted: the double-payment guard); then a new session at the
 * row's amounts until `expiresAt`, saving the card as the row says, stored by the fenced finish. A failed call
 * releases the claim → `retry`; a Customer Stripe no longer has starts the plan fresh and opens again with none, on a
 * new claim, so a new key (owner answer Q-284).
 */
async function openCheckout(
  a: BuyerUserActor,
  row: OpenRow,
  expiresAt: Date,
): Promise<RenewalCheckoutStart> {
  const claimed = await claimRenewalAction(row, "renewal_checkout");
  if (!claimed) return refuse("retry");
  const { fence } = claimed;
  try {
    if (claimed.sessionId) {
      const stored = await storedSession(
        row,
        claimed.sessionId,
        new Date(),
        a,
        fence,
      );
      if (stored) return stored;
    }
    const returnTo = `${env.APP_URL}${myLicensePath(row.renewsLicenseId)}`;
    const created = await createRenewalCheckout(
      row.currency,
      {
        requestId: row.id,
        renewsLicenseId: row.renewsLicenseId,
        customerId: row.customerId,
        buyerEmail: row.buyerEmail,
        licensePriceCents: row.licensePriceCents,
        platformFeeCents: row.platformFeeCents,
        licenseLabel: CHECKOUT_COPY.renewal.label(
          licenseLineLabel({
            title: row.title,
            scopeLabel: scopeLabel(row),
            exclusive: row.exclusive,
          }),
        ),
        saveCard: row.saveCard,
        expiresAt,
        successUrl: `${returnTo}?session_id=${SESSION_PLACEHOLDER}`,
        cancelUrl: `${returnTo}?checkout=canceled`,
      },
      claimed.stripeAttempt,
    );
    const kept = await releaseRenewalClaim(db, row.id, fence, {
      stripeCheckoutSessionId: created.sessionId,
    });
    return kept ? { ok: true, url: created.url } : refuse("retry");
  } catch (error) {
    await releaseRenewalClaim(db, row.id, fence);
    if (error instanceof CustomerMissingError) {
      await forgetMissingCustomer({
        planId: row.planId,
        customerId: error.customerId,
        step: "checkout",
      });
      return openCheckout(a, { ...row, customerId: null }, expiresAt);
    }
    logEvent("warn", "renewals.checkout_failed", {
      requestId: row.id,
      error: errorName(error),
    });
    return refuse("retry");
  }
}

/**
 * The row's stored session under the claim: reused while open with ≥ 5 minutes left; else retired, so no two sessions
 * can be paid (a complete one's payment adopted → `already_paid`). Null once a new one may be created; throws when
 * Stripe didn't answer.
 */
async function storedSession(
  row: OpenRow,
  sessionId: string,
  now: Date,
  a: BuyerUserActor,
  fence: RenewalFence,
): Promise<RenewalCheckoutStart | null> {
  const session = await retrieveCheckout(row.currency, sessionId);
  const left = session.expiresAt
    ? session.expiresAt.getTime() - now.getTime()
    : 0;
  if (
    session.status === "open" &&
    session.url &&
    left >= RENEWAL_CHECKOUT_REUSE_MINUTES * MINUTE_MS
  ) {
    await releaseRenewalClaim(db, row.id, fence);
    return { ok: true, url: session.url };
  }
  const retired = await retireStoredSession(row, sessionId, a, { fence });
  if (retired.kind === "failed") {
    throw new Error("renewals: the stored session didn't expire");
  }
  if (retired.kind === "paid") {
    // A recorded payment released the claim with the row; any other (one still processing, a mismatch) leaves the row
    // waiting, so the claim is released here, not left for the buyer's next tap to find stuck.
    await releaseRenewalClaim(db, row.id, fence);
    return refuse(retired.outcome === "paid" ? "already_paid" : "retry");
  }
  return null;
}

/**
 * What the page shows after Stripe's return: paid (with the new term's start, and whether it started at the payment: a
 * reservation purchase), still checking, or nothing to check.
 */
export type RenewalReturn =
  | { state: "paid"; startsAt: Date; startedAtPayment: boolean }
  | { state: "pending" }
  | { state: "ignored" };

/**
 * The success_url's reconcile (07 D120): chain `planId`'s renewal row that stored `sessionId` (else `ignored`), read from
 * Stripe; a complete session whose PaymentIntent succeeded is recorded through markRenewalPaid as the return URL (a
 * no-op when the webhook won) → `paid`, with the new term's start (the renewed term's end; a reservation purchase's
 * payment time). Anything else is `pending`. The caller checked the license is the signed-in buyer's.
 */
export async function reconcileRenewalCheckoutReturn(
  planId: string,
  sessionId: string,
): Promise<RenewalReturn> {
  const [row] = await db
    .select({
      id: licenseRequest.id,
      status: licenseRequest.status,
      currency: licenseRequest.currency,
      reservationId: licenseRequest.renewalReservationId,
    })
    .from(licenseRequest)
    .where(
      and(
        eq(licenseRequest.renewalPlanId, planId),
        eq(licenseRequest.stripeCheckoutSessionId, sessionId),
      ),
    )
    .orderBy(desc(licenseRequest.createdAt))
    .limit(1);
  if (!row) return { state: "ignored" };
  if (row.status === "approved") return paidReturn(row);
  if (row.status !== "renewal_pending") return { state: "ignored" };
  try {
    const session = await retrieveCheckout(row.currency, sessionId);
    if (session.requestId !== row.id) return { state: "ignored" };
    if (session.status !== "complete" || !session.paymentIntentId) {
      return { state: "pending" };
    }
    const outcome = await adoptRenewalPayment(row, session.paymentIntentId, {
      kind: "system",
      source: "return_url",
    });
    return outcome === "paid" ? paidReturn(row) : { state: "pending" };
  } catch (error) {
    logEvent("warn", "renewals.checkout_return_failed", {
      requestId: row.id,
      error: errorName(error),
    });
    return { state: "pending" };
  }
}

/** A paid row's return: the start of the term it issued; a reservation's purchase starts at the payment (07 D122). */
async function paidReturn(row: {
  id: string;
  reservationId: string | null;
}): Promise<RenewalReturn> {
  const [issued] = await db
    .select({ startsAt: license.startsAt })
    .from(license)
    .where(eq(license.licenseRequestId, row.id));
  return issued
    ? {
        state: "paid",
        startsAt: issued.startsAt,
        startedAtPayment: row.reservationId !== null,
      }
    : { state: "pending" };
}

/**
 * Whether chain `planId` (of video `videoId`, which takes the request index)'s latest manual renewal was stopped by a
 * price change (owner answer Q-250), for a canceled return: its Checkout was expired, so the buyer only ever comes back
 * that way.
 */
export async function manualRenewalStoppedForPrice(chain: {
  planId: string;
  videoId: string;
}): Promise<boolean> {
  const [latest] = await db
    .select({
      status: licenseRequest.status,
      statusReason: licenseRequest.statusReason,
    })
    .from(licenseRequest)
    .where(
      and(
        eq(licenseRequest.videoId, chain.videoId),
        eq(licenseRequest.renewalPlanId, chain.planId),
        eq(licenseRequest.origin, "manual_renewal"),
      ),
    )
    .orderBy(desc(licenseRequest.createdAt))
    .limit(1);
  return (
    latest?.status === "renewal_canceled" &&
    latest.statusReason === "price_changed"
  );
}
