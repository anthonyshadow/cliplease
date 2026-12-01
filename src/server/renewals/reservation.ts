import "server-only";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { db, type Tx } from "@/db/client";
import {
  license,
  licenseRequest,
  renewalPlan,
  renewalPriceProposal,
} from "@/db/schema";
import type { AutoRenewOffReason } from "@/lib/domain/values";
import { OPEN_PROPOSAL_STATUSES } from "@/lib/renewals/price";
import { RENEWALS } from "../auth/actor";
import { errorName, logEvent } from "../log";
import { detachSavedCard } from "./auto-renew";
import { applyPlanTransition } from "./plan";

// A chain whose term ran out without a renewal (07 D122; 03 §5.6; OQ-46, OQ-47). This prompt builds the path with no
// reservation: auto-renewal never on (or a manual renewal without the opt-in), turned off by the buyer, or turned off
// because the video became unavailable → the plan ends and its saved card is detached. Every other ended plan is left
// alone: auto-renewal on, an open renewal row, or turned off over a price increase, a failed payment or a creator who
// couldn't be paid (P22e fails the row; P22g starts the reservation for those).

/** The off reasons that end a chain without a reservation (OQ-47). */
const ENDS_WITHOUT_RESERVATION: readonly AutoRenewOffReason[] = [
  "buyer_turned_off",
  "video_unavailable",
];

/** An active plan, auto-renewal off for a no-reservation reason, its current term over, and no open renewal row. */
const ENDS_NOW = and(
  eq(renewalPlan.status, "active"),
  eq(renewalPlan.autoRenew, false),
  or(
    isNull(renewalPlan.autoRenewOffReason),
    inArray(renewalPlan.autoRenewOffReason, [...ENDS_WITHOUT_RESERVATION]),
  ),
  sql`${license.endsAt} <= now()`,
  sql`not exists (select 1 from ${licenseRequest} r where r.renewal_plan_id = ${renewalPlan.id} and r.status = 'renewal_pending')`,
);

/**
 * Ends every chain due to end without a reservation, at most `limit` (one plan with `planId`), each in its own
 * transaction (none started at or after `stopAt`, epoch ms): the plan locked and checked again, `ended_without_renewal` (ended_at, audit renewal_plan.ended), its open
 * proposals superseded; after the commit its saved card detached. One plan's failure is logged by its id and the rest
 * go on. No email (07 D123 has none for an ending), so no run context until P22g's reservation emails;
 * `reservationsStarted` stays 0 until then.
 */
export async function closeEndedTerms(opts: {
  limit: number;
  planId?: string;
  stopAt?: number;
}): Promise<{ reservationsStarted: number; plansEnded: number }> {
  const candidates = await db
    .select({ planId: renewalPlan.id })
    .from(renewalPlan)
    .innerJoin(license, eq(license.id, renewalPlan.currentLicenseId))
    .where(
      and(ENDS_NOW, opts.planId ? eq(renewalPlan.id, opts.planId) : undefined),
    )
    .orderBy(asc(license.endsAt))
    .limit(opts.limit);
  let plansEnded = 0;
  for (const { planId } of candidates) {
    if (opts.stopAt !== undefined && Date.now() >= opts.stopAt) break;
    try {
      const ended = await db.transaction((tx) => endPlan(tx, planId));
      if (!ended) continue;
      plansEnded += 1;
      if (ended.holdsCard) await detachSavedCard({ planId });
    } catch (error) {
      logEvent("error", "renewals.close_failed", {
        planId,
        error: errorName(error),
      });
    }
  }
  return { reservationsStarted: 0, plansEnded };
}

/** Plan `planId` ended under its lock, or null when it no longer qualifies. */
async function endPlan(
  tx: Tx,
  planId: string,
): Promise<{ holdsCard: boolean } | null> {
  const [plan] = await tx
    .select({
      id: renewalPlan.id,
      paymentMethodId: renewalPlan.stripePaymentMethodId,
    })
    .from(renewalPlan)
    .innerJoin(license, eq(license.id, renewalPlan.currentLicenseId))
    .where(and(eq(renewalPlan.id, planId), ENDS_NOW))
    .for("update", { of: renewalPlan });
  if (!plan) return null;
  const moved = await applyPlanTransition(
    tx,
    planId,
    "ended_without_renewal",
    {},
    RENEWALS,
  );
  if (!moved.changed) return null;
  await tx
    .update(renewalPriceProposal)
    .set({ status: "superseded" })
    .where(
      and(
        eq(renewalPriceProposal.renewalPlanId, planId),
        inArray(renewalPriceProposal.status, [...OPEN_PROPOSAL_STATUSES]),
      ),
    );
  return { holdsCard: plan.paymentMethodId !== null };
}
