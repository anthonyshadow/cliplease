import "server-only";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { license, licenseRequest, renewalPlan } from "@/db/schema";
import type { Currency } from "@/lib/domain/values";
import { NOT_CHARGED } from "@/lib/licensing/transitions";
import { writeAudit } from "../audit";
import { RENEWALS } from "../auth/actor";
import { errorName, logEvent } from "../log";
import { detachPaymentMethod, getAuthorization } from "../payments";
import { clearPlanCard } from "./plan";

// A saved card's life (02 §5.13, §9.16; 07 D115, D125; I41): a card saved by an auto-renewal opt-in is detached when its
// request ends without a license. Best effort, after commit: it never throws and never changes a status; a failure is
// audited for the admin's Events (renewal_plan.pm_detach_failed). The `{ planId }` form detaches a plan's card once its
// auto-renewal is off (a chain's end without renewal, P22d; turning it off, P22g); `{ planId, replaced }` the card a
// buyer-present renewal payment replaced (P22e).

/**
 * Detaches a card saved for auto-renewal (02 §5.13), best effort after commit, never throwing. `{ requestId }`: the card a
 * request saved, once it ended without a license. `{ planId }`: the card a plan holds, once auto-renewal is off (a
 * chain's end, P22d; turning it off, P22g), then the plan forgets it. `{ planId, replaced, currency }`: the card a
 * buyer-present renewal payment replaced, once the new one is the plan's (07 D115; P22e).
 */
export async function detachSavedCard(
  target:
    | { requestId: string }
    | { planId: string }
    | { planId: string; replaced: string; currency: Currency },
): Promise<void> {
  try {
    if ("replaced" in target) await detachReplacedCard(target);
    else if ("planId" in target) await detachPlanCard(target.planId);
    else await detachRequestCard(target.requestId);
  } catch (error) {
    logEvent("warn", "renewals.pm_detach_error", {
      ...target,
      error: errorName(error),
    });
  }
}

/**
 * An opted-in checkout row with a PaymentIntent, in one of NOT_CHARGED, and no license. The card's id comes from the
 * authorization (no column holds it before a plan exists). A read that throws, or a detach that fails, writes
 * renewal_plan.pm_detach_failed on the request with its code.
 */
async function detachRequestCard(requestId: string): Promise<void> {
  const [row] = await db
    .select({
      currency: licenseRequest.currency,
      origin: licenseRequest.origin,
      autoRenewOptIn: licenseRequest.autoRenewOptIn,
      status: licenseRequest.status,
      paymentIntentId: licenseRequest.stripePaymentIntentId,
      licensed: sql<boolean>`exists (select 1 from ${license} l where l.license_request_id = ${licenseRequest.id})`,
    })
    .from(licenseRequest)
    .where(eq(licenseRequest.id, requestId));
  if (
    !row?.paymentIntentId ||
    row.origin !== "checkout" ||
    !row.autoRenewOptIn ||
    row.licensed ||
    !NOT_CHARGED.has(row.status)
  ) {
    return;
  }
  const failed = (paymentMethodId: string | null, code: string) =>
    writeAudit(db, RENEWALS, {
      action: "renewal_plan.pm_detach_failed",
      entityType: "license_request",
      entityId: requestId,
      data: { paymentMethodId, code },
    });
  let paymentMethodId: string | null;
  try {
    ({ paymentMethodId } = await getAuthorization(
      row.currency,
      row.paymentIntentId,
    ));
  } catch {
    await failed(null, "authorization_read_failed");
    return;
  }
  if (!paymentMethodId) return;
  const outcome = await detachPaymentMethod(row.currency, paymentMethodId);
  if (!outcome.ok) await failed(paymentMethodId, outcome.code);
}

/**
 * The plan's card, once auto-renewal is off: detached with its key, then cleared on the plan (clearPlanCard). A failed
 * detach writes renewal_plan.pm_detach_failed on the plan and leaves the card where it is (P22g's sweep retries it).
 */
async function detachPlanCard(planId: string): Promise<void> {
  const [plan] = await db
    .select({
      currency: renewalPlan.currency,
      autoRenew: renewalPlan.autoRenew,
      paymentMethodId: renewalPlan.stripePaymentMethodId,
    })
    .from(renewalPlan)
    .where(eq(renewalPlan.id, planId));
  if (!plan?.paymentMethodId || plan.autoRenew) return;
  const outcome = await detachPaymentMethod(
    plan.currency,
    plan.paymentMethodId,
  );
  if (!outcome.ok) {
    await planDetachFailed(planId, plan.paymentMethodId, outcome.code);
    return;
  }
  await clearPlanCard(db, planId, plan.paymentMethodId);
}

/** A plan's card that didn't detach, for the admin's Events (P22g's sweep retries it). */
const planDetachFailed = (
  planId: string,
  paymentMethodId: string,
  code: string,
) =>
  writeAudit(db, RENEWALS, {
    action: "renewal_plan.pm_detach_failed",
    entityType: "renewal_plan",
    entityId: planId,
    data: { paymentMethodId, code },
  });

/** The card a buyer-present renewal payment replaced, detached with its key; the plan already holds the new one. */
async function detachReplacedCard(t: {
  planId: string;
  replaced: string;
  currency: Currency;
}): Promise<void> {
  const outcome = await detachPaymentMethod(t.currency, t.replaced);
  if (!outcome.ok) await planDetachFailed(t.planId, t.replaced, outcome.code);
}
