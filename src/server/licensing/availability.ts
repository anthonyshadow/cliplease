import "server-only";
import { eq, inArray, sql } from "drizzle-orm";
import { db, type Tx } from "@/db/client";
import {
  license,
  licenseRequest,
  renewalPlan,
  renewalReservation,
  video,
} from "@/db/schema";
import type { VideoStatus } from "@/lib/domain/values";
import {
  type AvailabilityFacts,
  availabilityRefusal,
  deriveAvailability,
  type LicenseAvailability,
} from "@/lib/licensing/availability";
import { RENEWAL_RESERVATION_DAYS } from "@/lib/renewals/constants";
import { RESERVATION_ELIGIBLE_OFF_REASONS } from "@/lib/renewals/reservation";
import {
  effectiveOptions,
  getRateCard,
  VIDEO_PRICING_COLUMNS,
  videoPricingOf,
} from "../pricing/rate-card";
import type { ClaimConflict, DeclineReason } from "./state-machine";

// Whether a video can be licensed right now (07 §9.2, D110; owner answer Q-170): the video row lock every request that
// creates, authorizes or extends a hold takes first, and the facts deriveAvailability reads. A display read needs no
// lock; a decision reads them after the lock, in its own statement, on the database's clock.

/** db, or a transaction: anything that can select. */
type Reader = Pick<typeof db, "select">;

/** A video with nothing running, waiting or held. */
const EMPTY_FACTS: AvailabilityFacts = {
  runningExclusiveUntil: null,
  runningNonExclusive: false,
  pendingExclusive: false,
  pendingNonExclusive: false,
  reservationUntil: null,
  reservationPlanId: null,
};

/** A license that hasn't ended or been revoked: an upcoming term counts as running. */
const RUNNING = sql`l.revoked_at is null and (l.ends_at is null or l.ends_at > now())`;

/**
 * A request holding the video, other than `self`: unpaid while its session and its hold both run (owner answer Q-170), or
 * paid for its whole approval window, and past it while a capture claim is held (owner answer Q-182: a capture that may
 * have taken the money holds the video until it is finished, released or failed). Only checkout rows count (07 D110):
 * a renewal row never holds the video, its chain's running license does. Drizzle leaves a query over `video`
 * unqualified, so the subquery writes its name.
 */
const pending = (self: string | null) =>
  sql`r.video_id = ${video}.id and r.id is distinct from ${self}::uuid and r.origin = 'checkout'
  and ((r.status = 'checkout_pending' and r.checkout_expires_at > now() and r.checkout_hold_until > now())
    or (r.status = 'awaiting_approval' and (r.expires_at > now() or r.payment_action = 'capture')))`;

/** Hours, never days, in SQL: a day moves by an hour across DST in a non-UTC session (lock.ts). */
const RESERVATION_HOURS = RENEWAL_RESERVATION_DAYS * 24;

/**
 * Who holds the video for a renewal (07 D110, D122; 03 §7.5; owner answer Q-241): an active renewal_reservation until its
 * end, or, before the renewals run writes it, an active chain of the video whose current term ended (not revoked) and
 * qualifies for one (auto-renewal still on, or off for a reason RESERVATION_ELIGIBLE_OFF_REASONS lists), until that end +
 * 30 days. The latest hold wins (there is at most one: an exclusive chain).
 */
const RENEWAL_HOLDS = sql`(
  select rr.ends_at as until, rr.renewal_plan_id as plan_id from ${renewalReservation} rr
  where rr.video_id = ${video}.id and rr.status = 'active' and rr.ends_at > now()
  union all
  select l.ends_at + make_interval(hours => ${RESERVATION_HOURS}::int), p.id from ${renewalPlan} p
  join ${license} l on l.id = p.current_license_id
  where p.video_id = ${video}.id and p.status = 'active' and l.revoked_at is null and l.ends_at <= now()
    and l.ends_at + make_interval(hours => ${RESERVATION_HOURS}::int) > now()
    and (p.auto_renew or p.auto_renew_off_reason::text in (${sql.join(
      RESERVATION_ELIGIBLE_OFF_REASONS.map((r) => sql`${r}`),
      sql`, `,
    )}))
)`;

