import "server-only";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { license, licenseRequest, video } from "@/db/schema";
import type { PayoutsStatus } from "@/lib/domain/values";
import type { ApproveResult } from "@/lib/licensing/request-dto";
import { isAutoApproving } from "@/lib/licensing/transitions";
import { type Actor, AUTO_APPROVE, LAZY } from "../auth/actor";
import { type PayoutsRow, refreshPayoutsStatus } from "../creators/profile";
import { errorName, logEvent } from "../log";
import { capture, getAuthorization } from "../payments";
import type { SavedCardForPlan } from "../renewals/plan";
import { overdueColumn } from "./deadline";
import { afterResponse } from "./effects";
import { declineLicenseRequest, expireLicenseRequest } from "./requests";
import {
  autoApproveOpen,
  type ClaimConflict,
  type ClaimedRequest,
  claimPaymentAction,
  finishCapture,
  reconcileFromStripe,
  reconcileIfStuck,
} from "./state-machine";

// Approve (02 §8.2; 03 T4–T6; 07 D24–D26, D29, D33, D74, D77): one tap claims the request, captures the hold outside any
// transaction under the claim's key, and the fenced T5 finish issues the license. Never "not charged" while money may
// have moved: a request whose capture outcome is unknown reads as claimed ("Processing…") until it is reconciled.
// Auto-approve (P19c; 07 D81) approves as the system actor through the same path. The capture claim takes the video's
// lock and re-checks the video's status and availability (07 D110, D111; owner answer Q-197 a): a disabled video or a
// conflict declines the request, never charges it.

/**
 * Whose requests `actor` may approve (02 §8.2; 03 T4): a creator their own; the auto-approve system actor only an
 * auto_approve request that hasn't fallen back (07 D81), which its claim checks again. Null for anyone else: nothing
 * about the request is told.
 */
type ApproveScope = { creatorId: string } | { autoApproveOpen: true };

function approveScope(actor: Actor): ApproveScope | null {
  if (actor.kind === "creator") return { creatorId: actor.creatorId };
  return actor.kind === "system" && actor.source === "auto_approve"
    ? { autoApproveOpen: true }
    : null;
}

/** Approve's view of a request in `scope`: null when it is out of it. */
async function approveState(requestId: string, scope: ApproveScope) {
  const [row] = await db
    .select({
      creatorId: licenseRequest.creatorId,
      status: licenseRequest.status,
      statusReason: licenseRequest.statusReason,
      paymentAction: licenseRequest.paymentAction,
      paymentActionAt: licenseRequest.paymentActionAt,
      overdue: overdueColumn,
      autoApprove: licenseRequest.autoApprove,
      autoApproveFallbackAt: licenseRequest.autoApproveFallbackAt,
      originalStatus: video.originalStatus,
      licenseCode: license.code,
    })
    .from(licenseRequest)
    .innerJoin(video, eq(video.id, licenseRequest.videoId))
    .leftJoin(license, eq(license.licenseRequestId, licenseRequest.id))
    .where(
      and(
        eq(licenseRequest.id, requestId),
        "creatorId" in scope
          ? eq(licenseRequest.creatorId, scope.creatorId)
          : autoApproveOpen,
      ),
    );
  return row ?? null;
}

type ApproveState = NonNullable<Awaited<ReturnType<typeof approveState>>>;

/**
 * A request this tap can't act on: decided or claimed by another tab or actor (not_actionable with its status, J8.8;
 * Processing… while claimed), or past its deadline. Only the tap whose claim captured reports ok.
 */
function refusedResult(s: ApproveState): ApproveResult | null {
  if (s.status !== "awaiting_approval" || s.paymentAction) {
    return { ok: false, reason: "not_actionable", status: s.status };
  }
  if (s.overdue) return { ok: false, reason: "expired", status: s.status };
  return null;
}

/**
 * A creator's tap on a request whose automatic approval may still run (07 D81): refused as not_actionable, as the pages
 * show it (Processing…, no buttons), so only auto-approve approves it until it falls back. Fallback is one-way, so a
 * read that finds it open is never wrong for long: the next tap after it falls back goes through.
 */
