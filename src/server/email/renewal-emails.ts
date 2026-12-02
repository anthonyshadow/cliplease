import "server-only";
import { and, eq } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { createElement, type ReactElement } from "react";
import type { db } from "@/db/client";
import {
  creatorProfile,
  license,
  licenseRequest,
  renewalConsent,
  renewalPlan,
  renewalPriceProposal,
  renewalReservation,
} from "@/db/schema";
import {
  type AutoRenewChange,
  AutoRenewChanged,
} from "@/emails/auto-renew-changed";
import { RenewalLocked } from "@/emails/renewal-locked";
import { RenewalPaymentFailed } from "@/emails/renewal-payment-failed";
import { RenewalPriceDecreased } from "@/emails/renewal-price-decreased";
import {
  type PriceChangeEmailFacts,
  RenewalPriceProposed,
} from "@/emails/renewal-price-proposed";
import { RenewalPriceResponse } from "@/emails/renewal-price-response";
import { RenewalReminder } from "@/emails/renewal-reminder";
import { RenewalReservation } from "@/emails/renewal-reservation";
import { RenewalSucceeded } from "@/emails/renewal-succeeded";
import { isOneOf, RENEWABLE_TERM_KEYS } from "@/lib/domain/values";
import {
  formatEmailDateTime,
  formatLicenseDate,
  formatMoney,
  formatPostDate,
} from "@/lib/format";
import { computeEndsAt } from "@/lib/licensing/ends-at";
import { rateOptionLabel } from "@/lib/licensing/options";
import { paymentFailureVariant } from "@/lib/renewals/charge-rules";
import { renewalIntervalLabel } from "@/lib/renewals/display";
import { RENEWAL_OPT_IN_COPY } from "@/lib/renewals/opt-in";
import { proposalNewPrice, proposalOldPrice } from "@/lib/renewals/price";
import { renewalSchedule } from "@/lib/renewals/schedule";
import { licensePath } from "@/lib/urls";
import { isUuid } from "@/lib/validation/uuid";
import { env } from "../env";
import { loadRenewalFacts } from "../renewals/facts";
import { revealBuyerToken } from "../tokens/buyer-token";

// The renewal emails P22d–P22f send (07 D123): composed by the outbox when they are sent, from the chain as it is then. A
// notice whose term is no longer current composes nothing (the sender records it as entity_missing).

/** A renewal row's code and the RenewalFacts of the term it renews; null when there is none. */
async function renewedTermFacts(executor: typeof db, renewalRequestId: string) {
  const [row] = await executor
    .select({
      renewsLicenseId: licenseRequest.renewsLicenseId,
      code: licenseRequest.renewalLastDeclineCode,
    })
    .from(licenseRequest)
    .where(eq(licenseRequest.id, renewalRequestId));
  if (!row?.renewsLicenseId) return null;
  const facts = await loadRenewalFacts(executor, row.renewsLicenseId);
  return facts && { code: row.code, ...facts };
}

/** renewal-locked: its entity is the renewal row; the facts are those of the term it renews. */
export async function composeRenewalLockedEmail(
  executor: typeof db,
  renewalRequestId: string,
): Promise<{ to: string; element: ReactElement } | null> {
  const found = await renewedTermFacts(executor, renewalRequestId);
  return (
    found && {
      to: found.recipientEmail,
      element: createElement(RenewalLocked, { data: found.data }),
    }
  );
}

/** renewal-reminder: its entity is the term; the mode is the chain's at send time. */
export async function composeRenewalReminderEmail(
  executor: typeof db,
  licenseId: string,
): Promise<{ to: string; element: ReactElement } | null> {
  const facts = await loadRenewalFacts(executor, licenseId);
  return (
    facts && {
      to: facts.recipientEmail,
      element: createElement(RenewalReminder, {
        data: facts.data,
        mode: facts.mode,
      }),
    }
  );
}

/**
 * renewal-succeeded (07 D123): its entity is the paid renewal row. The receipt states the row's amounts and the new
 * term (the row's license), with the new term's `/l` link (the row's own key, revealBuyerToken: TokenCipherError when
 * it can't be opened); its RenewalFacts are the new term's, the next renewal.
 */
