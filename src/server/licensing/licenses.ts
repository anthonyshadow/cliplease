import "server-only";
import { and, desc, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@/db/client";
import {
  downloadEvent,
  license,
  licenseRequest,
  moneyMovement,
  renewalPlan,
  renewalReservation,
  video,
} from "@/db/schema";
import {
  type Currency,
  isOneOf,
  type LicenseRequestOrigin,
  type MoneyMovementKind,
  type RenewalPlanStatus,
  TERM_KEYS,
} from "@/lib/domain/values";
import type { RecordStatus } from "@/lib/licensing/license-record";
import type { CreatorRequest } from "@/lib/licensing/request-dto";
import { scopeLabel } from "@/lib/licensing/selection";
import {
  creatorRenewalLabel,
  type RenewalDisplayInput,
  type RenewalPill,
  renewalStatusLine,
} from "@/lib/renewals/display";

// The creator's licenses, /dashboard/licenses (S22; 03 §7.8; 07 D86, D116, D127, D134): with whether the revoke refunded
// the buyer ("Revoked · refunded") and took the transfer back ("Taken back"), and a chain's current term with its
// renewal pill and status line (the plan, its open renewal row and its active reservation joined, each at most one row).
// Scoped to the caller's creator id, which comes from requireCreator, never from the URL; the licensee's name only,
// never the buyer's email (renewal_plan.buyer_email is never selected), a card field or the contact (07 D47, D127).

/** 03 §7.8: the newest 50 (license_creator_created_idx). */
const LIST_LIMIT = 50;

/**
 * publicStatus (src/lib/licensing/public-status.ts) in SQL, on the database's clock: revoked wins, then a term that
 * hasn't started is upcoming (07 D117), and a license is expired from the instant it ends. The admin's Licenses tab
 * reads it too.
 */
export const statusColumn = sql<RecordStatus>`case
  when ${license.revokedAt} <= now() then 'revoked'
  when ${license.startsAt} > now() then 'upcoming'
  when ${license.endsAt} <= now() then 'expired'
  else 'valid' end`;

/**
 * Whether the request's money movement of `kind` (money_movement_request_kind_uidx: at most one) succeeded: the buyer's
 * refund for /l and the creator's pill (07 D86). Needs license_request in the query.
 */
export const movementSucceeded = (kind: MoneyMovementKind) =>
  sql<boolean>`exists (select 1 from ${moneyMovement} m where m.license_request_id = ${licenseRequest.id} and m.kind = ${kind} and m.status = 'succeeded')`;

/**
 * Whether a revoke took the creator's transfer back (07 D86), for the payout line's "Taken back": its take-back
 * succeeded, probed only when the transfer did. Needs the creator transfer joined as money_movement.
 */
export const takenBackColumn = sql<boolean>`case when ${moneyMovement.status} = 'succeeded' then ${movementSucceeded("transfer_reversal")} else false end`;

/** Every download of either kind (J9.5: one row per tap), counted on download_event_license_created_idx. */
export const downloadsColumn = sql<number>`(select count(*)::int from ${downloadEvent} d where d.license_id = ${license}.id)`;

/** One row of the list: what the page prints, mapped field by field. */
export type CreatorLicense = {
  id: string;
  code: string;
  status: RecordStatus;
  exclusive: boolean;
  licenseeName: string;
  /** The video's title as it is now (03 §7.8): the record keeps its own. */
  title: string;
  /** "Paid social ads · 1 year · Worldwide", from the request's keys as the Inbox prints it. */
  scope: string;
  /** license.created_at (= issued_at), ISO 8601. */
  issuedAt: string;
  /** license.starts_at, ISO 8601: an upcoming term's "Starts on {date}" (07 D117). */
  startsAt: string;
  licensePriceCents: number;
  currency: Currency;
  /** The revoke's buyer_refund succeeded, for «Revoked · refunded» (01 J9.8). */
  refunded: boolean;
  /** The creator transfer and whether it was taken back, for P19b's payout line (never a Stripe id or error). */
  payout: Pick<
    CreatorRequest,
    "transferStatus" | "transferAmountCents" | "transferCurrency" | "takenBack"
  >;
  downloads: number;
  /** A chain's current term (07 D127, D134): its Renewal pill and status line; null otherwise. */
  renewal: { pill: RenewalPill; statusLine: string | null } | null;
};

/** The chain's open renewal row for the term (license_request_open_renewal_uidx: at most one). */
const openRenewal = alias(licenseRequest, "open_renewal");

/**
 * The creator's newest licenses first, each with its computed status, whether its buyer was refunded, its payout line's
 * transfer and take-back, and its download count.
 */
export async function listCreatorLicenses(
  creatorId: string,
): Promise<CreatorLicense[]> {
  const rows = await db
    .select({
      id: license.id,
      code: license.code,
      status: statusColumn,
      exclusive: license.exclusive,
      createdAt: license.createdAt,
      licenseeName: licenseRequest.licenseeName,
      useKey: licenseRequest.useKey,
      termKey: licenseRequest.termKey,
      territoryKey: licenseRequest.territoryKey,
      territoryCode: licenseRequest.territoryCode,
      licensePriceCents: licenseRequest.licensePriceCents,
      currency: licenseRequest.currency,
      title: video.title,
      transferStatus: moneyMovement.status,
      transferAmountCents: moneyMovement.amountCents,
      transferCurrency: moneyMovement.currency,
      takenBack: takenBackColumn,
      refunded: movementSucceeded("buyer_refund"),
      downloads: downloadsColumn,
      startsAt: license.startsAt,
      endsAt: license.endsAt,
      revokedAt: license.revokedAt,
      planStatus: renewalPlan.status,
      planAutoRenew: renewalPlan.autoRenew,
      openRenewalOrigin: openRenewal.origin,
      openRenewalBuyerActionAt: openRenewal.renewalBuyerActionAt,
      openRenewalLastDeclineCode: openRenewal.renewalLastDeclineCode,
      reservationEndsAt: renewalReservation.endsAt,
    })
    .from(license)
    .innerJoin(licenseRequest, eq(licenseRequest.id, license.licenseRequestId))
    .innerJoin(video, eq(video.id, license.videoId))
    // A chain's current term only (03 §7.8): any other license gets no plan, so no Renewal cell.
    .leftJoin(
      renewalPlan,
      and(
        eq(renewalPlan.id, license.renewalPlanId),
        eq(renewalPlan.currentLicenseId, license.id),
      ),
    )
    .leftJoin(
      openRenewal,
      and(
        eq(openRenewal.renewsLicenseId, license.id),
        eq(openRenewal.status, "renewal_pending"),
      ),
    )
    .leftJoin(
      renewalReservation,
      // renewal_reservation_video_active_uidx: the video's one active reservation, if it is this chain's.
      and(
        eq(renewalReservation.videoId, license.videoId),
        eq(renewalReservation.status, "active"),
        eq(renewalReservation.renewalPlanId, renewalPlan.id),
      ),
    )
    // money_movement_request_kind_uidx: at most one transfer, so each license stays one row.
    .leftJoin(
      moneyMovement,
      and(
        eq(moneyMovement.licenseRequestId, license.licenseRequestId),
        eq(moneyMovement.kind, "creator_transfer"),
      ),
    )
    .where(eq(license.creatorId, creatorId))
    .orderBy(desc(license.createdAt), desc(license.id))
    .limit(LIST_LIMIT);
  const now = new Date();
  return rows.map((r) => ({
    id: r.id,
    code: r.code,
    status: r.status,
    exclusive: r.exclusive,
    licenseeName: r.licenseeName,
    title: r.title,
    scope: scopeLabel(r),
    issuedAt: r.createdAt.toISOString(),
    startsAt: r.startsAt.toISOString(),
    licensePriceCents: r.licensePriceCents,
    currency: r.currency,
    refunded: r.refunded,
    payout: {
      transferStatus: r.transferStatus,
      transferAmountCents: r.transferAmountCents,
      transferCurrency: r.transferCurrency,
      takenBack: r.takenBack,
    },
    downloads: r.downloads,
    renewal: renewalOf(r, now),
  }));
}

/** The Renewal cell of a chain's current term (07 D127): its pill and status line; null for any other license. */
function renewalOf(
  r: {
    termKey: string;
    exclusive: boolean;
    endsAt: Date | null;
    revokedAt: Date | null;
    planStatus: RenewalPlanStatus | null;
    planAutoRenew: boolean | null;
    openRenewalOrigin: LicenseRequestOrigin | null;
    openRenewalBuyerActionAt: Date | null;
    openRenewalLastDeclineCode: string | null;
    reservationEndsAt: Date | null;
  },
  now: Date,
): CreatorLicense["renewal"] {
  if (
    r.planStatus === null ||
    r.planAutoRenew === null ||
    !isOneOf(TERM_KEYS, r.termKey)
  ) {
    return null;
  }
  // 03 §7.8 reads no proposal: every on-state reads the same "on" line here (07 D127).
  const input: RenewalDisplayInput = {
    term: {
      termKey: r.termKey,
      exclusive: r.exclusive,
      endsAt: r.endsAt,
      revokedAt: r.revokedAt,
    },
    plan: { status: r.planStatus, autoRenew: r.planAutoRenew },
    openRenewal: r.openRenewalOrigin
      ? {
          origin: r.openRenewalOrigin,
          renewalBuyerActionAt: r.openRenewalBuyerActionAt,
          renewalLastDeclineCode: r.openRenewalLastDeclineCode,
        }
      : null,
    openProposal: null,
    reservation: r.reservationEndsAt ? { endsAt: r.reservationEndsAt } : null,
  };
  const pill = creatorRenewalLabel(input, now);
  return pill ? { pill, statusLine: renewalStatusLine(input, now) } : null;
}