const creatorWaitsForAuto = (scope: ApproveScope, s: ApproveState) =>
  "creatorId" in scope && isAutoApproving(s);

/**
 * Approves waiting request `requestId` for its creator (02 §8.2): a stuck claim reconciled first; then the request must
 * be unclaimed and before its deadline, the video's original ready (07 D33) and payouts active (07 D29, D74, D77; the
 * reading at most 10 minutes old), else nothing is claimed. A refused claim reports the request as it is. A capture
 * that isn't ok goes to reconcileFromStripe, and the result follows Stripe: approved, a released claim (retry), or
 * capture_failed (T7 cancels the hold first). A tap past the deadline schedules the expiry it found due (02 §8.4), as
 * the system's work after the response. `actor`: the request's creator, or the auto-approve system actor on an
 * auto_approve request that hasn't fallen back (approveScope); a creator waits while that approval may still run.
 * `payoutsRow`: the caller's creator context, read with the session. `payouts`: a reading the caller has just made
 * (auto-approve's own guard), so it isn't read again.
 */
export async function approveLicenseRequest(
  requestId: string,
  actor: Actor,
  options: ApproveOptions = {},
): Promise<ApproveResult> {
  const result = await approve(requestId, actor, options);
  if (!result.ok && result.reason === "expired") {
    afterResponse(() => expireLicenseRequest(requestId, LAZY));
  }
  return result;
}

type ApproveOptions = { payoutsRow?: PayoutsRow; payouts?: PayoutsStatus };

async function approve(
  requestId: string,
  actor: Actor,
  { payoutsRow, payouts: read }: ApproveOptions,
): Promise<ApproveResult> {
  const scope = approveScope(actor);
  let before = scope && (await approveState(requestId, scope));
  if (!scope || !before) {
    return { ok: false, reason: "not_actionable", status: null };
  }
  // Later reads follow the request's creator: a fallback committed meanwhile still reports the request as it is.
  const { creatorId } = before;
  if (await reconcileIfStuck(requestId, before, actor)) {
    before = await stateOf(requestId, creatorId);
  }
  const refused = refusedResult(before);
  if (refused) return refused;
  if (creatorWaitsForAuto(scope, before)) {
    return { ok: false, reason: "not_actionable", status: before.status };
  }
  if (before.originalStatus !== "ready") {
    return {
      ok: false,
      reason: "original_missing",
      status: "awaiting_approval",
    };
  }
  let payouts: PayoutsStatus;
  try {
    payouts =
      read ?? (await refreshPayoutsStatus(creatorId, { row: payoutsRow }));
  } catch (error) {
    // Nothing is claimed: the creator can tap again.
    logEvent("warn", "license_request.payouts_read_failed", {
      requestId,
      error: errorName(error),
    });
    return { ok: false, reason: "retry", status: "awaiting_approval" };
  }
  if (payouts !== "active") {
    return {
      ok: false,
      reason: "payouts_not_active",
      status: "awaiting_approval",
    };
  }
  const auto = "autoApproveOpen" in scope;
  const claimed = await claimPaymentAction(requestId, "capture", {
    autoApproveOnly: auto,
  });
  if (claimed && "conflict" in claimed) {
    return declineConflict(
      requestId,
      creatorId,
      auto ? AUTO_APPROVE : LAZY,
      claimed.conflict,
    );
  }
  if (!claimed) {
    const now = await stateOf(requestId, creatorId);
    return (
      refusedResult(now) ?? {
        ok: false,
        reason: "not_actionable",
        status: now.status,
      }
    );
  }
  return captureClaimed(claimed, actor);
}

/**
 * 02 §8.2 step 1c (07 D111; 03 T8; owner answer Q-197 a): the claim found the video disabled, or its re-check found the
 * video taken, so nothing was claimed or captured. The request is declined with the conflict as its reason through the
 * ordinary decline claim as `system`, which the caller passes: auto_approve for auto-approve's own attempt, else lazy
 * (work a creator's tap set off). The result carries the status as it then is: declined only once Stripe confirmed the
 * cancel. A disabled video answers not_actionable (the Inbox's stored-reason line says why). An exclusive conflict
 * answers exclusive_conflict, unless another ending got there first (the creator's own decline in another tab, a video
 * disabled meanwhile): that race lost is not_actionable with its status.
 */
