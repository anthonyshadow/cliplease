import "server-only";
import { and, desc, eq } from "drizzle-orm";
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
import {
  claimRenewalAction,
  type RenewalFence,
  releaseRenewalClaim,
} from "./claim";
import {
  adoptRenewalPayment,
  reconcileRenewalPayments,
  retireStoredSession,
} from "./paid";

// The recovery Checkout (03 T20 recovery; 07 D120, D136): the buyer pays a renewal the off-session charge couldn't, on
// /licenses/[licenseId]. Never call PaymentsDriver inside db.transaction (07 D24, D120): claim → reconcile → call →
// fenced finish. P22g adds the manual and reservation purposes; until then a chain with no payment_needed row is closed.

/** The return URL's literal: Stripe substitutes the session id (the fake does on Pay). */
const SESSION_PLACEHOLDER = "{CHECKOUT_SESSION_ID}";

/** Why Pay now didn't open a Checkout (RENEWAL_COPY.payNow.refused words each). */
type RenewalCheckoutRefusal = "renewal_closed" | "already_paid" | "retry";

export type RenewalCheckoutStart =
  | { ok: true; url: string }
  | { ok: false; reason: RenewalCheckoutRefusal };

const refuse = (reason: RenewalCheckoutRefusal): RenewalCheckoutStart => ({
  ok: false,
  reason,
});

/** The chain's open automatic row, with what its Checkout needs: the plan's Customer, email and auto-renewal. */
async function openAutoRow(planId: string) {
  const [row] = await db
    .select({
      id: licenseRequest.id,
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
      customerId: renewalPlan.stripeCustomerId,
      buyerEmail: renewalPlan.buyerEmail,
      autoRenew: renewalPlan.autoRenew,
      title: video.title,
    })
    .from(licenseRequest)
    .innerJoin(renewalPlan, eq(renewalPlan.id, licenseRequest.renewalPlanId))
    .innerJoin(video, eq(video.id, licenseRequest.videoId))
    .where(
      and(
        eq(licenseRequest.renewalPlanId, planId),
        eq(licenseRequest.status, "renewal_pending"),
        eq(licenseRequest.origin, "auto_renewal"),
      ),
    );
  // A renewal row always renews a term and has its deadline (its CHECKs).
  if (!row?.renewsLicenseId || !row.expiresAt) return null;
  return {
    ...row,
    planId,
    renewsLicenseId: row.renewsLicenseId,
    expiresAt: row.expiresAt,
  };
}

type OpenRow = NonNullable<Awaited<ReturnType<typeof openAutoRow>>>;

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
 * Pay now (T20 recovery; 07 D120, D136): a Checkout for the chain's open automatic row in payment_needed, as signed-in
 * buyer `a` (getBuyerLicense re-checks the email). In order: a payment Stripe already has is adopted (owner answer
 * Q-233: never paid twice) → `already_paid`; no payment_needed row, or under 30 minutes to its deadline →
 * `renewal_closed`; the claim (`renewal_checkout`; taken → `retry`); a stored session reused while open with ≥ 5 minutes
 * left, else retired (expired; a complete one adopted: the double-payment guard); then a new session at the row's
 * amounts, saving the card while auto-renewal is on, stored by the fenced finish. A failed call releases the claim →
 * `retry`.
 */
export async function startRenewalCheckout(
  a: BuyerUserActor,
  i: { licenseId: string },
): Promise<RenewalCheckoutStart> {
  const found = await getBuyerLicense({ email: a.email }, i.licenseId);
  const planId = found?.license.renewalPlanId;
  if (!planId) return refuse("renewal_closed");
  const row = await openAutoRow(planId);
  if (!row) {
    return refuse(
      (await renewalPaidFor(planId, i.licenseId))
        ? "already_paid"
        : "renewal_closed",
    );
  }
  try {
    const adopted = await reconcileRenewalPayments(row, a);
    if (adopted) return refuse(adopted === "paid" ? "already_paid" : "retry");
  } catch (error) {
    logEvent("warn", "renewals.checkout_reconcile_failed", {
      requestId: row.id,
      error: errorName(error),
    });
    return refuse("retry");
  }
  const now = new Date();
  const expiresAt = renewalCheckoutExpiresAt(now, row.expiresAt);
  if (!isPaymentNeeded(row) || !expiresAt) return refuse("renewal_closed");
  const claimed = await claimRenewalAction(row, "renewal_checkout");
  if (!claimed) return refuse("retry");
  const { fence } = claimed;
  try {
    if (claimed.sessionId) {
      const stored = await storedSession(row, claimed.sessionId, now, a, fence);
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
        saveCard: row.autoRenew,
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
    logEvent("warn", "renewals.checkout_failed", {
      requestId: row.id,
      error: errorName(error),
    });
    await releaseRenewalClaim(db, row.id, fence);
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
    return refuse(retired.outcome === "paid" ? "already_paid" : "retry");
  }
  return null;
}

/** What the page shows after Stripe's return: paid (with the new term's start), still checking, or nothing to check. */
export type RenewalReturn =
  | { state: "paid"; startsAt: Date }
  | { state: "pending" }
  | { state: "ignored" };

/**
 * The success_url's reconcile (07 D120): chain `planId`'s renewal row that stored `sessionId` (else `ignored`), read from
 * Stripe; a complete session whose PaymentIntent succeeded is recorded through markRenewalPaid as the return URL (a
 * no-op when the webhook won) → `paid`, with the new term's start (the renewed term's end). Anything else is `pending`.
 * The caller checked the license is the signed-in buyer's.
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
      renewedEndsAt: license.endsAt,
    })
    .from(licenseRequest)
    .innerJoin(license, eq(license.id, licenseRequest.renewsLicenseId))
    .where(
      and(
        eq(licenseRequest.renewalPlanId, planId),
        eq(licenseRequest.stripeCheckoutSessionId, sessionId),
      ),
    )
    .orderBy(desc(licenseRequest.createdAt))
    .limit(1);
  if (!row?.renewedEndsAt) return { state: "ignored" };
  const paid = { state: "paid", startsAt: row.renewedEndsAt } as const;
  if (row.status === "approved") return paid;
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
    return outcome === "paid" ? paid : { state: "pending" };
  } catch (error) {
    logEvent("warn", "renewals.checkout_return_failed", {
      requestId: row.id,
      error: errorName(error),
    });
    return { state: "pending" };
  }
}