export async function composeRenewalSucceededEmail(
  executor: typeof db,
  renewalRequestId: string,
): Promise<{ to: string; element: ReactElement } | null> {
  const [row] = await executor
    .select({
      id: licenseRequest.id,
      buyerTokenEnc: licenseRequest.buyerTokenEnc,
      termKey: licenseRequest.termKey,
      currency: licenseRequest.currency,
      licensePriceCents: licenseRequest.licensePriceCents,
      platformFeeCents: licenseRequest.platformFeeCents,
      totalCents: licenseRequest.amountTotalCents,
      licenseId: license.id,
      code: license.code,
      startsAt: license.startsAt,
      endsAt: license.endsAt,
    })
    .from(licenseRequest)
    .innerJoin(license, eq(license.licenseRequestId, licenseRequest.id))
    .where(eq(licenseRequest.id, renewalRequestId));
  if (!row?.endsAt || !isOneOf(RENEWABLE_TERM_KEYS, row.termKey)) return null;
  const next = await loadRenewalFacts(executor, row.licenseId);
  if (!next) return null;
  const { lockedFromStart } = renewalSchedule({
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    termKey: row.termKey,
  });
  const nextPrice = next.data.facts.renewalPrice;
  return {
    to: next.recipientEmail,
    element: createElement(RenewalSucceeded, {
      receipt: {
        code: row.code,
        paid: {
          currency: row.currency,
          licensePriceCents: row.licensePriceCents,
          platformFeeCents: row.platformFeeCents,
          totalCents: row.totalCents,
        },
        startsAt: formatLicenseDate(row.startsAt),
        endsAt: formatLicenseDate(row.endsAt),
        endDay: formatPostDate(row.endsAt),
        lockLine: lockedFromStart
          ? RENEWAL_OPT_IN_COPY.lockedFor(
              next.data.facts.date,
              formatMoney(nextPrice.totalCents, nextPrice.currency),
            )
          : null,
        url: `${env.APP_URL}${licensePath(revealBuyerToken(row))}`,
      },
      next: next.data,
    }),
  };
}

/** renewal-payment-failed: its entity is the renewal row; its variant by what the row recorded, at send time. */
export async function composeRenewalPaymentFailedEmail(
  executor: typeof db,
  renewalRequestId: string,
): Promise<{ to: string; element: ReactElement } | null> {
  const found = await renewedTermFacts(executor, renewalRequestId);
  return (
    found && {
      to: found.recipientEmail,
      element: createElement(RenewalPaymentFailed, {
        data: found.data,
        variant: paymentFailureVariant(found.code),
      }),
    }
  );
}

const currentTerm = alias(license, "current_term");
const currentRequest = alias(licenseRequest, "current_request");

/** The price emails, each composed from its proposal (owner answers Q-239, Q-240; 05 §8). */
export type RenewalPriceTemplate =
  | "renewal-price-proposed"
  | "renewal-price-decreased"
  | "renewal-price-response";

/**
 * A price email: its entity is the proposal, read with its plan's current term (the renewal date, the RenewalFacts as
 * My licenses states them now) and the creator's handle. Nothing when the proposal is gone or was superseded (a newer
 * price has its own email), or the chain has no current renewable term.
 * - renewal-price-proposed: a notice when it gave notice (`window_starts_at` set), with the extension paragraph when it
 *   moved the renewal (inside the 45-day lock); informational when auto-renewal was off.
 * - renewal-price-decreased: from the renewal date (auto-renewal on, before the lock), from the term after the locked
 *   renewal (`scheduled`), or if the buyer renews (auto-renewal off).
 * - renewal-price-response: the declined price.
 */
export async function composeRenewalPriceEmail(
  executor: typeof db,
  template: RenewalPriceTemplate,
  proposalId: string,
): Promise<{ to: string; element: ReactElement } | null> {
  const [row] = await executor
    .select({
      status: renewalPriceProposal.status,
      currency: renewalPriceProposal.currency,
      oldLicensePriceCents: renewalPriceProposal.oldLicensePriceCents,
      newLicensePriceCents: renewalPriceProposal.newLicensePriceCents,
      newPlatformFeeCents: renewalPriceProposal.newPlatformFeeCents,
      newAmountTotalCents: renewalPriceProposal.newAmountTotalCents,
      platformFeeBps: renewalPriceProposal.platformFeeBps,
      platformFeeMinCents: renewalPriceProposal.platformFeeMinCents,
      insideLock: renewalPriceProposal.insideLock,
      windowStartsAt: renewalPriceProposal.windowStartsAt,
      currentLicenseId: renewalPlan.currentLicenseId,
      autoRenew: renewalPlan.autoRenew,
      handle: creatorProfile.handle,
      termKey: currentRequest.termKey,
      endsAt: currentTerm.endsAt,
      timeZone: currentRequest.buyerTimeZone,
    })
    .from(renewalPriceProposal)
    .innerJoin(
      renewalPlan,
      eq(renewalPlan.id, renewalPriceProposal.renewalPlanId),
    )
    .innerJoin(creatorProfile, eq(creatorProfile.id, renewalPlan.creatorId))
    .innerJoin(currentTerm, eq(currentTerm.id, renewalPlan.currentLicenseId))
    .innerJoin(
      currentRequest,
      eq(currentRequest.id, currentTerm.licenseRequestId),
    )
    .where(eq(renewalPriceProposal.id, proposalId));
  if (
    !row?.endsAt ||
    row.status === "superseded" ||
    !isOneOf(RENEWABLE_TERM_KEYS, row.termKey)
  ) {
    return null;
  }
  const facts = await loadRenewalFacts(executor, row.currentLicenseId);
  if (!facts) return null;
  const { data } = facts;
  const change: PriceChangeEmailFacts = {
    handle: row.handle,
    newPrice: proposalNewPrice(row),
    oldPrice: proposalOldPrice(row),
    interval: renewalIntervalLabel(row.termKey),
  };
  const to = facts.recipientEmail;
  switch (template) {
    case "renewal-price-proposed":
      return {
        to,
        element: createElement(RenewalPriceProposed, {
          data,
          variant:
            row.windowStartsAt === null
              ? "informational"
              : row.insideLock
                ? "extension"
                : "notice",
          change,
        }),
      };
    case "renewal-price-decreased": {
      const nextTermStart =
        row.status === "scheduled"
          ? computeEndsAt(row.endsAt, row.termKey)
          : null;
      return {
        to,
        element: createElement(RenewalPriceDecreased, {
          data,
          applies: nextTermStart
            ? "from_next_term"
            : row.autoRenew
              ? "next_renewal"
              : "if_you_renew",
          change,
          nextTermStart:
            nextTermStart && formatEmailDateTime(nextTermStart, row.timeZone),
        }),
      };
    }
    case "renewal-price-response":
      return {
        to,
        element: createElement(RenewalPriceResponse, {
          data,
          declined: change.newPrice,
          handle: change.handle,
        }),
      };
  }
}