/**
 * Each video's facts in one statement, one snapshot: a capture committing can't fall between licenses and requests. No
 * ids sends no query; `excludeRequestId` leaves a request out of its own check.
 */
export async function availabilityFactsByVideo(
  q: Reader,
  videoIds: readonly string[],
  { excludeRequestId }: { excludeRequestId?: string } = {},
): Promise<(videoId: string) => AvailabilityFacts> {
  if (videoIds.length === 0) return () => EMPTY_FACTS;
  const self = excludeRequestId ?? null;
  const rows = await q
    .select({
      videoId: video.id,
      runningExclusiveUntil:
        sql<Date | null>`(select max(l.ends_at) from ${license} l where l.video_id = ${video}.id and l.exclusive and ${RUNNING})`.mapWith(
          license.endsAt,
        ),
      runningNonExclusive: sql<boolean>`exists(select 1 from ${license} l where l.video_id = ${video}.id and not l.exclusive and ${RUNNING})`,
      pendingExclusive: sql<boolean>`exists(select 1 from ${licenseRequest} r where r.exclusive and ${pending(self)})`,
      pendingNonExclusive: sql<boolean>`exists(select 1 from ${licenseRequest} r where not r.exclusive and ${pending(self)})`,
      reservationUntil: sql<Date | null>`hold.until`.mapWith(license.endsAt),
      reservationPlanId: sql<string | null>`hold.plan_id`,
    })
    .from(video)
    // The latest hold, evaluated once per video for both columns.
    .leftJoinLateral(
      sql`(select h.until, h.plan_id from ${RENEWAL_HOLDS} h order by h.until desc limit 1) hold`,
      sql`true`,
    )
    .where(inArray(video.id, [...videoIds]));
  const byVideo = new Map<string, AvailabilityFacts>(
    rows.map(({ videoId, ...facts }) => [
      videoId,
      { ...EMPTY_FACTS, ...facts },
    ]),
  );
  return (videoId) => byVideo.get(videoId) ?? EMPTY_FACTS;
}

/** What is running or waiting on the video; `excludeRequestId` leaves a request out of its own check. */
export async function loadAvailabilityFacts(
  q: Reader,
  videoId: string,
  opts: { excludeRequestId?: string } = {},
): Promise<AvailabilityFacts> {
  const factsFor = await availabilityFactsByVideo(q, [videoId], opts);
  return factsFor(videoId);
}

/** Request `requestId`'s video: a plain read (the video id never changes) that may come before the video's lock. */
export async function requestVideoId(
  q: Reader,
  requestId: string,
): Promise<string | null> {
  const [row] = await q
    .select({ videoId: licenseRequest.videoId })
    .from(licenseRequest)
    .where(eq(licenseRequest.id, requestId));
  return row?.videoId ?? null;
}

/**
 * The video row FOR NO KEY UPDATE, taken by any transaction that creates, authorizes, extends, claims to capture or
 * finishes the decline of a request (07 D110, D111): the video before any license_request row lock, everywhere (a
 * plain read of the request's video id may come first). Every such path takes this same lock, so they serialize per
 * video; NO KEY UPDATE (not FOR UPDATE, owner answer Q-221) lets a foreign-key check on the video pass, as T5's
 * renewal_plan insert makes after it has locked its request: under FOR UPDATE that check waited for a capture claim
 * holding the video while the claim waited for the request, a deadlock. Its status comes with it, read under the lock.
 */
export async function lockVideoForLicensing(
  tx: Tx,
  videoId: string,
): Promise<{ status: VideoStatus }> {
  const [row] = await tx
    .select({ id: video.id, status: video.status })
    .from(video)
    .where(eq(video.id, videoId))
    .for("no key update");
  if (!row) throw new Error("lockVideoForLicensing: unknown video");
  return { status: row.status };
}

