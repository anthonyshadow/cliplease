import "server-only";
import { eq } from "drizzle-orm";
import { createElement, type ReactElement } from "react";
import type { db } from "@/db/client";
import { license, licenseRequest, renewalPlan } from "@/db/schema";
import {
  LicenseApproved,
  type LicenseApprovedProps,
} from "@/emails/license-approved";
import { isOneOf, RENEWABLE_TERM_KEYS } from "@/lib/domain/values";
import { scopeLabel } from "@/lib/licensing/selection";
import { currentRenewalPrice } from "@/lib/renewals/price";
import { renewalSchedule } from "@/lib/renewals/schedule";
import {
  licensePath,
  myLicensePath,
  myLicensesPath,
  renewalTermsPath,
  verifyPath,
} from "@/lib/urls";
import { env } from "../env";
import { revealBuyerToken } from "../tokens/buyer-token";

// The emails a license sends (05 §8; 07 D34): license-approved, to the buyer. The state machine's T5 queues it after
// the license is issued (its subject names the code); the outbox composes it when it is sent, from the request and the
// license as they are then. The amounts, and an exclusive license's end, come from the license's snapshot; a chain's
// auto-renewal, and with it on its agreed price, from its renewal plan.

/** The request and its license, in one read; null before the license exists. */
async function licenseEmailFacts(executor: typeof db, requestId: string) {
  const [facts] = await executor
    .select({
      id: licenseRequest.id,
      buyerEmail: licenseRequest.buyerEmail,
      buyerTokenEnc: licenseRequest.buyerTokenEnc,
      useKey: licenseRequest.useKey,
      termKey: licenseRequest.termKey,
      territoryKey: licenseRequest.territoryKey,
      territoryCode: licenseRequest.territoryCode,
      buyerTimeZone: licenseRequest.buyerTimeZone,
      licenseId: license.id,
      code: license.code,
      snapshot: license.snapshot,
      startsAt: license.startsAt,
      endsAt: license.endsAt,
      // Null without a chain (the left join).
      plan: {
        autoRenew: renewalPlan.autoRenew,
        currency: renewalPlan.currency,
        renewalLicensePriceCents: renewalPlan.renewalLicensePriceCents,
        renewalPlatformFeeCents: renewalPlan.renewalPlatformFeeCents,
        renewalAmountTotalCents: renewalPlan.renewalAmountTotalCents,
      },
    })
    .from(licenseRequest)
    .innerJoin(license, eq(license.licenseRequestId, licenseRequest.id))
    .leftJoin(renewalPlan, eq(renewalPlan.id, license.renewalPlanId))
    .where(eq(licenseRequest.id, requestId));
  return facts ?? null;
}

type LicenseEmailFacts = NonNullable<
  Awaited<ReturnType<typeof licenseEmailFacts>>
>;

/**
 * The chain's part of license-approved (07 D133): none for a standard license; auto-renewal off; or, on, the enrollment
 * block's facts (owner answer Q-223): the plan's agreed price, the term's end as the renewal date, the buyer's zone,
 * whether the price is locked from the start (renewalSchedule's lockAt ≤ startsAt, the complement of the
 * renewal-locked email's rule), and the absolute links.
 */
function renewalOf(f: LicenseEmailFacts): LicenseApprovedProps["renewal"] {
  const { plan, termKey, endsAt } = f;
  if (plan === null) return null;
  if (!plan.autoRenew) return { autoRenew: false };
  if (!isOneOf(RENEWABLE_TERM_KEYS, termKey) || endsAt === null) {
    throw new Error("license-approved: an auto-renewing chain without a term");
  }
  const { lockAt } = renewalSchedule({ startsAt: f.startsAt, endsAt, termKey });
  return {
    autoRenew: true,
    // The plan's agreed price, as /l and My licenses show it (renewal view's agreedPrice).
    price: currentRenewalPrice(plan, null, null),
    termKey,
    endsAt,
    timeZone: f.buyerTimeZone,
    lockedFromStart: lockAt.getTime() <= f.startsAt.getTime(),
    manageUrl: `${env.APP_URL}${myLicensePath(f.licenseId)}`,
    termsUrl: `${env.APP_URL}${renewalTermsPath}`,
  };
}

/**
 * license-approved's recipient and message for request `requestId`, built now; null when it has no license. The /l
 * link carries the request's buyer key (revealBuyerToken throws TokenCipherError when the sealed copy can't be opened).
 */
export async function composeLicenseApprovedEmail(
  executor: typeof db,
  requestId: string,
): Promise<{ to: string; element: ReactElement } | null> {
  const f = await licenseEmailFacts(executor, requestId);
  if (!f) return null;
  const token = revealBuyerToken(f);
  const { snapshot: s } = f;
  return {
    to: f.buyerEmail,
    element: createElement(LicenseApproved, {
      handle: s.creator.handle,
      title: s.video.title,
      scope: scopeLabel(f),
      code: f.code,
      amountTotalCents: s.amounts.amountTotalCents,
      currency: s.amounts.currency,
      url: `${env.APP_URL}${licensePath(token)}`,
      licensesUrl: `${env.APP_URL}${myLicensesPath}`,
      verifyUrl: `${env.APP_URL}${verifyPath(f.code)}`,
      // The record's own end: an exclusive license always has one (I35).
      exclusiveEndsAt: s.exclusive && s.endsAt ? new Date(s.endsAt) : null,
      // The chain the license started at T5, if any (07 D133); keyed on the plan, not on `exclusive`.
      renewal: renewalOf(f),
    }),
  };
}
