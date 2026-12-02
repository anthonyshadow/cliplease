import "server-only";
import { and, desc, eq, type SQL, sql } from "drizzle-orm";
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
import { rateOptionLabel } from "@/lib/licensing/options";
import type { CreatorRequest } from "@/lib/licensing/request-dto";
import { scopeLabel, territoryLabel } from "@/lib/licensing/selection";
import {
  creatorRenewalLabel,
  type RenewalDisplayInput,
  type RenewalPill,
  type RenewalView,
  renewalStatusLine,
} from "@/lib/renewals/display";
import { isUuid } from "@/lib/validation/uuid";
import { env } from "../env";
import { loadRenewalViews } from "../renewals/view";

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
  /** license.ends_at, ISO 8601; null for a perpetual license. */
  endsAt: string | null;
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
 * A chain's current term's renewal facts (03 §7.8, §7.9; 07 D127), for the creator's and the admin's license lists: the
 * plan joined only to its current term (any other license gets none, so no Renewal cell), the term's open renewal row and
 * the plan's active reservation. Each entry is a `[table, on]` pair for `.leftJoin(...)`, applied in this order (the
 * reservation's ON reads the plan); map the columns with chainRenewal.
 */
export const CHAIN_RENEWAL_JOINS = {
  plan: [
    renewalPlan,
    and(
      eq(renewalPlan.id, license.renewalPlanId),
      eq(renewalPlan.currentLicenseId, license.id),
    ),
  ],
  openRenewal: [
    openRenewal,
    and(
      eq(openRenewal.renewsLicenseId, license.id),
      eq(openRenewal.status, "renewal_pending"),
    ),
  ],
  // renewal_reservation_video_active_uidx: the video's one active reservation, if it is this chain's.
  reservation: [
    renewalReservation,
    and(
      eq(renewalReservation.videoId, license.videoId),
      eq(renewalReservation.status, "active"),
      eq(renewalReservation.renewalPlanId, renewalPlan.id),
    ),
  ],
} as const;

/** The columns chainRenewal reads, the license's own `exclusive`, `endsAt` and `revokedAt` among them. */
export const CHAIN_RENEWAL_COLUMNS = {
  termKey: licenseRequest.termKey,
  exclusive: license.exclusive,
  endsAt: license.endsAt,
  revokedAt: license.revokedAt,
  planStatus: renewalPlan.status,
  planAutoRenew: renewalPlan.autoRenew,
  openRenewalOrigin: openRenewal.origin,
  openRenewalBuyerActionAt: openRenewal.renewalBuyerActionAt,
  openRenewalLastDeclineCode: openRenewal.renewalLastDeclineCode,
  reservationEndsAt: renewalReservation.endsAt,
};

/**
 * The creator's license rows matching `where`, newest first, each with its computed status, whether its buyer was
 * refunded, its payout line's transfer and take-back, and its download count. `where` always scopes to one creator.
 */
const creatorLicenseRows = (where: SQL | undefined) =>
  db
    .select({
      id: license.id,
      code: license.code,
      status: statusColumn,
      createdAt: license.createdAt,
      licenseeName: licenseRequest.licenseeName,
      useKey: licenseRequest.useKey,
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
      ...CHAIN_RENEWAL_COLUMNS,
      renewalPlanId: license.renewalPlanId,
      videoId: license.videoId,
    })
    .from(license)
    .innerJoin(licenseRequest, eq(licenseRequest.id, license.licenseRequestId))
    .innerJoin(video, eq(video.id, license.videoId))
    .leftJoin(...CHAIN_RENEWAL_JOINS.plan)
    .leftJoin(...CHAIN_RENEWAL_JOINS.openRenewal)
    .leftJoin(...CHAIN_RENEWAL_JOINS.reservation)
    // money_movement_request_kind_uidx: at most one transfer, so each license stays one row.
    .leftJoin(
      moneyMovement,
      and(
        eq(moneyMovement.licenseRequestId, license.licenseRequestId),
        eq(moneyMovement.kind, "creator_transfer"),
      ),
    )
    .where(where)
    .orderBy(desc(license.createdAt), desc(license.id))
    .$dynamic();

type CreatorLicenseRow = Awaited<ReturnType<typeof creatorLicenseRows>>[number];

/** The creator's newest 50 licenses (03 §7.8). */
export async function listCreatorLicenses(
  creatorId: string,
): Promise<CreatorLicense[]> {
  const rows = await creatorLicenseRows(eq(license.creatorId, creatorId)).limit(
    LIST_LIMIT,
  );
  const now = new Date();
  return rows.map((r) => creatorLicenseOf(r, now));
}

/** One sold license and its renewal chain, as /dashboard/licenses/[licenseId] shows them (05 §6.12 S32; 07 D127). */
export type CreatorLicenseDetail = {
  license: CreatorLicense;
  /** 05 §6.12 callout 3's labels: "Paid social ads", "1 year", "Worldwide". */
  facts: { use: string; term: string; territory: string };
  /** The chain's terms, newest first (05 §6.12 callout 4); the license alone when it has no chain. */
  terms: readonly CreatorLicense[];
  /**
   * The chain's renewal state (its current term's, whichever term was opened) and the service fee a new price would
   * take (env, as proposeRenewalPrice computes it); null for a standard license. Never the buyer's email, a card or a
   * consent (07 D127).
   */
  renewal: { view: RenewalView; feeBps: number } | null;
};

/**
 * License `licenseId` of creator `creatorId`, with its chain's terms and renewal view; null when it is malformed,
 * unknown or another creator's (a 404, never a 403).
 */
export async function getCreatorLicenseDetail(
  creatorId: string,
  licenseId: string,
): Promise<CreatorLicenseDetail | null> {
  if (!isUuid(licenseId)) return null;
  const [row] = await creatorLicenseRows(
    and(eq(license.creatorId, creatorId), eq(license.id, licenseId)),
  );
  if (!row) return null;
  const now = new Date();
  const opened = creatorLicenseOf(row, now);
  const facts = {
    use: rateOptionLabel(row.useKey),
    term: rateOptionLabel(row.termKey),
    territory: territoryLabel(row.territoryKey, row.territoryCode),
  };
  const planId = row.renewalPlanId;
  if (!planId)
    return { license: opened, facts, terms: [opened], renewal: null };
  const [terms, views] = await Promise.all([
    // A chain stays on one video: license_video_idx narrows the read to it.
    creatorLicenseRows(
      and(
        eq(license.creatorId, creatorId),
        eq(license.videoId, row.videoId),
        eq(license.renewalPlanId, planId),
      ),
    ),
    loadRenewalViews(db, [planId], now),
  ]);
  const view = views.get(planId);
  return {
    license: opened,
    facts,
    terms: terms.map((r) => creatorLicenseOf(r, now)),
    renewal: view ? { view, feeBps: env.PLATFORM_FEE_BPS } : null,
  };
}

/** A row as the pages print it, mapped field by field. */
function creatorLicenseOf(r: CreatorLicenseRow, now: Date): CreatorLicense {
  return {
    id: r.id,
    code: r.code,
    status: r.status,
    exclusive: r.exclusive,
    licenseeName: r.licenseeName,
    title: r.title,
    scope: scopeLabel(r),
    issuedAt: r.createdAt.toISOString(),
    startsAt: r.startsAt.toISOString(),
    endsAt: r.endsAt?.toISOString() ?? null,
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
    renewal: chainRenewal(r, now),
  };
}

/** The Renewal cell of a chain's current term (07 D127), from CHAIN_RENEWAL_COLUMNS: its pill and status line; null for any other license. */
export function chainRenewal(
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