const AUTO_RENEW_CHANGE_KINDS = [
  "off",
  "on",
  "system",
] as const satisfies readonly AutoRenewChange["kind"][];

/**
 * auto-renew-changed's idempotency key (05 §8): the plan, what changed and its source: the `auto_renew_off` consent of
 * the buyer's turn-off (`off`), the `auto_renew_on` consent of the renewal that turned it on (`on`), or the term's
 * request for the system's turn-off (`system`).
 */
export const autoRenewChangedKey = (
  planId: string,
  kind: AutoRenewChange["kind"],
  sourceId: string,
) => `auto-renew-changed/${planId}/${kind}/${sourceId}`;

/**
 * auto-renew-changed (05 §8; 07 D121, D127): its entity is the plan and its key says what changed
 * (autoRenewChangedKey); the system's reason is the plan's. RenewalFacts are the chain's current term's, at send time.
 */
export async function composeAutoRenewChangedEmail(
  executor: typeof db,
  planId: string,
  idempotencyKey: string,
): Promise<{ to: string; element: ReactElement } | null> {
  const [, , kind = "", sourceId = ""] = idempotencyKey.split("/");
  if (!isOneOf(AUTO_RENEW_CHANGE_KINDS, kind)) return null;
  const [plan] = await executor
    .select({
      currentLicenseId: renewalPlan.currentLicenseId,
      offReason: renewalPlan.autoRenewOffReason,
    })
    .from(renewalPlan)
    .where(eq(renewalPlan.id, planId));
  if (!plan) return null;
  const [facts, [consent]] = await Promise.all([
    loadRenewalFacts(executor, plan.currentLicenseId),
    kind === "off" && isUuid(sourceId)
      ? executor
          .select({ createdAt: renewalConsent.createdAt })
          .from(renewalConsent)
          .where(
            and(
              eq(renewalConsent.id, sourceId),
              eq(renewalConsent.renewalPlanId, planId),
            ),
          )
      : Promise.resolve([]),
  ]);
  if (!facts || !isOneOf(RENEWABLE_TERM_KEYS, facts.termKey)) return null;
  let change: AutoRenewChange;
  switch (kind) {
    case "off":
      if (!consent) return null;
      change = {
        kind,
        handle: facts.handle,
        changedOn: formatPostDate(consent.createdAt),
      };
      break;
    case "on":
      change = { kind, interval: renewalIntervalLabel(facts.termKey) };
      break;
    case "system":
      change = {
        kind,
        reason:
          plan.offReason === "license_revoked"
            ? "license_revoked"
            : "video_unavailable",
      };
      break;
  }
  return {
    to: facts.recipientEmail,
    element: createElement(AutoRenewChanged, { data: facts.data, change }),
  };
}

/**
 * renewal-reservation-started and -reminder (05 §8; 07 D122): their entity is the reservation, read with its plan's
 * current term (the ended one); nothing once it was converted, expired or canceled.
 */
export async function composeReservationEmail(
  executor: typeof db,
  template: "renewal-reservation-started" | "renewal-reservation-reminder",
  reservationId: string,
): Promise<{ to: string; element: ReactElement } | null> {
  const [row] = await executor
    .select({
      status: renewalReservation.status,
      endsAt: renewalReservation.endsAt,
      currentLicenseId: renewalPlan.currentLicenseId,
    })
    .from(renewalReservation)
    .innerJoin(
      renewalPlan,
      eq(renewalPlan.id, renewalReservation.renewalPlanId),
    )
    .where(eq(renewalReservation.id, reservationId));
  if (row?.status !== "active") return null;
  const facts = await loadRenewalFacts(executor, row.currentLicenseId);
  if (!facts) return null;
  return {
    to: facts.recipientEmail,
    element: createElement(RenewalReservation, {
      data: facts.data,
      endDay: formatPostDate(row.endsAt),
      email:
        template === "renewal-reservation-started"
          ? { kind: "started" }
          : {
              kind: "reminder",
              handle: facts.handle,
              term: rateOptionLabel(facts.termKey),
            },
    }),
  };
}
