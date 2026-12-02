import "server-only";
import { setTimeout as sleep } from "node:timers/promises";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { license, licenseRequest, renewalPlan } from "@/db/schema";
import { AUTO_RENEW_OFF_WARNING_VERSION } from "@/lib/renewals/constants";
import { normalizeEmail } from "@/lib/validation/email";
import { isUuid } from "@/lib/validation/uuid";
import type { BuyerUserActor } from "../auth/actor";
import { afterResponse, runEffects } from "../licensing/effects";
import type { RequestContext } from "../request-context";
import { detachSavedCard, queueAutoRenewChanged } from "./auto-renew";
import { closeOpenRows } from "./chain-end";
import { CLAIM_IS_FREE } from "./claim";
import { recordRenewalConsent } from "./consent";
import { retireStoredSession } from "./paid";
import { turnAutoRenewOff } from "./plan";
import { applyOpenProposals } from "./proposals";

// Turning auto-renewal off (02 §6.1; 03 §5.6; 06 §16.1; 07 D121, D138; owner answers OQ-47, Q-242): free at any time,
// never shortens the license, no reservation. A charge in flight finishes first, so the buyer learns whether this
// renewal was already paid; no new charge starts once it commits (claimRenewalAction re-checks auto_renew under the plan
// lock).

/** How long the action waits for a charge in flight, inside the page's 60 s (P22e) and P22g's plan §5. */
const CHARGE_WAIT_MS = 45_000;
const POLL_MS = 1_000;

export type TurnOffResult =
  | {
      ok: true;
      /** The term's renewal was already paid: the new term stands; auto-renewal is off for the terms after it. */
      renewalAlreadyPaid: boolean;
      /** The chain's current term's end: "Your license stays valid until {end_date}." */
      endsAt: Date;
    }
  /** `charging`: a charge in flight didn't finish within the wait, or Stripe couldn't retire a stored Checkout. */
  | { ok: false; reason: "not_found" | "warning_required" | "charging" };

/** Plan `planId`'s open renewal row (closeOpenRows: only the current term's can be open), or none. */
const openRowOf = (planId: string) =>
  db
    .select({
      id: licenseRequest.id,
      currency: licenseRequest.currency,
      sessionId: licenseRequest.stripeCheckoutSessionId,
      claimFree: CLAIM_IS_FREE,
    })
    .from(licenseRequest)
    .where(
      and(
        eq(licenseRequest.renewalPlanId, planId),
        eq(licenseRequest.status, "renewal_pending"),
      ),
    );

/**
 * Lets the open row settle, outside any transaction: a stored Checkout is retired (a complete one's payment recorded),
 * a live charge claim is waited for until `deadline` (epoch ms). False when it didn't settle in time.
 */
async function settleOpenRow(
  planId: string,
  a: BuyerUserActor,
  deadline: number,
): Promise<boolean> {
  for (;;) {
    const [row] = await openRowOf(planId);
    if (!row) return true;
    if (row.sessionId) {
      const retired = await retireStoredSession(row, row.sessionId, a);
      if (retired.kind === "failed") return false;
      continue;
    }
    if (row.claimFree) return true;
    if (Date.now() >= deadline) return false;
    await sleep(POLL_MS);
  }
}

/**
 * Turns license `licenseId`'s chain's auto-renewal off for signed-in buyer `a`, whose email must be the plan's (else
 * `not_found`), once they confirmed the OQ-47 warning (else `warning_required`, nothing written). Already off: nothing
 * written, ok. Else, in one transaction under the plan lock: the `auto_renew_off` consent (the warning's version, the
 * buyer's address and user agent), auto-renewal off (`buyer_turned_off`), the open renewal row canceled
 * (`auto_renew_off`), the open proposals applied (07 D138), one `auto-renew-changed`. A claim that raced the plan lock
 * is waited for once more, within the same CHARGE_WAIT_MS, and its row canceled once free. The saved card is detached
 * after the response.
 */
export async function turnOffAutoRenew(
  a: BuyerUserActor,
  i: { licenseId: string; confirmedWarning: unknown },
  ctx: RequestContext,
): Promise<TurnOffResult> {
  if (i.confirmedWarning !== true) {
    return { ok: false, reason: "warning_required" };
  }
  if (!isUuid(i.licenseId)) return { ok: false, reason: "not_found" };
  const [target] = await db
    .select({ planId: renewalPlan.id })
    .from(license)
    .innerJoin(renewalPlan, eq(renewalPlan.id, license.renewalPlanId))
    .where(
      and(
        eq(license.id, i.licenseId),
        eq(renewalPlan.buyerEmail, normalizeEmail(a.email)),
      ),
    );
  if (!target) return { ok: false, reason: "not_found" };
  const { planId } = target;
  const deadline = Date.now() + CHARGE_WAIT_MS;
  if (!(await settleOpenRow(planId, a, deadline))) {
    return { ok: false, reason: "charging" };
  }
  const done = await db.transaction(async (tx) => {
    const [plan] = await tx
      .select()
      .from(renewalPlan)
      .where(eq(renewalPlan.id, planId))
      .for("update");
    if (!plan) throw new Error("turnOffAutoRenew: the plan is gone");
    if (!plan.autoRenew) return { emailLogId: null, raced: false };
    const { consentId } = await recordRenewalConsent(tx, {
      kind: "auto_renew_off",
      textVersion: AUTO_RENEW_OFF_WARNING_VERSION,
      renewalPlanId: plan.id,
      licenseRequestId: null,
      renewalPriceProposalId: null,
      currency: plan.currency,
      shownLicensePriceCents: null,
      shownPlatformFeeCents: null,
      shownAmountTotalCents: null,
      shownRenewalDate: null,
      userId: a.userId,
      ip: ctx.ip,
      userAgent: ctx.userAgent,
      stripeCheckoutSessionId: null,
      cardLast4: plan.cardLast4,
    });
    await turnAutoRenewOff(tx, plan.id, "buyer_turned_off", a);
    // A claim taken before the plan lock holds its row: its charge may still land.
    const { held } = await closeOpenRows(tx, plan.id, "auto_renew_off", a);
    await applyOpenProposals(tx, plan.id, a);
    const emailLogId = await queueAutoRenewChanged(tx, plan, "off", consentId);
    return { emailLogId, raced: held };
  });
  if (done.raced && (await settleOpenRow(planId, a, deadline))) {
    await db.transaction((tx) =>
      closeOpenRows(tx, planId, "auto_renew_off", a),
    );
  }
  if (done.emailLogId)
    runEffects([{ kind: "email", emailLogId: done.emailLogId }]);
  afterResponse(() => detachSavedCard({ planId }));
  const [after] = await db
    .select({
      endsAt: license.endsAt,
      renewed: license.id,
    })
    .from(renewalPlan)
    .innerJoin(license, eq(license.id, renewalPlan.currentLicenseId))
    .where(eq(renewalPlan.id, planId));
  if (!after?.endsAt) throw new Error("turnOffAutoRenew: a chain's term ends");
  return {
    ok: true,
    renewalAlreadyPaid: after.renewed !== i.licenseId,
    endsAt: after.endsAt,
  };
}
