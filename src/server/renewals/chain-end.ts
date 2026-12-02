import "server-only";
import { setTimeout as sleep } from "node:timers/promises";
import { and, eq, inArray } from "drizzle-orm";
import { db, type Tx } from "@/db/client";
import {
  license,
  licenseRequest,
  renewalPlan,
  renewalReservation,
} from "@/db/schema";
import type { Currency } from "@/lib/domain/values";
import type { RenewalCanceledReason } from "@/lib/licensing/transitions";
import type { Actor } from "../auth/actor";
import { afterResponse, runEffects } from "../licensing/effects";
import { applyTransition } from "../licensing/state-machine";
import { detachSavedCard, queueAutoRenewChanged } from "./auto-renew";
import { CLAIM_IS_FREE } from "./claim";
import { retireStoredSession } from "./paid";
import { applyPlanTransition, turnAutoRenewOff } from "./plan";
import { supersedeOpenProposals } from "./proposals";
import { closeReservations } from "./reservation";

// Admin Revoke and Disable end or neuter a renewal chain (07 D127; 03 §5.6, §5.8; P22g Task 7), in their own
// transaction after the video lock: no reservation ever follows, and auto-renew-changed tells the buyer only when
// auto-renewal was on. A row a live charge claim holds is left alone: its attempt is guarded (a revoked term, a disabled
// video, auto-renewal off) and a payment that still lands is flagged late. After the commit: the emails, the stored
// Checkout sessions expired (a complete one recorded late), the saved card detached.

/** What a chain's end leaves for after the commit. */
export type ChainEnd = {
  planId: string;
  currency: Currency;
  sessions: { id: string; sessionId: string }[];
  emailLogId: string | null;
};

/** How often settleOpenRow looks at a live claim again. */
const POLL_MS = 1_000;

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
 * Lets plan `planId`'s open row settle before closeOpenRows, outside any transaction: a stored Checkout is retired (a
 * complete one's payment recorded), a live claim is waited for until `deadline` (epoch ms; now: no wait). False when it
 * didn't settle in time or Stripe didn't answer.
 */
export async function settleOpenRow(
  planId: string,
  a: Actor,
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
 * Plan `planId`'s open renewal row (license_request_open_renewal_uidx: one per term, and only the current term's can
 * be open), locked: canceled as `reason` (T19) when free of a live claim. Its stored session, for the caller to retire
 * (retireSessionsAfterResponse), and whether a live claim still holds it (`held`).
 */
export async function closeOpenRows(
  tx: Tx,
  planId: string,
  reason: Extract<
    RenewalCanceledReason,
    "auto_renew_off" | "license_revoked" | "video_unavailable" | "price_changed"
  >,
  actor: Actor,
): Promise<{ sessions: ChainEnd["sessions"]; held: boolean }> {
  const rows = await tx
    .select({
      id: licenseRequest.id,
      sessionId: licenseRequest.stripeCheckoutSessionId,
      claimFree: CLAIM_IS_FREE,
    })
    .from(licenseRequest)
    .where(
      and(
        eq(licenseRequest.renewalPlanId, planId),
        eq(licenseRequest.status, "renewal_pending"),
      ),
    )
    .for("update");
  for (const row of rows) {
    if (!row.claimFree) continue;
    await applyTransition(
      tx,
      row.id,
      "renewal_canceled",
      { renewalClosedAt: new Date(), statusReason: reason },
      actor,
    );
  }
  return {
    sessions: rows.flatMap((r) =>
      r.sessionId ? [{ id: r.id, sessionId: r.sessionId }] : [],
    ),
    held: rows.some((r) => !r.claimFree),
  };
}

/** The plan's active reservation canceled (07 D127), audited. */
const cancelReservation = (tx: Tx, planId: string, actor: Actor) =>
  closeReservations(
    tx,
    and(
      eq(renewalReservation.renewalPlanId, planId),
      eq(renewalReservation.status, "active"),
    ),
    { status: "canceled" },
    actor,
    { renewalPlanId: planId },
  );

/**
 * A revoke of license `licenseId` (07 D127): when it is a chain's current term and the chain hasn't ended, the plan
 * `revoked` → `ended` with auto-renewal off (`license_revoked`), its open rows canceled, its proposals superseded (the
 * transition), its reservation canceled; auto-renew-changed when it was on. Revoking an older term leaves the plan
 * alone (none). In the revoke's transaction, after the video lock.
 */
