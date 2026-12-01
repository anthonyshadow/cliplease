import "server-only";
import { and, asc, count, desc, eq, inArray, sql } from "drizzle-orm";
import { cache } from "react";
import { db } from "@/db/client";
import {
  creatorProfile,
  license,
  licenseRequest,
  moneyMovement,
  video,
} from "@/db/schema";
import { endsAtIfApprovedNow } from "@/lib/licensing/ends-at";
import { INBOX_COPY } from "@/lib/licensing/inbox";
import type {
  BuyerStatus,
  CreatorRequest,
  InboxView,
} from "@/lib/licensing/request-dto";
import { scopeLabel } from "@/lib/licensing/selection";
import {
  displayStatus,
  isAutoApproveOpen,
  isAutoApproving,
} from "@/lib/licensing/transitions";
import { isUuid } from "@/lib/validation/uuid";
import { enabledPlatforms } from "../social/registry";
import { findRequestForBuyer } from "../tokens/buyer-token";
import {
  isPubliclyAvailable,
  posterSrc,
  postingPlatformsColumn,
} from "../videos/visibility";
import { overdueColumn } from "./deadline";
import { takenBackColumn } from "./licenses";

// The request pages' reads (02 §4.1; 03 §7.1, §7.6). Every creator query is scoped to the caller's creator id, which
// comes from requireCreator, never from the URL. A creator never sees a request in checkout, an abandoned one, or a
// renewal row before it is paid (01 §3.0), nor the buyer's email (07 D47). A paid renewal is History's Renewed row
// (04 §9.11; P22e); the request page (S15) is a checkout's only.

/** History: decided requests (03 §7.1 (c)). */
const HISTORY_STATUSES = [
  "approved",
  "declined",
  "expired",
  "capture_failed",
] as const;
/** The statuses a creator sees (01 §3.0): Waiting's and History's. */
const CREATOR_STATUSES = ["awaiting_approval", ...HISTORY_STATUSES] as const;
const HISTORY_LIMIT = 20;
/** A History row's time: a renewal's payment (approved_at, 07 D116), a checkout's request. */
const HISTORY_AT = sql`case when ${licenseRequest.origin} = 'checkout' then ${licenseRequest.createdAt} else coalesce(${licenseRequest.approvedAt}, ${licenseRequest.createdAt}) end`;

/** The columns every request page reads. */
const FACTS = {
  id: licenseRequest.id,
  status: licenseRequest.status,
  statusReason: licenseRequest.statusReason,
  paymentAction: licenseRequest.paymentAction,
  // displayStatus's deadline, on the database's clock as the claims read it (02 §4.4 rule 3).
  overdue: overdueColumn,
  // displayStatus's and isAutoApproving's (07 D81): never mapped into the shared DTO as they are.
  autoApprove: licenseRequest.autoApprove,
  autoApproveFallbackAt: licenseRequest.autoApproveFallbackAt,
  // An exclusive request (07 D111): the creator's tag, /r's waiting line (owner answer Q-178); and its opt-in (07 D114).
  exclusive: licenseRequest.exclusive,
  autoRenewOptIn: licenseRequest.autoRenewOptIn,
  useKey: licenseRequest.useKey,
  termKey: licenseRequest.termKey,
  territoryKey: licenseRequest.territoryKey,
  territoryCode: licenseRequest.territoryCode,
  licensePriceCents: licenseRequest.licensePriceCents,
  amountTotalCents: licenseRequest.amountTotalCents,
  currency: licenseRequest.currency,
  expiresAt: licenseRequest.expiresAt,
  videoId: video.id,
  title: video.title,
  posterObjectKey: video.posterObjectKey,
  handle: creatorProfile.handle,
  slug: video.slug,
  licenseCode: license.code,
};
/**
 * A creator's view adds the buyer's entries (never their email) and the creator transfer's status, amount and currency
 * for the payout line (P19b), with whether a revoke took it back (07 D86): never a Stripe id, an error or a claim.
 * Never in FACTS: /r's buyer never sees it. An exclusive request's premium too (07 D111), with the database's clock for
 * approveEndsAt, as the claims read it; `dbNow` stops at creatorRequestOf.
 */
