import "server-only";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import {
  creatorProfile,
  license,
  licenseRequest,
  renewalConsent,
  video,
} from "@/db/schema";
import {
  type Currency,
  isOneOf,
  type LicenseRequestStatus,
  RENEWABLE_TERM_KEYS,
} from "@/lib/domain/values";
import { licenseLineLabel, scopeLabel } from "@/lib/licensing/selection";
import { buildRenewalConsentLine } from "@/lib/renewals/opt-in";
import { myLicensePath, requestStatusPath, videoUrl } from "@/lib/urls";
import { isUuid } from "@/lib/validation/uuid";
import { appHost, type Env, env, isDevAppEnv } from "../env";
import { revealBuyerToken } from "../tokens/buyer-token";
import type { PaymentsEvent } from "./driver";
import { onWebhookEvent } from "./events";

// The dev fake checkout, /dev/fake-checkout/[requestId] (05 §10 S28; 02 §6.1; 07 D35): the fake driver's checkout URL.
// It answers only with PAYMENTS_DRIVER=fake and APP_ENV development or test (07 D51), never by NODE_ENV: e2e runs
// `next build && next start`. Stripe keeps a session's success and cancel URLs, which carry the buyer's key; the
// stateless fake driver can't, so this module rebuilds them from the row's sealed copy (owner answer Q-118 a). The page
// and its actions reach a request only through openFakeCheckout, behind the guard. Pay and Let it expire send the events
// Stripe would, through the webhook's own path (07 D35). A renewal row's recovery Checkout (P22e) has no hold and returns
// to the buyer's /licenses/<renewed term>, which Stripe's success and cancel URLs name with no key.

/** The fake checkout serves only the fake driver in development and test. */
export function isFakeCheckoutEnabled(
  e: Pick<Env, "APP_ENV" | "PAYMENTS_DRIVER">,
): boolean {
  return e.PAYMENTS_DRIVER === "fake" && isDevAppEnv(e.APP_ENV);
}

/** What the page shows: the request's own snapshot, never a new quote. */
export type FakeCheckout = {
  id: string;
  status: LicenseRequestStatus;
  /** The session the request stored: `cs_fake_<id>` (a renewal's `cs_fake_<id>_r<attempt>`). */
  sessionId: string;
  /** Whether Pay still does something: a checkout row in checkout_pending, a renewal row waiting for its payment. */
  open: boolean;
  /** A renewal row's recovery Checkout (P22e): the renewed term's code; null for a license checkout. */
  renewal: { renewedCode: string } | null;
  title: string;
  scope: string;
  exclusive: boolean;
  /** 07 D113's line item: what an exclusive request shows in place of `scope`. */
  label: string;
  currency: Currency;
  licensePriceCents: number;
  platformFeeCents: number;
  amountTotalCents: number;
  /** The opt-in's submit line under the total (07 D142), from the request's auto_renew_on consent; null without one. */
  renewalConsentLine: string | null;
  /** The unpaid hold's end (owner answer Q-170), its session's end, and the database's clock for the page's countdown. */
  holdUntil: Date;
  sessionEndsAt: Date;
  now: Date;
  /** The video's license page. */
  licensePath: string;
  /**
   * Where Stripe would return the buyer, plus `extra`: the /r link (only for redirect(): never shown or logged), or a
   * renewal's /licenses/<renewed term>.
   */
  returnPath: (extra?: Readonly<Record<string, string>>) => string;
};

/**
 * The request behind a fake checkout URL, or null for a 404: the guard is off, the id unknown, or the request has no
 * session (createCheckout threw, so its URL was never handed out). Throws TokenCipherError for a row sealed under
 * another TOKEN_ENCRYPTION_KEY.
 */
