import "server-only";
import { and, desc, eq, inArray } from "drizzle-orm";
import { db } from "@/db/client";
import {
  creatorProfile,
  license,
  licenseRequest,
  renewalPlan,
  renewalPriceProposal,
  renewalReservation,
} from "@/db/schema";
import {
  isOneOf,
  RENEWABLE_TERM_KEYS,
  TERM_KEYS,
  type TermKey,
} from "@/lib/domain/values";
import { type RenewalView, renewalDisplayState } from "@/lib/renewals/display";
import {
  isOpenIncrease,
  OPEN_PROPOSAL_STATUSES,
  planRenewalPrice,
  proposalNewPrice,
  proposalOldPrice,
} from "@/lib/renewals/price";
import { renewalSchedule } from "@/lib/renewals/schedule";
import { DAY_MS } from "@/lib/time";
import type { BuyerLicense } from "../licensing/buyer-license";
import { RENEWAL_ROW_BUSY } from "./claim";

// A chain's renewal state as the buyer surfaces read it (02 §5.13, §5.14; 03 §7.6, §7.11; 07 D117, D126, D134, D138):
// the plans by key (with their creators' handles), then their terms, open renewal rows, each plan's latest price proposal
// (the pending increase, a recent decrease, or the declined increase auto-renewal turned off over) and active
// reservations together, each found through the plans' videos so 03 §3.10's video indexes serve it. Only the columns a
// view prints are selected: never renewal_plan.buyer_email or a card field.

type Reader = Pick<typeof db, "select" | "selectDistinctOn">;

type Term = {
  licenseId: string;
  termKey: TermKey;
  exclusive: boolean;
  startsAt: Date;
  endsAt: Date | null;
  revokedAt: Date | null;
};

const iso = (d: Date | null) => d?.toISOString() ?? null;

/** A plan's latest proposal: it is the open one when one is open (a newer proposal supersedes it). */
const PROPOSAL_COLUMNS = {
  id: renewalPriceProposal.id,
  planId: renewalPriceProposal.renewalPlanId,
  currency: renewalPriceProposal.currency,
  status: renewalPriceProposal.status,
  direction: renewalPriceProposal.direction,
  oldLicensePriceCents: renewalPriceProposal.oldLicensePriceCents,
  newLicensePriceCents: renewalPriceProposal.newLicensePriceCents,
  newPlatformFeeCents: renewalPriceProposal.newPlatformFeeCents,
  newAmountTotalCents: renewalPriceProposal.newAmountTotalCents,
  platformFeeBps: renewalPriceProposal.platformFeeBps,
  platformFeeMinCents: renewalPriceProposal.platformFeeMinCents,
  insideLock: renewalPriceProposal.insideLock,
  respondBy: renewalPriceProposal.respondBy,
  appliedAt: renewalPriceProposal.appliedAt,
};

/** A decrease keeps its line on the pages this long after it applied (04 §11.11; Q-237). */
const RECENT_DECREASE_DAYS = 30;