const CREATOR_FACTS = {
  ...FACTS,
  licenseId: license.id,
  origin: licenseRequest.origin,
  exclusiveMultiplierBps: licenseRequest.exclusiveMultiplierBps,
  dbNow: sql<Date>`now()`.mapWith(licenseRequest.createdAt),
  licenseeName: licenseRequest.licenseeName,
  contactName: licenseRequest.contactName,
  intendedUse: licenseRequest.intendedUse,
  createdAt: licenseRequest.createdAt,
  transferStatus: moneyMovement.status,
  transferAmountCents: moneyMovement.amountCents,
  transferCurrency: moneyMovement.currency,
  takenBack: takenBackColumn,
};
/** /r adds what decides whether its poster may load. */
const BUYER_FACTS = {
  ...FACTS,
  videoStatus: video.status,
  postingPlatforms: postingPlatformsColumn,
};

/**
 * A creator's request rows with their video, creator, license (license_license_request_uidx: at most one) and creator
 * transfer (money_movement_request_kind_uidx: at most one). The kind sits in the join's ON clause, so a request with no
 * transfer (a waiting one) or with other movements still reads as one row.
 */
const creatorRequests = () =>
  db
    .select(CREATOR_FACTS)
    .from(licenseRequest)
    .innerJoin(video, eq(video.id, licenseRequest.videoId))
    .innerJoin(creatorProfile, eq(creatorProfile.id, licenseRequest.creatorId))
    .leftJoin(license, eq(license.licenseRequestId, licenseRequest.id))
    .leftJoin(
      moneyMovement,
      and(
        eq(moneyMovement.licenseRequestId, licenseRequest.id),
        eq(moneyMovement.kind, "creator_transfer"),
      ),
    );

type CreatorRow = Awaited<ReturnType<typeof creatorRequests>>[number];
type FactsRow = Pick<CreatorRow, keyof typeof FACTS>;

/** The shared DTO fields, mapped one by one. */
function factsOf(r: FactsRow, posterUrl: string | null) {
  return {
    id: r.id,
    status: r.status,
    displayStatus: displayStatus(r),
    statusReason: r.statusReason,
    exclusive: r.exclusive,
    autoRenewOptIn: r.autoRenewOptIn,
    scope: scopeLabel(r),
    licensePriceCents: r.licensePriceCents,
    amountTotalCents: r.amountTotalCents,
    currency: r.currency,
    expiresAt: r.expiresAt?.toISOString() ?? null,
    videoId: r.videoId,
    title: r.title,
    posterUrl,
    handle: r.handle,
    slug: r.slug,
    licenseCode: r.licenseCode,
  };
}

function creatorRequestOf(r: CreatorRow): CreatorRequest {
  // The creator always gets their own poster (02 §4.2).
  const facts = factsOf(
    r,
    posterSrc({ id: r.videoId, posterObjectKey: r.posterObjectKey }),
  );
  return {
    ...facts,
    scope: r.exclusive ? INBOX_COPY.exclusiveScope(facts.scope) : facts.scope,
    renewal: r.origin !== "checkout",
    licenseId: r.licenseId,
    exclusiveMultiplierBps: r.exclusiveMultiplierBps,
    approveEndsAt:
      r.exclusive && r.status === "awaiting_approval"
        ? (endsAtIfApprovedNow(r.dbNow, r.termKey)?.toISOString() ?? null)
        : null,
    licenseeName: r.licenseeName,
    contactName: r.contactName,
    intendedUse: r.intendedUse,
    createdAt: r.createdAt.toISOString(),
    transferStatus: r.transferStatus,
    transferAmountCents: r.transferAmountCents,
    transferCurrency: r.transferCurrency,
    takenBack: r.takenBack,
    autoApproveFallbackAt: r.autoApproveFallbackAt?.toISOString() ?? null,
    autoApproved: r.status === "approved" && isAutoApproveOpen(r),
  };
}

/**
 * The request a buyer link opens (03 §7.6), or null for a wrong key, an unknown id or anything malformed, and for a
 * renewal row (origin auto_renewal or manual_renewal), which lives on My licenses (01 §4.8; P17's follow-up). A pure
 * read: nothing is asked of Stripe. The poster only while the video is public: the route answers anyone else with a
 * 404. Of auto-approve, only whether it may still run (07 D81): never the setting or the fallback instant.
 */
