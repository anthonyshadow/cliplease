import "server-only";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import { db, type Tx } from "@/db/client";
import { licenseRequest, renewalPlan } from "@/db/schema";
import type { PaymentAction } from "@/lib/domain/values";
import {
  RENEWAL_CHARGE_CUTOFF_MINUTES,
  RENEWAL_CHECKOUT_MIN_MINUTES,
} from "@/lib/renewals/constants";
import { STUCK_CLAIM_MINUTES } from "../licensing/state-machine";

// A renewal row's payment claim (07 D120): taken in a short transaction, committed before any payments call, and held
// by the call's fenced finish. The charge, the recovery Checkout and markRenewalPaid share it.

/** The claim a fenced finish holds (07 D120): the charge's or the Checkout's, and when it was taken. */
export type RenewalFence = { action: PaymentAction; at: Date };

/** No claim, or one taken over as stuck (a sender that died; 07 D26), on the database's clock. */
export const CLAIM_FREE = or(
  isNull(licenseRequest.paymentAction),
  sql`${licenseRequest.paymentActionAt} < now() - make_interval(mins => ${STUCK_CLAIM_MINUTES}::int)`,
);

/** CLAIM_FREE as a selectable boolean (a claim with no time counts as live). */
export const CLAIM_IS_FREE = sql<boolean>`coalesce(${CLAIM_FREE}, false)`;

/**
 * A payment in flight on the row: a live claim (not CLAIM_FREE) or a stored Checkout session. A renewal price can't be
 * declined (07 D137) or extended for (owner answer Q-236) while it is.
 */
export const RENEWAL_ROW_BUSY = sql<boolean>`coalesce(not (${CLAIM_FREE}), false) or ${licenseRequest.stripeCheckoutSessionId} is not null`;

/** The off-session cutoff (07 D134): no attempt at or after ends_at − 30 min. */
export const BEFORE_CUTOFF = sql`now() < ${licenseRequest.expiresAt} - make_interval(mins => ${RENEWAL_CHARGE_CUTOFF_MINUTES}::int)`;

/** The row waits and `fence`'s claim still holds it. */
export const renewalHeldBy = (fence: RenewalFence) =>
  and(
    eq(licenseRequest.status, "renewal_pending"),
    eq(licenseRequest.paymentAction, fence.action),
    eq(licenseRequest.paymentActionAt, fence.at),
  );

/**
 * A claim as taken: the row's new attempt number, its stored session and code at that moment, and the fence its finish
 * holds.
 */
export type ClaimedRenewal = {
  stripeAttempt: number;
  sessionId: string | null;
  lastDeclineCode: string | null;
  fence: RenewalFence;
};

/**
 * Claims renewal row `row` for `action` (07 D120) under its plan's lock: a waiting row with no live claim (a stuck one is
 * taken over). A charge needs an automatic row before the cutoff, not waiting on the buyer, with no Checkout session
 * stored, and auto-renewal on; a Checkout, at least 30 minutes before the deadline. Bumps stripe_attempt (every key of
 * this claim names it). Null when not claimable.
 */
export async function claimRenewalAction(
  row: { id: string; planId: string },
  action: "renewal_charge" | "renewal_checkout",
): Promise<ClaimedRenewal | null> {
  return db.transaction(async (tx) => {
    const [plan] = await tx
      .select({ autoRenew: renewalPlan.autoRenew })
      .from(renewalPlan)
      .where(eq(renewalPlan.id, row.planId))
      .for("update");
    if (!plan || (action === "renewal_charge" && !plan.autoRenew)) return null;
    const at = new Date();
    const [claimed] = await tx
      .update(licenseRequest)
      .set({
        paymentAction: action,
        paymentActionAt: at,
        stripeAttempt: sql`${licenseRequest.stripeAttempt} + 1`,
      })
      .where(
        and(
          eq(licenseRequest.id, row.id),
          eq(licenseRequest.status, "renewal_pending"),
          CLAIM_FREE,
          action === "renewal_charge"
            ? and(
                eq(licenseRequest.origin, "auto_renewal"),
                BEFORE_CUTOFF,
                isNull(licenseRequest.renewalBuyerActionAt),
                isNull(licenseRequest.stripeCheckoutSessionId),
              )
            : sql`now() < ${licenseRequest.expiresAt} - make_interval(mins => ${RENEWAL_CHECKOUT_MIN_MINUTES}::int)`,
        ),
      )
      .returning({
        stripeAttempt: licenseRequest.stripeAttempt,
        sessionId: licenseRequest.stripeCheckoutSessionId,
        lastDeclineCode: licenseRequest.renewalLastDeclineCode,
      });
    return claimed ? { ...claimed, fence: { action, at } } : null;
  });
}

/** What a fenced finish may record with the release (a field left out stays as it is). */
type RenewalClaimPatch = Partial<
  Pick<
    typeof licenseRequest.$inferInsert,
    | "renewalLastDeclineCode"
    | "renewalNextAttemptAt"
    | "renewalBuyerActionAt"
    | "stripeCheckoutSessionId"
  >
>;

/** The fenced finish's write (07 D120): the claim released with `patch`, only while this claim holds the waiting row. */
export async function releaseRenewalClaim(
  q: Pick<Tx, "update">,
  requestId: string,
  fence: RenewalFence,
  patch: RenewalClaimPatch = {},
): Promise<boolean> {
  const [row] = await q
    .update(licenseRequest)
    .set({
      renewalLastDeclineCode: patch.renewalLastDeclineCode,
      renewalNextAttemptAt: patch.renewalNextAttemptAt,
      renewalBuyerActionAt: patch.renewalBuyerActionAt,
      stripeCheckoutSessionId: patch.stripeCheckoutSessionId,
      paymentAction: null,
      paymentActionAt: null,
    })
    .where(and(eq(licenseRequest.id, requestId), renewalHeldBy(fence)))
    .returning({ id: licenseRequest.id });
  return row !== undefined;
}

/** Clears renewal row `requestId`'s stored Checkout, only while it is still `sessionId` and the row waits. */
export async function clearStoredSession(
  requestId: string,
  sessionId: string,
): Promise<void> {
  await db
    .update(licenseRequest)
    .set({ stripeCheckoutSessionId: null })
    .where(
      and(
        eq(licenseRequest.id, requestId),
        eq(licenseRequest.status, "renewal_pending"),
        eq(licenseRequest.stripeCheckoutSessionId, sessionId),
      ),
    );
}