async function declineConflict(
  requestId: string,
  creatorId: string,
  system: Actor,
  conflict: ClaimConflict["conflict"],
): Promise<ApproveResult> {
  await declineLicenseRequest(requestId, system, conflict);
  const now = await stateOf(requestId, creatorId);
  const theirs =
    now.status === "declined" && now.statusReason !== "exclusive_conflict";
  return {
    ok: false,
    reason:
      conflict === "exclusive_conflict" && !theirs
        ? "exclusive_conflict"
        : "not_actionable",
    status: now.status,
  };
}

/** Approve's state after a step that may have changed it; the request was the creator's a moment ago. */
async function stateOf(
  requestId: string,
  creatorId: string,
): Promise<ApproveState> {
  const state = await approveState(requestId, { creatorId });
  if (!state) throw new Error("approveLicenseRequest: the request is gone");
  return state;
}

/** The claimed capture and its finish, or Stripe's word when the capture isn't ok (07 D25). */
async function captureClaimed(
  claimed: ClaimedRequest,
  actor: Actor,
): Promise<ApproveResult> {
  const { id, creatorId, stripePaymentIntentId } = claimed;
  if (!stripePaymentIntentId) {
    throw new Error("approveLicenseRequest: a waiting request without a hold");
  }
  const claim = {
    action: claimed.paymentAction,
    claimedAt: claimed.paymentActionAt,
  };
  // An opt-in's saved card, read beside the capture and outside any transaction: the authorization fixed it (07 D114,
  // D115). A read that fails leaves the finish to reconcile.
  const [outcome, saved] = await Promise.all([
    capture(claimed.currency, id, stripePaymentIntentId, claimed.stripeAttempt),
    claimed.autoRenewOptIn
      ? readSavedCard(claimed, stripePaymentIntentId)
      : null,
  ]);
  if (outcome.ok && saved !== undefined) {
    try {
      const done = await finishCapture(id, { claim, actor, saved });
      if (done) return { ok: true, licenseCode: done.licenseCode };
    } catch (error) {
      // Captured, but the license wasn't written: the claim stays, and the stuck-claim reconcile issues it.
      logEvent("error", "license_request.finish_failed", {
        requestId: id,
        error: errorName(error),
      });
      return {
        ok: false,
        reason: "not_actionable",
        status: "awaiting_approval",
      };
    }
  }
  try {
    await reconcileFromStripe(
      id,
      outcome.ok
        ? { actor, claim: null }
        : { actor, claim, captureOutcome: outcome },
    );
  } catch (error) {
    // Stripe can't be asked now: the claim stays for the next reconcile.
    logEvent("warn", "license_request.reconcile_failed", {
      requestId: id,
      error: errorName(error),
    });
  }
  const after = await stateOf(id, creatorId);
  if (after.status === "approved" && after.licenseCode) {
    return { ok: true, licenseCode: after.licenseCode };
  }
  if (after.status === "capture_failed") {
    return { ok: false, reason: "capture_failed", status: after.status };
  }
  // A released claim after a failed capture: nothing moved, try again. After an ok capture, never: it reads as claimed.
  const unclaimed =
    after.status === "awaiting_approval" && !after.paymentAction;
  return unclaimed && !outcome.ok
    ? { ok: false, reason: "retry", status: after.status }
    : { ok: false, reason: "not_actionable", status: after.status };
}

/**
 * The card an auto-renewal opt-in saved, for T5 (07 D114, D115), or undefined when the read failed: the capture's finish
 * then goes to reconcileFromStripe, which reads it again.
 */
async function readSavedCard(
  claimed: ClaimedRequest,
  paymentIntentId: string,
): Promise<SavedCardForPlan | undefined> {
  try {
    return await getAuthorization(claimed.currency, paymentIntentId);
  } catch (error) {
    logEvent("warn", "license_request.saved_card_read_failed", {
      requestId: claimed.id,
      error: errorName(error),
    });
    return undefined;
  }
}