export async function getBuyerStatus(
  requestId: string,
  token: string,
): Promise<BuyerStatus | null> {
  const request = await findRequestForBuyer(requestId, token);
  if (request?.origin !== "checkout") return null;
  const [r] = await db
    .select(BUYER_FACTS)
    .from(licenseRequest)
    .innerJoin(video, eq(video.id, licenseRequest.videoId))
    .innerJoin(creatorProfile, eq(creatorProfile.id, licenseRequest.creatorId))
    .leftJoin(license, eq(license.licenseRequestId, licenseRequest.id))
    .where(eq(licenseRequest.id, request.id));
  if (!r) return null;
  const visible = isPubliclyAvailable(
    { status: r.videoStatus, postingPlatforms: r.postingPlatforms },
    enabledPlatforms(),
  );
  return {
    ...factsOf(
      r,
      visible
        ? posterSrc({ id: r.videoId, posterObjectKey: r.posterObjectKey })
        : null,
    ),
    autoApproving: isAutoApproving(r),
  };
}

/**
 * The inbox (03 §7.1): `waiting`, every request waiting for the creator, soonest deadline first; `history`, the 20
 * newest decided ones, with the license's code and the creator transfer when there are. A renewal row (only ever
 * approved here: renewal_pending, renewal_canceled and renewal_failed aren't History's) takes its place by its payment
 * time, a checkout by its request's (P22e).
 */
export async function listInbox(
  creatorId: string,
  view: InboxView,
): Promise<CreatorRequest[]> {
  const mine = eq(licenseRequest.creatorId, creatorId);
  const rows =
    view === "waiting"
      ? await creatorRequests()
          .where(and(mine, eq(licenseRequest.status, "awaiting_approval")))
          .orderBy(asc(licenseRequest.expiresAt), asc(licenseRequest.id))
      : await creatorRequests()
          .where(and(mine, inArray(licenseRequest.status, HISTORY_STATUSES)))
          .orderBy(desc(HISTORY_AT), desc(licenseRequest.id))
          .limit(HISTORY_LIMIT);
  return rows.map(creatorRequestOf);
}

/**
 * One of the creator's requests (S15), or null: another creator's, an unknown or malformed id, or one they never see,
 * a renewal row among them (its History row links to /dashboard/licenses, P22e).
 */
export async function getRequestForCreator(
  creatorId: string,
  requestId: string,
): Promise<CreatorRequest | null> {
  if (!isUuid(requestId)) return null;
  const [r] = await creatorRequests().where(
    and(
      eq(licenseRequest.id, requestId),
      eq(licenseRequest.creatorId, creatorId),
      eq(licenseRequest.origin, "checkout"),
      inArray(licenseRequest.status, CREATOR_STATUSES),
    ),
  );
  return r ? creatorRequestOf(r) : null;
}

/**
 * The requests waiting for the creator: how many (the Inbox title, its segment and the NavBar/TabBar badge, 05 §6.3) and
 * the soonest deadline still ahead on the database's clock (the payouts Banner, 07 D77): an overdue request reads
 * Expired until its expiry is stored (owner answer Q-142 a), so the Banner never names a deadline that has passed. One
 * aggregate on license_request_inbox_idx, once per request.
 */
export const waitingSummary = cache(
  async (
    creatorId: string,
  ): Promise<{ count: number; soonestExpiresAt: string | null }> => {
    const [row] = await db
      .select({
        count: count(),
        soonest:
          sql<Date | null>`min(${licenseRequest.expiresAt}) filter (where ${licenseRequest.expiresAt} > now())`.mapWith(
            licenseRequest.expiresAt,
          ),
      })
      .from(licenseRequest)
      .where(
        and(
          eq(licenseRequest.creatorId, creatorId),
          eq(licenseRequest.status, "awaiting_approval"),
        ),
      );
    return {
      count: row?.count ?? 0,
      soonestExpiresAt: row?.soonest?.toISOString() ?? null,
    };
  },
);