export async function endChainOnRevoke(
  tx: Tx,
  licenseId: string,
  termRequestId: string,
  actor: Actor,
): Promise<ChainEnd[]> {
  const [plan] = await tx
    .select()
    .from(renewalPlan)
    .where(
      and(
        eq(renewalPlan.currentLicenseId, licenseId),
        inArray(renewalPlan.status, ["active", "reserved"]),
      ),
    )
    .for("update");
  if (!plan) return [];
  await applyPlanTransition(
    tx,
    plan.id,
    "revoked",
    {
      autoRenew: false,
      autoRenewOffReason: "license_revoked",
      autoRenewChangedAt: new Date(),
    },
    actor,
  );
  await cancelReservation(tx, plan.id, actor);
  const { sessions } = await closeOpenRows(
    tx,
    plan.id,
    "license_revoked",
    actor,
  );
  const emailLogId = plan.autoRenew
    ? await queueAutoRenewChanged(tx, plan, "system", termRequestId)
    : null;
  return [{ planId: plan.id, currency: plan.currency, sessions, emailLogId }];
}

/**
 * A Disable of video `videoId` (07 D127): every chain of the video that hasn't ended loses auto-renewal
 * (`video_unavailable`, also when it was already off, so no reservation can follow), its open rows canceled and its
 * proposals superseded; a reserved chain's reservation canceled and the plan ended. auto-renew-changed only where it
 * was on. Running licenses don't change. In the disable's transaction, under the video lock.
 */
export async function neuterChainsOnDisable(
  tx: Tx,
  videoId: string,
  actor: Actor,
): Promise<ChainEnd[]> {
  const plans = await tx
    .select()
    .from(renewalPlan)
    .where(
      and(
        eq(renewalPlan.videoId, videoId),
        inArray(renewalPlan.status, ["active", "reserved"]),
      ),
    )
    .for("update");
  const ends: ChainEnd[] = [];
  const off = {
    autoRenew: false,
    autoRenewOffReason: "video_unavailable",
    autoRenewChangedAt: new Date(),
  } as const;
  for (const plan of plans) {
    if (plan.status === "reserved") {
      await cancelReservation(tx, plan.id, actor);
      await applyPlanTransition(tx, plan.id, "revoked", off, actor);
    } else {
      // Already off: the reason still becomes the video's, so no reservation can follow.
      if (!(await turnAutoRenewOff(tx, plan.id, "video_unavailable", actor))) {
        await tx
          .update(renewalPlan)
          .set(off)
          .where(eq(renewalPlan.id, plan.id));
      }
      await supersedeOpenProposals(tx, plan.id);
    }
    const { sessions } = await closeOpenRows(
      tx,
      plan.id,
      "video_unavailable",
      actor,
    );
    const [term] = await tx
      .select({ requestId: license.licenseRequestId })
      .from(license)
      .where(eq(license.id, plan.currentLicenseId));
    const emailLogId =
      plan.autoRenew && term
        ? await queueAutoRenewChanged(tx, plan, "system", term.requestId)
        : null;
    ends.push({
      planId: plan.id,
      currency: plan.currency,
      sessions,
      emailLogId,
    });
  }
  return ends;
}

/** After the response: each session closeOpenRows returned expired (a complete one's payment recorded, late). */
export function retireSessionsAfterResponse(
  sessions: ChainEnd["sessions"],
  currency: Currency,
  actor: Actor,
): void {
  if (sessions.length === 0) return;
  afterResponse(async () => {
    for (const s of sessions) {
      await retireStoredSession({ id: s.id, currency }, s.sessionId, actor);
    }
  });
}

/** After the commit: the emails, each stored session expired (a complete one recorded, late), each card detached. */
export function afterChainEnds(ends: readonly ChainEnd[], actor: Actor): void {
  const emails = ends.flatMap((e) =>
    e.emailLogId ? [{ kind: "email" as const, emailLogId: e.emailLogId }] : [],
  );
  runEffects(emails);
  for (const end of ends) {
    afterResponse(async () => {
      for (const s of end.sessions) {
        await retireStoredSession(
          { id: s.id, currency: end.currency },
          s.sessionId,
          actor,
        );
      }
      await detachSavedCard({ planId: end.planId });
    });
  }
}