/** The renewal views of plans `planIds`, by plan id; a plan with no term is left out. */
export async function loadRenewalViews(
  q: Reader,
  planIds: readonly string[],
  now: Date,
): Promise<Map<string, RenewalView>> {
  const views = new Map<string, RenewalView>();
  if (planIds.length === 0) return views;
  const plans = await q
    .select({
      id: renewalPlan.id,
      videoId: renewalPlan.videoId,
      currentLicenseId: renewalPlan.currentLicenseId,
      status: renewalPlan.status,
      autoRenew: renewalPlan.autoRenew,
      autoRenewOffReason: renewalPlan.autoRenewOffReason,
      autoRenewChangedAt: renewalPlan.autoRenewChangedAt,
      currency: renewalPlan.currency,
      renewalLicensePriceCents: renewalPlan.renewalLicensePriceCents,
      renewalPlatformFeeCents: renewalPlan.renewalPlatformFeeCents,
      renewalAmountTotalCents: renewalPlan.renewalAmountTotalCents,
      creatorHandle: creatorProfile.handle,
    })
    .from(renewalPlan)
    .innerJoin(creatorProfile, eq(creatorProfile.id, renewalPlan.creatorId))
    .where(inArray(renewalPlan.id, [...new Set(planIds)]));
  if (plans.length === 0) return views;
  const ids = plans.map((p) => p.id);
  const videoIds = [...new Set(plans.map((p) => p.videoId))];
  const [terms, openRows, latest, reservations] = await Promise.all([
    q
      .select({
        planId: license.renewalPlanId,
        licenseId: license.id,
        termKey: licenseRequest.termKey,
        exclusive: license.exclusive,
        startsAt: license.startsAt,
        endsAt: license.endsAt,
        revokedAt: license.revokedAt,
      })
      .from(license)
      .innerJoin(
        licenseRequest,
        eq(licenseRequest.id, license.licenseRequestId),
      )
      .where(
        and(
          inArray(license.videoId, videoIds),
          inArray(license.renewalPlanId, ids),
          // Each chain's current term only: the view follows it (T5, T16 move it).
          inArray(
            license.id,
            plans.map((p) => p.currentLicenseId),
          ),
        ),
      ),
    q
      .select({
        planId: licenseRequest.renewalPlanId,
        origin: licenseRequest.origin,
        renewsLicenseId: licenseRequest.renewsLicenseId,
        currency: licenseRequest.currency,
        licensePriceCents: licenseRequest.licensePriceCents,
        platformFeeCents: licenseRequest.platformFeeCents,
        totalCents: licenseRequest.amountTotalCents,
        renewalBuyerActionAt: licenseRequest.renewalBuyerActionAt,
        renewalNextAttemptAt: licenseRequest.renewalNextAttemptAt,
        renewalLastDeclineCode: licenseRequest.renewalLastDeclineCode,
        // A decline needs no charge in flight and no Checkout open on it (07 D137).
        inFlight: RENEWAL_ROW_BUSY,
      })
      .from(licenseRequest)
      .where(
        and(
          inArray(licenseRequest.videoId, videoIds),
          eq(licenseRequest.status, "renewal_pending"),
          inArray(licenseRequest.renewalPlanId, ids),
        ),
      ),
    q
      .selectDistinctOn([renewalPriceProposal.renewalPlanId], PROPOSAL_COLUMNS)
      .from(renewalPriceProposal)
      .where(inArray(renewalPriceProposal.renewalPlanId, ids))
      .orderBy(
        renewalPriceProposal.renewalPlanId,
        desc(renewalPriceProposal.createdAt),
        desc(renewalPriceProposal.id),
      ),
    q
      .select({
        planId: renewalReservation.renewalPlanId,
        endsAt: renewalReservation.endsAt,
        currency: renewalReservation.currency,
        licensePriceCents: renewalReservation.licensePriceCents,
        platformFeeCents: renewalReservation.platformFeeCents,
        amountTotalCents: renewalReservation.amountTotalCents,
      })
      .from(renewalReservation)
      .where(
        and(
          inArray(renewalReservation.videoId, videoIds),
          eq(renewalReservation.status, "active"),
          inArray(renewalReservation.renewalPlanId, ids),
        ),
      ),
  ]);
  const termOf = new Map(
    terms.flatMap((t) =>
      isOneOf(TERM_KEYS, t.termKey)
        ? [[t.licenseId, { ...t, termKey: t.termKey }] as const]
        : [],
    ),
  );
  // At most one of each per plan: license_request_open_renewal_uidx, the latest proposal and
  // renewal_reservation_video_active_uidx.
  const firstOf = <T extends { planId: string | null }>(rows: readonly T[]) => {
    const byPlan = new Map<string | null, T>();
    for (const row of rows)
      if (!byPlan.has(row.planId)) byPlan.set(row.planId, row);
    return byPlan;
  };
  const openRowOf = firstOf(openRows);
  const latestOf = firstOf(latest);
  const reservationOf = firstOf(reservations);
  for (const plan of plans) {
    // The chain's state follows its current term (T5, T16 move it): after a renewal, the paid upcoming term.
    const term = termOf.get(plan.currentLicenseId);
    if (!term) continue;
    const openRow = openRowOf.get(plan.id) ?? null;
    const last = latestOf.get(plan.id) ?? null;
    const openProposal =
      last && isOneOf(OPEN_PROPOSAL_STATUSES, last.status) ? last : null;
    const reservation = reservationOf.get(plan.id) ?? null;
    // Every applied or notified change is the plan's price (Q-239), a declined increase's included.
    const price = planRenewalPrice(plan);
    const lockAt =
      term.endsAt && isOneOf(RENEWABLE_TERM_KEYS, term.termKey)
        ? renewalSchedule({
            startsAt: term.startsAt,
            endsAt: term.endsAt,
            termKey: term.termKey,
          }).lockAt
        : null;
    views.set(plan.id, {
      planId: plan.id,
      licenseId: term.licenseId,
      displayState: renewalDisplayState(
        {
          term,
          plan: { status: plan.status, autoRenew: plan.autoRenew },
          openRenewal: openRow,
          openProposal,
          reservation,
        },
        now,
      ),
      termKey: term.termKey,
      startsAt: term.startsAt.toISOString(),
      endsAt: iso(term.endsAt),
      renewalDate: iso(term.endsAt),
      lockDate: iso(lockAt),
      autoRenew: plan.autoRenew,
      autoRenewOffReason: plan.autoRenewOffReason,
      autoRenewChangedAt: iso(plan.autoRenewChangedAt),
      agreedPrice: price,
      // During a reservation, what renewing costs is its locked price (07 D122).
      currentPrice: reservation
        ? {
            currency: reservation.currency,
            licensePriceCents: reservation.licensePriceCents,
            platformFeeCents: reservation.platformFeeCents,
            totalCents: reservation.amountTotalCents,
          }
        : price,
      lockedPrice:
        openRow?.origin === "auto_renewal" &&
        openRow.renewsLicenseId === term.licenseId
          ? {
              currency: openRow.currency,
              licensePriceCents: openRow.licensePriceCents,
              platformFeeCents: openRow.platformFeeCents,
              totalCents: openRow.totalCents,
            }
          : null,
      // An open increase is the plan's price already (Q-239); respondBy is the renewal it applies to.
      pendingChange:
        openProposal && isOpenIncrease(openProposal)
          ? { newPrice: price, respondBy: iso(openProposal.respondBy) }
          : null,
      proposal:
        openProposal?.status === "pending" &&
        openProposal.direction === "increase" &&
        openProposal.respondBy
          ? {
              id: openProposal.id,
              newPrice: proposalNewPrice(openProposal),
              oldPrice: proposalOldPrice(openProposal),
              appliesOn: openProposal.respondBy.toISOString(),
              extended: openProposal.insideLock,
              declinableNow:
                plan.status === "active" &&
                plan.autoRenew &&
                !(openRow?.inFlight ?? false),
            }
          : null,
      recentDecrease:
        last?.direction === "decrease" &&
        (last.status === "scheduled" ||
          (last.status === "applied" &&
            last.appliedAt !== null &&
            now.getTime() - last.appliedAt.getTime() <
              RECENT_DECREASE_DAYS * DAY_MS))
          ? {
              newPrice: proposalNewPrice(last),
              fromNextTerm: last.status === "scheduled",
            }
          : null,
      reservationEndsAt: iso(reservation?.endsAt ?? null),
      revokedAt: iso(term.revokedAt),
      renewalLastDeclineCode: openRow?.renewalLastDeclineCode ?? null,
      renewalNextAttemptAt: iso(openRow?.renewalNextAttemptAt ?? null),
      creatorHandle: plan.creatorHandle,
    });
  }
  return views;
}