export async function openFakeCheckout(
  requestId: string,
): Promise<FakeCheckout | null> {
  if (!isFakeCheckoutEnabled(env) || !isUuid(requestId)) return null;
  const [row] = await db
    .select({
      id: licenseRequest.id,
      status: licenseRequest.status,
      origin: licenseRequest.origin,
      renewsLicenseId: licenseRequest.renewsLicenseId,
      renewedCode: license.code,
      buyerTokenEnc: licenseRequest.buyerTokenEnc,
      sessionId: licenseRequest.stripeCheckoutSessionId,
      useKey: licenseRequest.useKey,
      termKey: licenseRequest.termKey,
      territoryKey: licenseRequest.territoryKey,
      territoryCode: licenseRequest.territoryCode,
      exclusive: licenseRequest.exclusive,
      currency: licenseRequest.currency,
      licensePriceCents: licenseRequest.licensePriceCents,
      platformFeeCents: licenseRequest.platformFeeCents,
      amountTotalCents: licenseRequest.amountTotalCents,
      holdUntil: licenseRequest.checkoutHoldUntil,
      sessionEndsAt: licenseRequest.checkoutExpiresAt,
      now: sql<Date>`now()`.mapWith(licenseRequest.checkoutExpiresAt),
      title: video.title,
      slug: video.slug,
      handle: creatorProfile.handle,
      shownTotalCents: renewalConsent.shownAmountTotalCents,
      shownRenewalDate: renewalConsent.shownRenewalDate,
    })
    .from(licenseRequest)
    .innerJoin(video, eq(video.id, licenseRequest.videoId))
    .innerJoin(creatorProfile, eq(creatorProfile.id, video.creatorId))
    .leftJoin(license, eq(license.id, licenseRequest.renewsLicenseId))
    .leftJoin(
      renewalConsent,
      and(
        eq(renewalConsent.licenseRequestId, licenseRequest.id),
        eq(renewalConsent.kind, "auto_renew_on"),
      ),
    )
    .where(eq(licenseRequest.id, requestId));
  if (!row?.sessionId) return null;
  const scope = scopeLabel(row);
  const renewal =
    row.origin !== "checkout" && row.renewsLicenseId && row.renewedCode
      ? { renewedCode: row.renewedCode, licenseId: row.renewsLicenseId }
      : null;
  const returnPath = renewal
    ? renewalReturnPath(renewal.licenseId)
    : requestReturnPath(row.id, revealBuyerToken(row));
  return {
    id: row.id,
    status: row.status,
    sessionId: row.sessionId,
    open: row.status === (renewal ? "renewal_pending" : "checkout_pending"),
    renewal: renewal && { renewedCode: renewal.renewedCode },
    title: row.title,
    scope,
    exclusive: row.exclusive,
    label: licenseLineLabel({
      title: row.title,
      scopeLabel: scope,
      exclusive: row.exclusive,
    }),
    currency: row.currency,
    licensePriceCents: row.licensePriceCents,
    platformFeeCents: row.platformFeeCents,
    amountTotalCents: row.amountTotalCents,
    renewalConsentLine:
      row.shownTotalCents !== null &&
      row.shownRenewalDate !== null &&
      isOneOf(RENEWABLE_TERM_KEYS, row.termKey)
        ? buildRenewalConsentLine({
            totalCents: row.shownTotalCents,
            currency: row.currency,
            renewalDate: row.shownRenewalDate,
            termKey: row.termKey,
            appHost: appHost(),
          })
        : null,
    holdUntil: row.holdUntil,
    sessionEndsAt: row.sessionEndsAt,
    now: row.now,
    licensePath: videoUrl(row.handle, row.slug),
    returnPath,
  };
}

type ReturnPath = FakeCheckout["returnPath"];

/** A license checkout returns to the buyer's /r link (Stripe's success_url and cancel_url carry the key). */
const requestReturnPath =
  (requestId: string, token: string): ReturnPath =>
  (extra) =>
    requestStatusPath(requestId, token, extra);

/** A renewal's recovery Checkout returns to the signed-in buyer's /licenses/<renewed term>. */
const renewalReturnPath =
  (licenseId: string): ReturnPath =>
  (extra) => {
    const query = new URLSearchParams(extra).toString();
    return query
      ? `${myLicensePath(licenseId)}?${query}`
      : myLicensePath(licenseId);
  };

/** A new fake event's id and origin: test mode, from this app. */
export const fakeEventBase = () => ({
  id: `evt_fake_${randomUUID()}`,
  livemode: false,
  appUrl: env.APP_URL,
});

/** Pay: the buyer paid, so Stripe reports the session completed (02 §5.8), from the request's own account. */
export async function payFakeCheckout(checkout: FakeCheckout): Promise<void> {
  const event: PaymentsEvent = {
    ...fakeEventBase(),
    type: "checkout.session.completed",
    sessionId: checkout.sessionId,
    requestId: checkout.id,
    paymentIntentId: `pi_fake_${checkout.id}`,
  };
  await onWebhookEvent(event, checkout.currency);
}

/** Let it expire: the session ended unpaid (02 §5.8). */
export async function expireFakeCheckout(
  checkout: FakeCheckout,
): Promise<void> {
  const event: PaymentsEvent = {
    ...fakeEventBase(),
    type: "checkout.session.expired",
    sessionId: checkout.sessionId,
    requestId: checkout.id,
  };
  await onWebhookEvent(event, checkout.currency);
}
