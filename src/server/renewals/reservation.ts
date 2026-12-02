import "server-only";
import {
  and,
  asc,
  desc,
  eq,
  isNotNull,
  isNull,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { db, type Tx } from "@/db/client";
import {
  license,
  licenseRequest,
  renewalPlan,
  renewalReservation,
  video,
} from "@/db/schema";
import { formatPostDate } from "@/lib/format";
import { RENEWAL_RESERVATION_DAYS } from "@/lib/renewals/constants";
import {
  RESERVATION_ELIGIBLE_OFF_REASONS,
  reservationReasonFor,
} from "@/lib/renewals/reservation";
import { DAY_MS } from "@/lib/time";
import { writeAudit } from "../audit";
import { type Actor, RENEWALS } from "../auth/actor";
import { queueEmail } from "../email/send";
import { reservationStartedSubject } from "../email/subjects";
import { lockVideoForLicensing } from "../licensing/availability";
import { afterResponse, runEffects } from "../licensing/effects";
import { errorName, logEvent } from "../log";
import { detachSavedCard } from "./auto-renew";
import { applyPlanTransition, turnAutoRenewOff } from "./plan";
import { planAmounts, type RenewalAmounts } from "./rows";
import { collectEmail, type RenewalRunContext } from "./run-context";

// A chain whose term ran out without a renewal (07 D122, D133; 03 §5.6, §5.8, §7.10; docs/08 §5; OQ-46, OQ-47, Q-242).
// When auto-renewal was on and the renewal didn't happen for a reason the buyer didn't choose (the payment failed, the
// creator couldn't be paid), the video is held for the buyer for 30 days from the term's end: a renewal_reservation at
// the locked price, the plan `reserved`; nobody else can license the video, nothing is charged, the license isn't
// extended. Every other ending (turned off, declined, never on, a video no longer available) ends the plan. The
// reservation expires at its end, unless the buyer bought a new term; the sweep detaches cards no chain needs.

/** An active plan whose current term is over with no open renewal row (a row past its end closes first: T18, T19). */
const TERM_OVER = and(
  eq(renewalPlan.status, "active"),
  sql`${license.endsAt} <= now()`,
  sql`not exists (select 1 from ${licenseRequest} r where r.renewal_plan_id = ${renewalPlan.id} and r.status = 'renewal_pending')`,
);

/**
 * A sweep's bounds: at most `limit` (one plan with `planId`), none started at or after `stopAt` (epoch ms); a page's
 * settle detaches cards after the response (`detachAfterResponse`) so no Stripe call holds up its render.
 */
type SweepOpts = {
  limit: number;
  planId?: string;
  stopAt?: number;
  detachAfterResponse?: boolean;
};

const detachCard = async (planId: string, opts: SweepOpts) => {
  if (opts.detachAfterResponse)
    afterResponse(() => detachSavedCard({ planId }));
  else await detachSavedCard({ planId });
};

/**
 * Reserves or ends every chain whose term is over, at most `limit` (one plan with `planId`), each in its own transaction
 * (none started at or after `stopAt`, epoch ms): the video locked, then the plan, its state checked again. A reservation
 * (reservationReasonFor) at the locked price, `reservation_started`, renewal-reservation-started (into `ctx`, else sent
 * after the response); else `ended_without_renewal` and the saved card detached after the commit. Open proposals are
 * superseded either way (applyPlanTransition). One plan's failure is logged by its id and the rest go on.
 */
export async function closeEndedTerms(
  opts: SweepOpts,
  ctx?: RenewalRunContext,
): Promise<{ reservationsStarted: number; plansEnded: number }> {
  const candidates = await db
    .select({ planId: renewalPlan.id, videoId: renewalPlan.videoId })
    .from(renewalPlan)
    .innerJoin(license, eq(license.id, renewalPlan.currentLicenseId))
    .where(
      and(TERM_OVER, opts.planId ? eq(renewalPlan.id, opts.planId) : undefined),
    )
    .orderBy(asc(license.endsAt))
    .limit(opts.limit);
  let reservationsStarted = 0;
  let plansEnded = 0;
  for (const { planId, videoId } of candidates) {
    if (opts.stopAt !== undefined && Date.now() >= opts.stopAt) break;
    try {
      const closed = await db.transaction((tx) =>
        closeTerm(tx, planId, videoId),
      );
      if (closed?.kind === "reserved") {
        reservationsStarted += 1;
        if (ctx) collectEmail(ctx, closed.emailLogId);
        else if (closed.emailLogId)
          runEffects([{ kind: "email", emailLogId: closed.emailLogId }]);
      } else if (closed?.kind === "ended") {
        plansEnded += 1;
        if (closed.holdsCard) await detachCard(planId, opts);
      }
    } catch (error) {
      logEvent("error", "renewals.close_failed", {
        planId,
        error: errorName(error),
      });
    }
  }
  return { reservationsStarted, plansEnded };
}

type Closed =
  | { kind: "reserved"; emailLogId: string | null }
  | { kind: "ended"; holdsCard: boolean };

/** Plan `planId`'s ended term reserved or ended under the video and plan locks; null when it no longer qualifies. */
async function closeTerm(
  tx: Tx,
  planId: string,
  videoId: string,
): Promise<Closed | null> {
  await lockVideoForLicensing(tx, videoId);
  const [plan] = await tx
    .select({
      plan: renewalPlan,
      termId: license.id,
      endsAt: license.endsAt,
      title: video.title,
    })
    .from(renewalPlan)
    .innerJoin(license, eq(license.id, renewalPlan.currentLicenseId))
    .innerJoin(video, eq(video.id, renewalPlan.videoId))
    .where(and(eq(renewalPlan.id, planId), TERM_OVER))
    .for("update", { of: renewalPlan });
  if (!plan?.endsAt) return null;
  const reason = reservationReasonFor({
    autoRenew: plan.plan.autoRenew,
    offReason: plan.plan.autoRenewOffReason,
  });
  if (!reason) {
    const moved = await applyPlanTransition(
      tx,
      planId,
      "ended_without_renewal",
      {},
      RENEWALS,
    );
    if (!moved.changed) return null;
    return {
      kind: "ended",
      holdsCard: plan.plan.stripePaymentMethodId !== null,
    };
  }
  const price = await lockedPrice(tx, plan.plan, plan.termId);
  const startsAt = plan.endsAt;
  const endsAt = new Date(
    startsAt.getTime() + RENEWAL_RESERVATION_DAYS * DAY_MS,
  );
  const [reservation] = await tx
    .insert(renewalReservation)
    .values({
      renewalPlanId: planId,
      videoId,
      creatorId: plan.plan.creatorId,
      endedLicenseId: plan.termId,
      currency: plan.plan.currency,
      reason,
      status: "active",
      startsAt,
      endsAt,
      ...price,
    })
    .onConflictDoNothing()
    .returning({ id: renewalReservation.id });
  if (!reservation) return null;
  // Nothing is charged during a reservation (07 D122): auto-renewal is off with the failure's reason.
  await turnAutoRenewOff(tx, planId, reason, RENEWALS);
  await applyPlanTransition(tx, planId, "reservation_started", {}, RENEWALS);
  const emailLogId = await queueEmail(tx, {
    template: "renewal-reservation-started",
    entityType: "renewal_reservation",
    entityId: reservation.id,
    idempotencyKey: `renewal-reservation-started/${reservation.id}`,
    to: plan.plan.buyerEmail,
    subject: reservationStartedSubject(plan.title, formatPostDate(endsAt)),
  });
  await writeAudit(tx, RENEWALS, {
    action: "renewal_reservation.started",
    entityType: "renewal_reservation",
    entityId: reservation.id,
    data: {
      renewalPlanId: planId,
      reason,
      amountTotalCents: price.amountTotalCents,
      endsAt: endsAt.toISOString(),
    },
  });
  return { kind: "reserved", emailLogId };
}

/**
 * The reservation's locked price (07 D122, D136): the term's latest failed renewal row's amounts (the price locked 45
 * days before the end), else the plan's agreed price, each with its fee snapshot.
 */
async function lockedPrice(
  tx: Tx,
  plan: Parameters<typeof planAmounts>[0],
  termId: string,
): Promise<RenewalAmounts> {
  const [failed] = await tx
    .select({
      licensePriceCents: licenseRequest.licensePriceCents,
      platformFeeCents: licenseRequest.platformFeeCents,
      amountTotalCents: licenseRequest.amountTotalCents,
      platformFeeBps: licenseRequest.platformFeeBps,
      platformFeeMinCents: licenseRequest.platformFeeMinCents,
    })
    .from(licenseRequest)
    .where(
      and(
        eq(licenseRequest.renewsLicenseId, termId),
        eq(licenseRequest.origin, "auto_renewal"),
        eq(licenseRequest.status, "renewal_failed"),
      ),
    )
    .orderBy(desc(licenseRequest.renewalClosedAt))
    .limit(1);
  return failed ?? planAmounts(plan);
}

/**
 * Ends every reservation past its end that no unpaid purchase still carries (that row closes first: T19 `not_paid`), at
 * most `limit` (one plan with `planId`), each in its own transaction: the video, the plan and the reservation locked,
 * the reservation `expired`, the plan `reservation_expired` → `ended` (the video opens); the card detached after the
 * commit. Returns how many expired.
 */
export async function expireRenewalReservations(
  opts: SweepOpts,
): Promise<number> {
  const due = await db
    .select({
      id: renewalReservation.id,
      planId: renewalReservation.renewalPlanId,
      videoId: renewalReservation.videoId,
    })
    .from(renewalReservation)
    .where(
      and(
        eq(renewalReservation.status, "active"),
        sql`${renewalReservation.endsAt} <= now()`,
        sql`not exists (select 1 from ${licenseRequest} r where r.renewal_reservation_id = ${renewalReservation.id} and r.status = 'renewal_pending')`,
        opts.planId
          ? eq(renewalReservation.renewalPlanId, opts.planId)
          : undefined,
      ),
    )
    .orderBy(asc(renewalReservation.endsAt))
    .limit(opts.limit);
  let expired = 0;
  for (const r of due) {
    if (opts.stopAt !== undefined && Date.now() >= opts.stopAt) break;
    try {
      const done = await db.transaction(async (tx) => {
        await lockVideoForLicensing(tx, r.videoId);
        await tx
          .select({ id: renewalPlan.id })
          .from(renewalPlan)
          .where(eq(renewalPlan.id, r.planId))
          .for("update");
        const ended = await closeReservations(
          tx,
          and(
            eq(renewalReservation.id, r.id),
            eq(renewalReservation.status, "active"),
            sql`${renewalReservation.endsAt} <= now()`,
          ),
          { status: "expired" },
          RENEWALS,
          { renewalPlanId: r.planId },
        );
        if (ended.length === 0) return false;
        await applyPlanTransition(
          tx,
          r.planId,
          "reservation_expired",
          {},
          RENEWALS,
        );
        return true;
      });
      if (!done) continue;
      expired += 1;
      await detachCard(r.planId, opts);
    } catch (error) {
      logEvent("error", "renewals.reservation_expire_failed", {
        reservationId: r.id,
        error: errorName(error),
      });
    }
  }
  return expired;
}

/**
 * Detaches the saved cards no chain needs any more, at most `limit` (07 D115; I41): an ended plan's, and one whose
 * auto-renewal is off for a reason no reservation follows (the buyer's own choice, a video no longer available) or for
 * none (a renewal by hand without the box). Each detach runs outside any transaction and never throws (a failure is
 * audited for the admin, the card stays for the next run). Returns how many cards were detached.
 */
export async function detachEndedPaymentMethods(opts: {
  limit: number;
  stopAt?: number;
}): Promise<number> {
  const plans = await db
    .select({ id: renewalPlan.id })
    .from(renewalPlan)
    .where(
      and(
        isNotNull(renewalPlan.stripePaymentMethodId),
        eq(renewalPlan.autoRenew, false),
        or(
          eq(renewalPlan.status, "ended"),
          // Off with no reason (never on, or renewed by hand without the box, 03 §5.6), or one no reservation follows.
          isNull(renewalPlan.autoRenewOffReason),
          notInArray(renewalPlan.autoRenewOffReason, [
            ...RESERVATION_ELIGIBLE_OFF_REASONS,
          ]),
        ),
      ),
    )
    .orderBy(asc(renewalPlan.updatedAt))
    .limit(opts.limit);
  let detached = 0;
  for (const { id } of plans) {
    if (opts.stopAt !== undefined && Date.now() >= opts.stopAt) break;
    if (await detachSavedCard({ planId: id })) detached += 1;
  }
  return detached;
}

/**
 * A chain's ended term or reservation closed before its page renders (owner answer Q-241: the buyer always sees the
 * real state); the rest of the plan's steps stay after the response.
 */
export async function settleEndedChain(planId: string): Promise<void> {
  const opts = { limit: 1, planId, detachAfterResponse: true };
  await closeEndedTerms(opts);
  await expireRenewalReservations(opts);
}

/**
 * Reservations matching `where` closed as `close` at now(), each audited `renewal_reservation.<status>` with `data`, in
 * the caller's transaction under the reservation's locks; the ids closed.
 */
export async function closeReservations(
  tx: Tx,
  where: SQL | undefined,
  close:
    | { status: "expired" | "canceled" }
    | { status: "converted"; convertedLicenseRequestId: string },
  actor: Actor,
  data: Record<string, unknown>,
): Promise<string[]> {
  const closed = await tx
    .update(renewalReservation)
    .set({ ...close, closedAt: sql`now()` })
    .where(where)
    .returning({ id: renewalReservation.id });
  for (const { id } of closed) {
    await writeAudit(tx, actor, {
      action: `renewal_reservation.${close.status}`,
      entityType: "renewal_reservation",
      entityId: id,
      data,
    });
  }
  return closed.map((r) => r.id);
}