/**
 * The view of a license with no chain (07 D133): a standard license (and, in pre-0005 dev data only, a plan-less
 * exclusive one, Q-217): «Doesn't renew» while it runs or has no end, «Ended» after.
 */
export function nonRenewableView(
  term: Term & { creatorHandle: string },
  now: Date,
): RenewalView {
  return {
    planId: null,
    licenseId: term.licenseId,
    displayState: renewalDisplayState(
      {
        term,
        plan: null,
        openRenewal: null,
        openProposal: null,
        reservation: null,
      },
      now,
    ),
    termKey: term.termKey,
    startsAt: term.startsAt.toISOString(),
    endsAt: iso(term.endsAt),
    renewalDate: null,
    lockDate: null,
    autoRenew: false,
    autoRenewOffReason: null,
    autoRenewChangedAt: null,
    agreedPrice: null,
    currentPrice: null,
    lockedPrice: null,
    pendingChange: null,
    reservationEndsAt: null,
    revokedAt: iso(term.revokedAt),
    renewalLastDeclineCode: null,
    renewalNextAttemptAt: null,
    proposal: null,
    recentDecrease: null,
    creatorHandle: term.creatorHandle,
  };
}

/**
 * The renewal view of a buyer's license (/licenses/[licenseId], /l): its chain's, or nonRenewableView's for a license
 * with no chain. A request term key that isn't a term throws.
 */
export async function licenseRenewalView(
  { license: l, request }: BuyerLicense,
  now: Date,
): Promise<RenewalView> {
  const { termKey } = request;
  if (!isOneOf(TERM_KEYS, termKey)) {
    throw new Error("licenseRenewalView: the request's term key");
  }
  const chain = l.renewalPlanId
    ? (await loadRenewalViews(db, [l.renewalPlanId], now)).get(l.renewalPlanId)
    : undefined;
  return (
    chain ??
    nonRenewableView(
      {
        licenseId: l.id,
        termKey,
        exclusive: l.exclusive,
        startsAt: l.startsAt,
        endsAt: l.endsAt,
        revokedAt: l.revokedAt,
        creatorHandle: l.snapshot.creator.handle,
      },
      now,
    )
  );
}
