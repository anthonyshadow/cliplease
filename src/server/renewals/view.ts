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
  currentRenewalPrice,
  INCREASE_OFF_REASONS,
  isOpenIncrease,
  OPEN_PROPOSAL_STATUSES,
} from "@/lib/renewals/price";
import { renewalSchedule } from "@/lib/renewals/schedule";
import type { BuyerLicense } from "../licensing/buyer-license";

// A chain's renewal state as the buyer surfaces read it (02 §5.13, §5.14; 03 §7.6, §7.11; 07 D117, D126, D134, D138):
// the plans by key (with their creators' handles), then their terms, open renewal rows, open proposals and active
// reservations together, each found through the plans' videos so 03 §3.10's video indexes serve it, and a plan's
// declined increases only when its auto-renewal turned off over one. Only the columns a view prints are selected: never
// renewal_plan.buyer_email or a card field.

type Reader = Pick<typeof db, "select">;

type Term = {
  licenseId: string;
  termKey: TermKey;
  exclusive: boolean;
  startsAt: Date;
  endsAt: Date | null;
  revokedAt: Date | null;
};

const iso = (d: Date | null) => d?.toISOString() ?? null;

const PROPOSAL_COLUMNS = {
  planId: renewalPriceProposal.renewalPlanId,
  status: renewalPriceProposal.status,
  direction: renewalPriceProposal.direction,
  newLicensePriceCents: renewalPriceProposal.newLicensePriceCents,
  newPlatformFeeCents: renewalPriceProposal.newPlatformFeeCents,
  newAmountTotalCents: renewalPriceProposal.newAmountTotalCents,
  respondBy: renewalPriceProposal.respondBy,
};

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
  const declinedFor = plans
    .filter(
      (p) =>
        p.autoRenewOffReason !== null &&
        INCREASE_OFF_REASONS.includes(p.autoRenewOffReason),
    )
    .map((p) => p.id);
  const [terms, openRows, open, declined, reservations] = await Promise.all([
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
      .select(PROPOSAL_COLUMNS)
      .from(renewalPriceProposal)
      .where(
        and(
          inArray(renewalPriceProposal.renewalPlanId, ids),
          inArray(renewalPriceProposal.status, [...OPEN_PROPOSAL_STATUSES]),
        ),
      ),
    declinedFor.length === 0
      ? []
      : q
          .select(PROPOSAL_COLUMNS)
          .from(renewalPriceProposal)
          .where(
            and(
              inArray(renewalPriceProposal.renewalPlanId, declinedFor),
              eq(renewalPriceProposal.status, "declined"),
              eq(renewalPriceProposal.direction, "increase"),
            ),
          )
          .orderBy(desc(renewalPriceProposal.createdAt)),
    q
      .select({
        planId: renewalReservation.renewalPlanId,
        endsAt: renewalReservation.endsAt,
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
  // At most one of each per plan: license_request_open_renewal_uidx, renewal_price_proposal_open_uidx and
  // renewal_reservation_video_active_uidx. The declined increases come newest first.
  const firstOf = <T extends { planId: string | null }>(rows: readonly T[]) => {
    const byPlan = new Map<string | null, T>();
    for (const row of rows)
      if (!byPlan.has(row.planId)) byPlan.set(row.planId, row);
    return byPlan;
  };
  const openRowOf = firstOf(openRows);
  const openOf = firstOf(open);
  const declinedOf = firstOf(declined);
  const reservationOf = firstOf(reservations);
  for (const plan of plans) {
    // The chain's state follows its current term (T5, T16 move it): after a renewal, the paid upcoming term.
    const term = termOf.get(plan.currentLicenseId);
    if (!term) continue;
    const openRow = openRowOf.get(plan.id) ?? null;
    const openProposal = openOf.get(plan.id) ?? null;
    const reservation = reservationOf.get(plan.id) ?? null;
    const currentPrice = currentRenewalPrice(
      plan,
      openProposal?.direction === "increase"
        ? openProposal
        : (declinedOf.get(plan.id) ?? null),
      plan.autoRenewOffReason,
    );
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
      agreedPrice: currentRenewalPrice(plan, null, null),
      currentPrice,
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
      // An open increase is what currentRenewalPrice offers (07 D138).
      pendingChange:
        openProposal && isOpenIncrease(openProposal)
          ? { newPrice: currentPrice, respondBy: iso(openProposal.respondBy) }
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
