import "server-only";
import { randomUUID } from "node:crypto";
import type {
  LicenseRequest,
  NewLicenseRequest,
  RenewalConsent,
  RenewalPlan,
} from "@/db/schema/types";
import { renewalChargeSlot } from "@/lib/renewals/schedule";

// The renewal row a chain's next term is paid through (03 §3.7.2 "How a renewal row fills license_request's NOT NULL
// columns"; 07 D116, D133, D134).

/**
 * An `auto_renewal` row for `term` (its plan's current term): the scope, licensee and zone of the term's own request,
 * its term length (07 D133), the plan's agreed price, currency, email and Customer read under the plan lock (the locked
 * price, I37), `renewal_due_at = renewal_next_attempt_at = renewalChargeSlot(ends_at)` (07 D134), and the deadline
 * `ends_at` as `expires_at`, `checkout_expires_at` and `checkout_hold_until` (NOT NULL since P19f). A fresh buyer token
 * and submission id; the terms accepted with the consent, by no IP or user agent (a server action). P22g overrides the
 * origin, the deadline and the evidence for a `manual_renewal` row.
 */
export function renewalRequestValues(i: {
  id: string;
  token: { hash: string; enc: string };
  previousRequest: LicenseRequest;
  plan: RenewalPlan;
  /** The renewed term, which always ends (an exclusive term, I35). */
  term: { id: string; endsAt: Date };
  consent: Pick<RenewalConsent, "createdAt">;
}): NewLicenseRequest {
  const { previousRequest: prev, plan, term } = i;
  const slot = renewalChargeSlot(term.endsAt);
  return {
    id: i.id,
    videoId: prev.videoId,
    creatorId: prev.creatorId,
    status: "renewal_pending",
    origin: "auto_renewal",
    renewalPlanId: plan.id,
    renewsLicenseId: term.id,
    licenseeName: prev.licenseeName,
    contactName: prev.contactName,
    intendedUse: prev.intendedUse,
    buyerEmail: plan.buyerEmail,
    buyerTimeZone: prev.buyerTimeZone,
    buyerTokenHash: i.token.hash,
    buyerTokenEnc: i.token.enc,
    useKey: prev.useKey,
    termKey: prev.termKey,
    territoryKey: prev.territoryKey,
    territoryCode: prev.territoryCode,
    exclusive: true,
    exclusiveMultiplierBps: prev.exclusiveMultiplierBps,
    basePriceCents: prev.basePriceCents,
    useMultiplierBps: prev.useMultiplierBps,
    termMultiplierBps: prev.termMultiplierBps,
    territoryMultiplierBps: prev.territoryMultiplierBps,
    currency: plan.currency,
    licensePriceCents: plan.renewalLicensePriceCents,
    platformFeeCents: plan.renewalPlatformFeeCents,
    amountTotalCents: plan.renewalAmountTotalCents,
    platformFeeBps: plan.renewalPlatformFeeBps,
    platformFeeMinCents: plan.renewalPlatformFeeMinCents,
    stripeCustomerId: plan.stripeCustomerId,
    autoApprove: false,
    autoRenewOptIn: false,
    approvalWindowHours: prev.approvalWindowHours,
    renewalDueAt: slot,
    renewalNextAttemptAt: slot,
    expiresAt: term.endsAt,
    checkoutExpiresAt: term.endsAt,
    checkoutHoldUntil: term.endsAt,
    checkoutSubmissionId: randomUUID(),
    termsVersion: prev.termsVersion,
    termsAcceptedAt: i.consent.createdAt,
    termsAcceptedIp: null,
    termsAcceptedUserAgent: null,
  };
}
