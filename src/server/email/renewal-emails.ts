import "server-only";
import { eq } from "drizzle-orm";
import { createElement, type ReactElement } from "react";
import type { db } from "@/db/client";
import { license, licenseRequest } from "@/db/schema";
import { RenewalLocked } from "@/emails/renewal-locked";
import { RenewalPaymentFailed } from "@/emails/renewal-payment-failed";
import { RenewalReminder } from "@/emails/renewal-reminder";
import { RenewalSucceeded } from "@/emails/renewal-succeeded";
import { isOneOf, RENEWABLE_TERM_KEYS } from "@/lib/domain/values";
import { formatLicenseDate, formatMoney, formatPostDate } from "@/lib/format";
import { paymentFailureVariant } from "@/lib/renewals/charge-rules";
import { RENEWAL_OPT_IN_COPY } from "@/lib/renewals/opt-in";
import { renewalSchedule } from "@/lib/renewals/schedule";
import { licensePath } from "@/lib/urls";
import { env } from "../env";
import { loadRenewalFacts } from "../renewals/facts";
import { revealBuyerToken } from "../tokens/buyer-token";

// The renewal emails P22d sends (07 D123): composed by the outbox when they are sent, from the chain as it is then. A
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
