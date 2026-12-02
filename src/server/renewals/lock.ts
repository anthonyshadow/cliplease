import "server-only";
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { db, type Tx } from "@/db/client";
import {
  license,
  licenseRequest,
  renewalConsent,
  renewalPlan,
} from "@/db/schema";
import {
  type Currency,
  isOneOf,
  RENEWABLE_TERM_KEYS,
} from "@/lib/domain/values";
import { formatMoney, formatPostDate } from "@/lib/format";
import { heldByChain } from "@/lib/licensing/availability";
import { RENEWAL_PRICE_LOCK_DAYS } from "@/lib/renewals/constants";
import { renewalSchedule } from "@/lib/renewals/schedule";
import { writeAudit } from "../audit";
import { RENEWALS } from "../auth/actor";
import { queueEmail } from "../email/send";
import { renewalLockedSubject } from "../email/subjects";
import {
  getLicenseAvailability,
  lockVideoForLicensing,
} from "../licensing/availability";
import { errorName, logEvent } from "../log";
import { generateBuyerToken } from "../tokens/buyer-token";
import { renewalRequestValues } from "./rows";
import { collectEmail, type RenewalRunContext } from "./run-context";

// The price lock (07 D118, D133, D134; 03 T15; docs/08 §4): once a chain's current term reaches lockAt = max(starts_at,
// ends_at − 45 d), the plan's agreed price at that moment is written into the term's renewal row, and later price
// changes never touch it (I37). Hours, never days, in SQL: 45 days moves by an hour across DST in a non-UTC session.

/** The current term hasn't ended. */
const NOT_ENDED = sql`${license.endsAt} > now()`;

/** The current term has reached its lock and hasn't ended (a 30-day term from its start; an upcoming term never). */
const LOCK_REACHED = sql`${NOT_ENDED} and greatest(${license.startsAt}, ${license.endsAt} - make_interval(hours => ${RENEWAL_PRICE_LOCK_DAYS * 24}::int)) <= now()`;

/** The plan's auto_renew_on consent (I36): without one no row ever opens, so the plan is no candidate. */
const HAS_CONSENT = sql`exists (select 1 from ${renewalConsent} c where c.renewal_plan_id = ${renewalPlan.id} and c.kind = 'auto_renew_on')`;

/** No open renewal row for the term yet (license_request_open_renewal_uidx). */
const NO_OPEN_ROW = sql`not exists (select 1 from ${licenseRequest} r where r.renews_license_id = ${license.id} and r.status = 'renewal_pending')`;

/** Plans with auto-renewal on whose current term reached its lock and has no renewal row, earliest end first. */
async function lockCandidates(opts: { limit: number; planId?: string }) {
  return db
    .select({ planId: renewalPlan.id })
    .from(renewalPlan)
    .innerJoin(license, eq(license.id, renewalPlan.currentLicenseId))
    .where(
      and(
        eq(renewalPlan.status, "active"),
        eq(renewalPlan.autoRenew, true),
        isNull(license.revokedAt),
        LOCK_REACHED,
        NO_OPEN_ROW,
        HAS_CONSENT,
        opts.planId ? eq(renewalPlan.id, opts.planId) : undefined,
      ),
    )
    .orderBy(asc(license.endsAt))
    .limit(opts.limit);
}

/**
 * Locks the renewal price of every due chain, at most `limit` (one plan with `planId`), each in its own short
 * transaction, none started at or after `stopAt` (epoch ms); one plan's failure is logged by its id and the rest go on.
 * Returns how many rows it opened.
 */
export async function openDueRenewals(
  opts: { limit: number; planId?: string; stopAt?: number },
  ctx?: RenewalRunContext,
): Promise<number> {
  let opened = 0;
  for (const { planId } of await lockCandidates(opts)) {
    if (opts.stopAt !== undefined && Date.now() >= opts.stopAt) break;
    try {
      const row = await db.transaction(async (tx) => {
        const opened = await openRenewalRow(tx, planId);
        return opened && { emailLogId: await queueRenewalLocked(tx, opened) };
      });
      if (row) {
        opened += 1;
        collectEmail(ctx, row.emailLogId);
      }
    } catch (error) {
      logEvent("error", "renewals.lock_failed", {
        planId,
        error: errorName(error),
      });
    }
  }
  return opened;
}

/** A row openRenewalRow opened: what its renewal-locked email states. */
export type OpenedRenewalRow = {
  renewalRequestId: string;
  /** A 30-day term locks from its start: its issuing email carried the lock line (07 D133). */
  lockedFromStart: boolean;
  to: string;
  amountTotalCents: number;
  currency: Currency;
  endsAt: Date;
};