/**
 * The video's availability, its offer from the video and its creator's card. Under lockVideoForLicensing, pass the
 * transaction: every read goes through `q`, or a second connection held under the lock could starve the pool.
 */
export async function getLicenseAvailability(
  q: Reader,
  videoId: string,
): Promise<LicenseAvailability> {
  const [row] = await q
    .select({ creatorId: video.creatorId, ...VIDEO_PRICING_COLUMNS })
    .from(video)
    .where(eq(video.id, videoId));
  if (!row) throw new Error("getLicenseAvailability: unknown video");
  const { exclusive } = effectiveOptions(
    await getRateCard(row.creatorId, q),
    videoPricingOf(row),
  );
  return deriveAvailability(
    await loadAvailabilityFacts(q, videoId),
    exclusive.offered,
  );
}

/** assertStillLicensable's answer: a refusal says why the request can't go on. */
export type StillLicensable =
  | { ok: true }
  | {
      ok: false;
      reason: Extract<DeclineReason, "video_disabled" | "exclusive_conflict">;
    };

/**
 * Whether request `requestId` can still go on (T2, T4, extending its hold), under the video's lock, leaving itself out:
 * its video disabled → video_disabled (owner answer Q-197 a; read with the request, under the lock), checked first; it
 * no longer fits the video → exclusive_conflict (07 D111). Offered is taken as true: turning the offer off never strands
 * a request made while it was on (01 J12.13).
 */
export async function assertStillLicensable(
  tx: Tx,
  requestId: string,
): Promise<StillLicensable> {
  const [row] = await tx
    .select({
      videoId: licenseRequest.videoId,
      exclusive: licenseRequest.exclusive,
      videoStatus: video.status,
    })
    .from(licenseRequest)
    .innerJoin(video, eq(video.id, licenseRequest.videoId))
    .where(eq(licenseRequest.id, requestId));
  if (!row) throw new Error("assertStillLicensable: unknown request");
  if (row.videoStatus === "disabled") {
    return { ok: false, reason: "video_disabled" };
  }
  const facts = await loadAvailabilityFacts(tx, row.videoId, {
    excludeRequestId: requestId,
  });
  return availabilityRefusal(deriveAvailability(facts, true), row.exclusive)
    ? { ok: false, reason: "exclusive_conflict" }
    : { ok: true };
}

/**
 * Why waiting request `requestId` can't be approved now (assertStillLicensable's reason), read under the video's lock in
 * a short transaction of its own, as a decision needs it; null when it can, as for an unknown request. `videoId`, when
 * the caller has read it already, spares the read of the request's video.
 */
export async function licensingConflict(
  requestId: string,
  videoId?: string,
): Promise<ClaimConflict["conflict"] | null> {
  const id = videoId ?? (await requestVideoId(db, requestId));
  if (!id) return null;
  return db.transaction(async (tx) => {
    await lockVideoForLicensing(tx, id);
    const check = await assertStillLicensable(tx, requestId);
    return check.ok ? null : check.reason;
  });
}

/**
 * Why a decline claim on request `requestId` ended, when its finish doesn't say (07 D28, D111): the video's lock first,
 * then assertStillLicensable's reason (video_disabled, else exclusive_conflict); else `fallback`, the decline's own
 * reason (creator unless known). Inside the finish's transaction, before the request's own lock.
 */
export async function declineReasonFor(
  tx: Tx,
  requestId: string,
  fallback: DeclineReason = "creator",
): Promise<DeclineReason> {
  const videoId = await requestVideoId(tx, requestId);
  if (!videoId) throw new Error("declineReasonFor: unknown request");
  await lockVideoForLicensing(tx, videoId);
  const check = await assertStillLicensable(tx, requestId);
  return check.ok ? fallback : check.reason;
}