/**
 * The renewal row of plan `planId`'s current term (02 §5.13; P22f's free extension reopens it at the new price), in the
 * caller's transaction: the video locked, then the plan row (07 D110, AGENTS.md §5), every candidate condition checked
 * again under them, the plan's latest auto_renew_on consent required (none: no row and a log line, I36), then the row
 * at the plan's agreed price at this moment, a no-op (null) when the term already has one. Audits
 * `renewal_plan.locked`; the lock's email is the caller's (queueRenewalLocked; the extension's price email says it).
 * Scheduled inside-lock proposals stay as they are (07 D119). `beforeLock`: a price change reopens the row at once
 * (Q-240, Q-249: the free extension's moved end puts the lock a few hours to a day away); the open row is then the lock.
 */
export async function openRenewalRow(
  tx: Tx,
  planId: string,
  { beforeLock = false }: { beforeLock?: boolean } = {},
): Promise<OpenedRenewalRow | null> {
  const [target] = await tx
    .select({ videoId: renewalPlan.videoId })
    .from(renewalPlan)
    .where(eq(renewalPlan.id, planId));
  if (!target) return null;
  // The video first, everywhere (07 D110: every path that creates a request for a video is serialized per video), then
  // the plan.
  await lockVideoForLicensing(tx, target.videoId);
  const [plan] = await tx
    .select()
    .from(renewalPlan)
    .where(eq(renewalPlan.id, planId))
    .for("update");
  if (plan?.status !== "active" || !plan.autoRenew) return null;
  const [term] = await tx
    .select()
    .from(license)
    .where(
      and(
        eq(license.id, plan.currentLicenseId),
        isNull(license.revokedAt),
        beforeLock ? NOT_ENDED : LOCK_REACHED,
      ),
    );
  if (!term?.endsAt) return null;
  // The availability read (AGENTS.md §5; owner answer Q-251): the chain's own running term holds the video.
  const availability = await getLicenseAvailability(tx, plan.videoId);
  if (!heldByChain(availability, { planId, termEndsAt: term.endsAt })) {
    logEvent("warn", "renewals.lock_not_held", { planId });
    return null;
  }
  const [previousRequest] = await tx
    .select()
    .from(licenseRequest)
    .where(eq(licenseRequest.id, term.licenseRequestId));
  if (!previousRequest)
    throw new Error("openRenewalRow: the term has no request");
  const termKey = previousRequest.termKey;
  if (!isOneOf(RENEWABLE_TERM_KEYS, termKey)) {
    throw new Error("openRenewalRow: a chain's term doesn't renew");
  }
  const [consent] = await tx
    .select({ createdAt: renewalConsent.createdAt })
    .from(renewalConsent)
    .where(
      and(
        eq(renewalConsent.renewalPlanId, plan.id),
        eq(renewalConsent.kind, "auto_renew_on"),
      ),
    )
    .orderBy(desc(renewalConsent.createdAt))
    .limit(1);
  if (!consent) {
    logEvent("warn", "renewals.lock_without_consent", { planId });
    return null;
  }
  const id = randomUUID();
  const [inserted] = await tx
    .insert(licenseRequest)
    .values(
      renewalRequestValues({
        id,
        token: generateBuyerToken(id),
        previousRequest,
        plan,
        term: { id: term.id, endsAt: term.endsAt },
        consent,
      }),
    )
    .onConflictDoNothing()
    .returning({ renewalDueAt: licenseRequest.renewalDueAt });
  if (!inserted) return null;
  await writeAudit(tx, RENEWALS, {
    action: "renewal_plan.locked",
    entityType: "renewal_plan",
    entityId: plan.id,
    data: {
      renewalRequestId: id,
      amountTotalCents: plan.renewalAmountTotalCents,
      currency: plan.currency,
      renewalDueAt: inserted.renewalDueAt?.toISOString() ?? null,
    },
  });
  const { lockedFromStart } = renewalSchedule({
    startsAt: term.startsAt,
    endsAt: term.endsAt,
    termKey,
  });
  return {
    renewalRequestId: id,
    lockedFromStart,
    to: plan.buyerEmail,
    amountTotalCents: plan.renewalAmountTotalCents,
    currency: plan.currency,
    endsAt: term.endsAt,
  };
}

/**
 * renewal-locked for a row the lock opened (07 D123, D133), in its transaction: only when lockAt > starts_at (6 months,
 * 1 year; a 30-day term's issuing email carries the lock line). Returns its email_log id, or null.
 */
async function queueRenewalLocked(
  tx: Tx,
  row: OpenedRenewalRow,
): Promise<string | null> {
  if (row.lockedFromStart) return null;
  return queueEmail(tx, {
    template: "renewal-locked",
    entityType: "license_request",
    entityId: row.renewalRequestId,
    idempotencyKey: `renewal-locked/${row.renewalRequestId}`,
    to: row.to,
    subject: renewalLockedSubject(
      formatMoney(row.amountTotalCents, row.currency),
      formatPostDate(row.endsAt),
    ),
  });
}
