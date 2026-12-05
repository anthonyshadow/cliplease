import "server-only";
import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { db, type Tx } from "@/db/client";
import { creatorProfile, licenseRequest, video } from "@/db/schema";
import type { LicenseRequest, NewLicenseRequest } from "@/db/schema/types";
import type {
  Currency,
  RenewableTermKey,
  SocialProviderId,
  VideoStatus,
} from "@/lib/domain/values";
import { autoApprovesNewRequests } from "@/lib/licensing/auto-approve-rule";
import {
  type AvailabilityRefusal,
  availabilityRefusal,
} from "@/lib/licensing/availability";
import { CHECKOUT_HOLD_MINUTES } from "@/lib/licensing/checkout-hold";
import type { DeclineResult } from "@/lib/licensing/request-dto";
import {
  chosenMultipliers,
  exclusiveBpsOf,
  feeTerms,
  isAutoRenewEligible,
  licenseLineLabel,
  quoteFor,
  scopeLabel,
} from "@/lib/licensing/selection";
import {
  isAutoApproving,
  isTerminal,
  type LicenseRequestEvent,
} from "@/lib/licensing/transitions";
import {
  approvalWindowOf,
  computeExpiresAt,
  HOLD_TOO_SHORT_MS,
} from "@/lib/payments/expires-at";
import { isExclusiveTermKey } from "@/lib/pricing/exclusive";
import { RENEWAL_TERMS_VERSION } from "@/lib/renewals/constants";
import { buildRenewalConsentLine } from "@/lib/renewals/opt-in";
import { estimateRenewalDate } from "@/lib/renewals/reservation";
import type { StartCheckoutInput } from "@/lib/validation/checkout";
import { normalizeEmail } from "@/lib/validation/email";
import { normalizeTimeZone } from "@/lib/validation/time-zone";
import { writeAudit, writeAuditOncePerPayment } from "../audit";
import { type Actor, LAZY, WEBHOOK } from "../auth/actor";
import type { SessionUser } from "../auth/session";
import { appHost, enabledCurrencies, env } from "../env";
import { errorName, logEvent } from "../log";
import {
  type CancelReason,
  cancel,
  createCheckout,
  getAuthorization,
  retrieveCheckout,
} from "../payments";
import {
  type Authorization,
  CHECKOUT_SESSION_TTL_MINUTES,
  type CheckoutReading,
} from "../payments/driver";
import { CurrencyNotEnabledError } from "../payments/registry";
import {
  type EffectiveOptions,
  effectiveOptions,
  getRateCard,
  VIDEO_PRICING_COLUMNS,
  videoPricingOf,
} from "../pricing/rate-card";
import { detachSavedCard } from "../renewals/auto-renew";
import { recordRenewalConsent } from "../renewals/consent";
import type { RequestContext } from "../request-context";
import { enabledPlatforms } from "../social/registry";
import { findRequestForBuyer, generateBuyerToken } from "../tokens/buyer-token";
import {
  isPubliclyAvailable,
  postingPlatformsColumn,
} from "../videos/visibility";
import { authorizationMismatches } from "./authorization";
import { autoApproveRequest } from "./auto-approve";
import {
  assertStillLicensable,
  getLicenseAvailability,
  lockVideoForLicensing,
} from "./availability";
import { overdueColumn, pastDeadline } from "./deadline";
import { afterResponse, runEffects } from "./effects";
import {
  applyTransition,
  type ClaimedRequest,
  canceledEventFor,
  claimOf,
  claimPaymentAction,
  type DeclineReason,
  finishCanceled,
  ignoredEvent,
  isStuckClaim,
  reconcileFromStripe,
  reconcileIfStuck,
  type TransitionResult,
  unchangedResult,
} from "./state-machine";

// A buyer's license request (02 §5.7, §8.1, §8.3; 03 §5.1 T1–T3; 06 §6; 07 D24, D27, D31, D32, D74, D79, D81, D82,
// D84, D94, D95, D110): priced by the server, saved once per form submission, handed to Checkout, then authorized when
// the card is held. Payouts are not checked: buyers can pay before the creator sets them up (07 D74). Saving and
// authorizing each lock the video first and check its availability under that lock (07 D110). Then its endings other
// than approval (03 T8–T10; P19): the creator's decline, expiry at the deadline, and Stripe's canceled event. Statuses
// change only through the state machine.

export type CreateLicenseRequestResult =
  | { ok: true; checkoutUrl: string }
  | { ok: false; reason: "price_changed"; totalCents: number }
  | {
      ok: false;
      reason:
        | "not_available"
        | "option_disabled"
        | "over_max"
        | "checkout_failed"
        | "already_submitted"
        | "auto_renew_not_allowed"
        | "auth_required"
        | AvailabilityRefusal;
    };

/** Where a checkout comes from: the client's evidence, and the signed-in user an auto-renewal opt-in needs (07 D114). */
export type CheckoutContext = RequestContext & {
  sessionUser: SessionUser | null;
};

type Refusal = Extract<CreateLicenseRequestResult, { ok: false }>;

/** The columns a request snapshots from its quote. */
type PricedColumns = Pick<
  NewLicenseRequest,
  | "currency"
  | "basePriceCents"
  | "useMultiplierBps"
  | "termMultiplierBps"
  | "territoryMultiplierBps"
  | "platformFeeBps"
  | "platformFeeMinCents"
  | "licensePriceCents"
  | "platformFeeCents"
  | "amountTotalCents"
  | "exclusiveMultiplierBps"
>;

/** The row as createLicenseRequest builds it; the transaction adds its quote, the creator's settings and the timestamps. */
type NewRequest = Omit<
  NewLicenseRequest,
  | "approvalWindowHours"
  | "autoApprove"
  | "termsAcceptedAt"
  | "checkoutExpiresAt"
  | "checkoutHoldUntil"
  | keyof PricedColumns
>;

/**
 * `i` priced on `options`, or why not: used before the transaction as the early refusal and again under the lock. The
 * premium never comes from the browser.
 */
function priceRequest(
  i: StartCheckoutInput,
  options: EffectiveOptions,
): Refusal | PricedColumns {
  const selection = {
    use: i.useKey,
    term: i.termKey,
    territory: i.territoryKey,
    exclusive: i.exclusive,
  };
  const multipliers = chosenMultipliers(options, selection);
  const fees = feeTerms(options, env.PLATFORM_FEE_BPS);
  const result = quoteFor(options, selection, fees);
  if (!multipliers || !result) return { ok: false, reason: "option_disabled" };
  if (!result.ok) {
    if (result.reason === "over_max") return { ok: false, reason: "over_max" };
    throw new Error("License request: the quote's input is out of range");
  }
  const { quote } = result;
  if (quote.totalCents !== i.expectedTotalCents) {
    return { ok: false, reason: "price_changed", totalCents: quote.totalCents };
  }
  return {
    currency: options.currency,
    basePriceCents: options.basePriceCents,
    useMultiplierBps: multipliers.useBps,
    termMultiplierBps: multipliers.termBps,
    territoryMultiplierBps: multipliers.territoryBps,
    ...fees,
    licensePriceCents: quote.licensePriceCents,
    platformFeeCents: quote.platformFeeCents,
    amountTotalCents: quote.totalCents,
    exclusiveMultiplierBps: exclusiveBpsOf(options, i.exclusive),
  };
}

/**
 * The request for `i` (the parsed StartCheckoutSchema), checked against the video and its creator's rate card, or why
 * not. Quoted here as the early refusal, then again under the video's lock, whose quote is the one saved and charged. A
 * `submissionId` makes one row: sending it again returns that request's open Checkout, unless anything the buyer entered
 * changed. `platforms`: the enabled social platforms (tests pass their own).
 */
export async function createLicenseRequest(
  i: StartCheckoutInput,
  ctx: CheckoutContext,
  platforms: readonly SocialProviderId[] = enabledPlatforms(),
): Promise<CreateLicenseRequestResult> {
  const [row] = await db
    .select({
      id: video.id,
      creatorId: video.creatorId,
      title: video.title,
      status: video.status,
      ...VIDEO_PRICING_COLUMNS,
      postingPlatforms: postingPlatformsColumn,
    })
    .from(video)
    .where(eq(video.id, i.videoId));
  if (!row || !isPubliclyAvailable(row, platforms)) {
    return { ok: false, reason: "not_available" };
  }
  if (i.exclusive && !isExclusiveTermKey(i.termKey)) {
    return { ok: false, reason: "option_disabled" };
  }
  // The opt-in (07 D114, D133): exclusive only, and a session for the buyer's own email; refused before any write.
  const renewal = i.autoRenew ? optIn(i, ctx.sessionUser) : null;
  if (renewal && "ok" in renewal) return renewal;
  const options = effectiveOptions(
    await getRateCard(row.creatorId),
    videoPricingOf(row),
  );
  if (i.exclusive && !options.exclusive.offered) {
    return { ok: false, reason: "exclusive_unavailable" };
  }
  const priced = priceRequest(i, options);
  if ("ok" in priced) return priced;
  const { currency } = priced;
  // Before the row: a currency without its platform account must not leave a request behind (06 §6).
  if (!enabledCurrencies().includes(currency)) {
    throw new CurrencyNotEnabledError(currency);
  }

  const id = randomUUID();
  const token = generateBuyerToken(id);
  const buyerEmail = normalizeEmail(i.buyerEmail);
  const values: NewRequest = {
    id,
    videoId: row.id,
    creatorId: row.creatorId,
    licenseeName: i.licenseeName,
    contactName: i.contactName,
    buyerEmail,
    intendedUse: i.intendedUse || null,
    buyerTimeZone: normalizeTimeZone(i.timeZone),
    buyerTokenHash: token.hash,
    buyerTokenEnc: token.enc,
    useKey: i.useKey,
    termKey: i.termKey,
    territoryKey: i.territoryKey,
    territoryCode: i.territoryCode,
    exclusive: i.exclusive,
    autoRenewOptIn: i.autoRenew,
    termsVersion: i.termsVersion,
    termsAcceptedIp: ctx.ip,
    termsAcceptedUserAgent: ctx.userAgent,
    checkoutSubmissionId: i.submissionId,
  };
  const saved = await saveRequest(i, values, currency, renewal);
  if (saved.kind === "existing") return resubmitted(saved.request, values);
  if (saved.kind === "refused") return saved.result;

  // After the commit, never inside it (07 D24).
  let session: { sessionId: string; url: string };
  try {
    session = await createCheckout(currency, {
      currency,
      requestId: id,
      buyerToken: token.token,
      buyerEmail,
      licensePriceCents: saved.columns.licensePriceCents,
      platformFeeCents: saved.columns.platformFeeCents,
      licenseLabel: licenseLineLabel({
        title: row.title,
        scopeLabel: scopeLabel(i),
        exclusive: i.exclusive,
      }),
      checkoutExpiresAt: saved.checkoutExpiresAt,
      saveCardForRenewal: renewal !== null,
      renewalConsentLine: renewal
        ? buildRenewalConsentLine({
            totalCents: saved.columns.amountTotalCents,
            currency,
            renewalDate: renewal.renewalDate,
            termKey: renewal.termKey,
            appHost: appHost(),
          })
        : null,
    });
  } catch (error) {
    logEvent("warn", "license_request.checkout_failed", {
      requestId: id,
      error: errorName(error),
    });
    await endFailedCheckout(id);
    return { ok: false, reason: "checkout_failed" };
  }
  const [stored] = await db
    .update(licenseRequest)
    .set({ stripeCheckoutSessionId: session.sessionId })
    .where(
      and(
        eq(licenseRequest.id, id),
        isNull(licenseRequest.stripeCheckoutSessionId),
      ),
    )
    .returning({ id: licenseRequest.id });
  if (!stored) return { ok: false, reason: "checkout_failed" };
  return { ok: true, checkoutUrl: session.url };
}

/** An opt-in that may go ahead: who consents, and the renewal date it shows (the term's estimated end, 07 D134). */
type OptIn = {
  userId: string;
  termKey: RenewableTermKey;
  renewalDate: Date;
};

/** The opt-in's refusal (07 D114, D133; the page's own rule), or what its consent records; `now` read once per request. */
function optIn(
  i: StartCheckoutInput,
  user: SessionUser | null,
): Refusal | OptIn {
  const choice = { exclusive: i.exclusive, term: i.termKey };
  if (!isAutoRenewEligible(choice)) {
    return { ok: false, reason: "auto_renew_not_allowed" };
  }
  if (!user || normalizeEmail(user.email) !== normalizeEmail(i.buyerEmail)) {
    return { ok: false, reason: "auth_required" };
  }
  return {
    userId: user.id,
    termKey: choice.term,
    renewalDate: estimateRenewalDate(new Date(), choice.term),
  };
}

/**
 * The request whose Checkout couldn't be created ends at once (owner answer Q-171), so it stops holding the video. If
 * this fails too it is logged, not thrown: the buyer still hears checkout_failed, and the hold's clock ends it.
 */
async function endFailedCheckout(id: string): Promise<void> {
  try {
    await db.transaction((tx) =>
      applyTransition(
        tx,
        id,
        "checkout_failed",
        { abandonedAt: new Date(), statusReason: "checkout_failed" },
        { kind: "buyer", requestId: id },
      ),
    );
  } catch (error) {
    logEvent("warn", "license_request.checkout_fail_end_failed", {
      requestId: id,
      error: errorName(error),
    });
  }
}

/**
 * T1 in one short transaction: the video's lock (07 D110), the submission's own row, the video's availability, then the
 * price again on what the lock now guarantees; each read after the lock, through `tx`. Then the creator's row FOR SHARE,
 * so the currency, the approval window and auto-approve are the ones in force (07 D81, D94, I33), the row, or nothing
 * when the submission already has one, and its audit. The request auto-approves only while the stored payouts status is
 * active (owner answer Q-155), the rule the license page shows. A refusal commits an empty transaction. Nothing here
 * calls the payments driver. `currency`: the one the buyer was priced in, a total alone can't show it changed.
 */
async function saveRequest(
  i: StartCheckoutInput,
  values: NewRequest,
  currency: Currency,
  renewal: OptIn | null,
): Promise<
  | { kind: "created"; checkoutExpiresAt: Date; columns: PricedColumns }
  | { kind: "existing"; request: LicenseRequest }
  | { kind: "refused"; result: Refusal }
> {
  return db.transaction(async (tx) => {
    const { status } = await lockVideoForLicensing(tx, values.videoId);
    if (status !== "published") {
      return {
        kind: "refused",
        result: { ok: false, reason: "not_available" },
      };
    }
    const [existing] = await tx
      .select()
      .from(licenseRequest)
      .where(
        eq(licenseRequest.checkoutSubmissionId, values.checkoutSubmissionId),
      );
    if (existing) return { kind: "existing", request: existing };
    const refusal = availabilityRefusal(
      await getLicenseAvailability(tx, values.videoId),
      i.exclusive,
    );
    if (refusal) {
      return { kind: "refused", result: { ok: false, reason: refusal } };
    }
    const [row] = await tx
      .select(VIDEO_PRICING_COLUMNS)
      .from(video)
      .where(eq(video.id, values.videoId));
    if (!row) throw new Error("License request: the video is gone");
    const columns = priceRequest(
      i,
      effectiveOptions(
        await getRateCard(values.creatorId, tx),
        videoPricingOf(row),
      ),
    );
    if ("ok" in columns) return { kind: "refused", result: columns };
    const [creator] = await tx
      .select({
        payoutCurrency: creatorProfile.payoutCurrency,
        approvalWindowHours: creatorProfile.approvalWindowHours,
        autoApprove: creatorProfile.autoApprove,
        payoutsStatus: creatorProfile.payoutsStatus,
      })
      .from(creatorProfile)
      .where(eq(creatorProfile.id, values.creatorId))
      .for("share");
    if (creator?.payoutCurrency !== currency || columns.currency !== currency) {
      // Priced in another currency than the creator's now: not possible before P34 lets a creator change it.
      throw new Error("License request: the creator's currency changed");
    }
    const [inserted] = await tx
      .insert(licenseRequest)
      .values({
        ...values,
        ...columns,
        approvalWindowHours: creator.approvalWindowHours,
        autoApprove: autoApprovesNewRequests(creator),
        termsAcceptedAt: sql`now()`,
        checkoutExpiresAt: sql`now() + make_interval(mins => ${CHECKOUT_SESSION_TTL_MINUTES}::int)`,
        checkoutHoldUntil: sql`now() + make_interval(mins => ${CHECKOUT_HOLD_MINUTES}::int)`,
      })
      // The backstop: the same submission on another video isn't serialized by this lock.
      .onConflictDoNothing({ target: licenseRequest.checkoutSubmissionId })
      .returning({
        id: licenseRequest.id,
        checkoutExpiresAt: licenseRequest.checkoutExpiresAt,
      });
    if (inserted) {
      await writeAudit(
        tx,
        { kind: "buyer", requestId: inserted.id },
        {
          action: "license_request.created",
          entityType: "license_request",
          entityId: inserted.id,
          data: { videoId: values.videoId, creatorId: values.creatorId },
        },
      );
      // The opt-in's consent (07 D114; 03 T1): the server's quote, which is what the page showed (else price_changed).
      if (renewal) {
        await recordRenewalConsent(tx, {
          kind: "auto_renew_on",
          textVersion: RENEWAL_TERMS_VERSION,
          renewalPlanId: null,
          licenseRequestId: inserted.id,
          renewalPriceProposalId: null,
          currency,
          shownLicensePriceCents: columns.licensePriceCents,
          shownPlatformFeeCents: columns.platformFeeCents,
          shownAmountTotalCents: columns.amountTotalCents,
          shownRenewalDate: renewal.renewalDate,
          userId: renewal.userId,
          ip: values.termsAcceptedIp ?? null,
          userAgent: values.termsAcceptedUserAgent ?? null,
          stripeCheckoutSessionId: null,
          cardLast4: null,
        });
      }
      return {
        kind: "created",
        checkoutExpiresAt: inserted.checkoutExpiresAt,
        columns,
      };
    }
    const [request] = await tx
      .select()
      .from(licenseRequest)
      .where(
        eq(licenseRequest.checkoutSubmissionId, values.checkoutSubmissionId),
      );
    if (!request)
      throw new Error("License request: the conflicting row is gone");
    return { kind: "existing", request };
  });
}

/** What a resubmit is compared on (07 D31, J7.9; owner answer Q-120 a: the names and the use too). */
const RESUBMIT_KEYS = [
  "videoId",
  "buyerEmail",
  "licenseeName",
  "contactName",
  "intendedUse",
  "useKey",
  "termKey",
  "territoryKey",
  "territoryCode",
  "exclusive",
  "autoRenewOptIn",
] as const;

/**
 * The same submission again (a double tap, Back, a retry): its open Checkout when the buyer entered the same things and
 * it is still in checkout (07 D31, J7.9), else "already sent". A Checkout that can't be read throws, so the page keeps
 * the submission and a retry reads it again: a fresh one could open a second Checkout beside the first.
 */
async function resubmitted(
  request: LicenseRequest,
  sent: NewRequest,
): Promise<CreateLicenseRequestResult> {
  const same =
    request.status === "checkout_pending" &&
    RESUBMIT_KEYS.every((key) => request[key] === sent[key]);
  if (!same || !request.stripeCheckoutSessionId) {
    return { ok: false, reason: "already_submitted" };
  }
  const session = await retrieveCheckout(
    request.currency,
    request.stripeCheckoutSessionId,
  );
  return session.status === "open" && session.url
    ? { ok: true, checkoutUrl: session.url }
    : { ok: false, reason: "already_submitted" };
}

/**
 * T2 or T3 (02 §8.1 row 1; 03 T2, T3; 07 D27, D28, D32): a request in checkout whose card is held becomes
 * awaiting_approval, or abandoned when the hold, the video or the time it leaves is wrong. Stripe is read first, the
 * decision is one short transaction; after the commit its emails are sent (after the response) or the abandoned hold is
 * released, and an auto_approve request's automatic approval runs after the response (07 D81). Anything else changes
 * nothing: another status (a webhook's late or second event is audited), no session or PaymentIntent, a session of
 * another request, a PaymentIntent not held (one already captured is flagged for the admin, Q-266). `platforms`: the
 * enabled social platforms (tests pass their own).
 */
export async function markAuthorized(
  requestId: string,
  actor: Actor,
  platforms: readonly SocialProviderId[] = enabledPlatforms(),
): Promise<TransitionResult> {
  const [row] = await db
    .select()
    .from(licenseRequest)
    .where(eq(licenseRequest.id, requestId));
  if (!row) throw new Error("markAuthorized: unknown request");
  const unchanged = unchangedResult(row);
  if (row.status !== "checkout_pending") {
    if (actor.kind === "system" && actor.source === "webhook") {
      await writeAudit(
        db,
        actor,
        ignoredEvent(row.id, row.status, "authorized"),
      );
    }
    return unchanged;
  }
  const read = await readCheckoutHold(row);
  return read ? authorizeHold(row, read, actor, platforms) : unchanged;
}

type CheckoutHold = { session: CheckoutReading; auth: Authorization };

/**
 * The request's session and its PaymentIntent, from Stripe; null without a session of this request that has one, or
 * (`completeOnly`, the buyer's return) one Stripe doesn't call complete yet, before the PaymentIntent is read.
 */
async function readCheckoutHold(
  row: LicenseRequest,
  { completeOnly = false } = {},
): Promise<CheckoutHold | null> {
  if (!row.stripeCheckoutSessionId) return null;
  const session = await retrieveCheckout(
    row.currency,
    row.stripeCheckoutSessionId,
  );
  if (session.requestId !== row.id || !session.paymentIntentId) return null;
  if (completeOnly && session.status !== "complete") return null;
  const auth = await getAuthorization(row.currency, session.paymentIntentId);
  return { session, auth };
}

/** markAuthorized's decision on a checkout_pending row and what Stripe holds for it. */
async function authorizeHold(
  row: LicenseRequest,
  { session, auth }: CheckoutHold,
  actor: Actor,
  platforms: readonly SocialProviderId[],
): Promise<TransitionResult> {
  const unchanged = unchangedResult(row);
  if (auth.status === "succeeded") {
    // Captured with no approval (owner answer Q-266; 07 D25, D32): nothing changes, no license or transfer. Events
    // flags it once per PaymentIntent with the D32 asserts it fails; the admin refunds it in Stripe's Dashboard.
    await writeAuditOncePerPayment(
      actor,
      {
        action: "license_request.money_moved_late",
        entityType: "license_request",
        entityId: row.id,
        data: {
          piStatus: auth.status,
          status: row.status,
          fields: authorizationMismatches(row, auth, session.currency),
        },
      },
      auth,
    );
    return unchanged;
  }
  if (auth.status !== "requires_capture") return unchanged;
  const { result, reason } = await decideAuthorization(
    row,
    auth,
    session.currency,
    actor,
    platforms,
  );
  runEffects(result.effects);
  if (result.changed && reason) {
    await releaseHold(result.row, reason, actor);
    // After the cancel: an abandoned opt-in's saved card goes too (07 D115; 03 T3).
    if (result.row.autoRenewOptIn) {
      afterResponse(() => detachSavedCard({ requestId: result.row.id }));
    }
  }
  if (
    result.changed &&
    result.to === "awaiting_approval" &&
    result.row.autoApprove
  ) {
    afterResponse(() => autoApproveRequest(result.row.id));
  }
  return result;
}

/** Why a held card is let go before approval (07 D27): each is the abandon event, its status_reason and the cancel's. */
type AbandonReason = Extract<CancelReason, LicenseRequestEvent>;

/**
 * After an abandon commits (07 D24, D27): cancels the hold, keyed by the attempt that abandon counted, so a retry sends
 * the same key. A cancel that fails (a thrown call comes back as transient: Stripe may or may not have canceled it) is
 * audited; the hold then lapses at capture_before, uncharged.
 */
async function releaseHold(
  row: LicenseRequest,
  reason: AbandonReason,
  actor: Actor,
): Promise<void> {
  if (!row.stripePaymentIntentId) return;
  const outcome = await cancel(
    row.currency,
    row.id,
    row.stripePaymentIntentId,
    reason,
    row.stripeAttempt,
  );
  if (outcome.ok) return;
  await writeAudit(db, actor, {
    action: "license_request.cancel_failed",
    entityType: "license_request",
    entityId: row.id,
    data: { reason, kind: outcome.kind, code: outcome.code },
  });
}

/**
 * The buyer is back from Checkout (02 §8.3), maybe before the webhook: with their own link and the session it stored,
 * once Stripe calls that session complete (owner answer Q-119 a) and the card is held, markAuthorized's decision runs on
 * those same reads, as the webhook's would, on the row as it stands after them (the webhook may have decided while
 * Stripe was read). Anything else changes nothing, and the page shows the stored status.
 */
export async function reconcileCheckoutReturn(
  requestId: string,
  token: string,
  sessionId: string,
): Promise<void> {
  const waiting = (row: LicenseRequest | null): row is LicenseRequest =>
    row?.status === "checkout_pending" &&
    row.stripeCheckoutSessionId === sessionId;
  const row = await findRequestForBuyer(requestId, token);
  if (!waiting(row)) return;
  const read = await readCheckoutHold(row, { completeOnly: true });
  if (read?.auth.status !== "requires_capture") return;
  const current = await storedRequest(row.id);
  if (!waiting(current)) return;
  await authorizeHold(
    current,
    read,
    { kind: "system", source: "return_url" },
    enabledPlatforms(),
  );
}

/**
 * Who may decline, and why (07 D28, D111; 03 T8; owner answer Q-197 a): the request's creator, as `creator`; the
 * system, as `exclusive_conflict` (Approve's re-check found the video taken) or `video_disabled` (the capture claim found
 * it disabled); an admin, only as `video_disabled` (Disable's sweep). Any other actor never declines.
 */
const DECLINE_REASONS_BY_ACTOR: Partial<
  Record<Actor["kind"], readonly DeclineReason[]>
> = {
  creator: ["creator"],
  system: ["exclusive_conflict", "video_disabled"],
  admin: ["video_disabled"],
};

/** The requests a decline may reach: the creator's own, or (the system's and an admin's) any creator's. */
type DeclineScope = { creatorId: string } | { anyCreator: true };

function declineScope(
  actor: Actor,
  reason: DeclineReason,
): DeclineScope | null {
  if (!DECLINE_REASONS_BY_ACTOR[actor.kind]?.includes(reason)) return null;
  return actor.kind === "creator"
    ? { creatorId: actor.creatorId }
    : { anyCreator: true };
}

/** Decline's view of a request in `scope`: null when it is out of it. */
async function declineState(requestId: string, scope: DeclineScope) {
  const [row] = await db
    .select({
      status: licenseRequest.status,
      paymentAction: licenseRequest.paymentAction,
      paymentActionAt: licenseRequest.paymentActionAt,
      overdue: overdueColumn,
      autoApprove: licenseRequest.autoApprove,
      autoApproveFallbackAt: licenseRequest.autoApproveFallbackAt,
    })
    .from(licenseRequest)
    .where(
      and(
        eq(licenseRequest.id, requestId),
        "creatorId" in scope
          ? eq(licenseRequest.creatorId, scope.creatorId)
          : undefined,
      ),
    );
  return row ?? null;
}

type DeclineState = NonNullable<Awaited<ReturnType<typeof declineState>>>;

/** Decline's state after a step that may have changed it; the request was in scope a moment ago. */
async function declineStateOf(
  requestId: string,
  scope: DeclineScope,
): Promise<DeclineState> {
  const state = await declineState(requestId, scope);
  if (!state) throw new Error("declineLicenseRequest: the request is gone");
  return state;
}

const notActionable = (s: DeclineState): DeclineResult => ({
  ok: false,
  reason: "not_actionable",
  status: s.status,
});

/**
 * Declines waiting request `requestId` (02 §8.2; 03 T8; 07 D24, D25, D28; owner answer OQ-31: one tap). A stuck claim is
 * reconciled first, and past its deadline the request expires instead (T9). Otherwise: the decline claim, the cancel
 * (requested_by_customer, `pi-cancel:<id>:decline:<attempt>`) outside any transaction, the fenced finish, or Stripe's
 * word when the cancel isn't ok. ok only once the request is stored declined: a released claim says retry, a claim
 * still held reads Processing…, and a late capture that won reports approved. `reason` is the server's (declineScope):
 * the creator's own, the system's exclusive_conflict or video_disabled, or the admin's video_disabled, which Stripe's
 * word keeps (reconcileFromStripe's declineReason). A creator waits while the request's automatic approval may still
 * run (07 D81: the pages show it Processing…, with no buttons): not_actionable, until it falls back. The system and an
 * admin never wait: their decline is the request's ending whoever would approve it (07 D28).
 */
export async function declineLicenseRequest(
  requestId: string,
  actor: Actor,
  reason: DeclineReason = "creator",
): Promise<DeclineResult> {
  const scope = declineScope(actor, reason);
  if (!scope) return { ok: false, reason: "not_actionable", status: null };
  let state = await declineState(requestId, scope);
  if (!state) return { ok: false, reason: "not_actionable", status: null };
  if (await reconcileIfStuck(requestId, state, actor)) {
    state = await declineStateOf(requestId, scope);
  }
  if (
    state.status === "awaiting_approval" &&
    !state.paymentAction &&
    state.overdue
  ) {
    // T8: the deadline passed, so the request expires; it reads expired only once Stripe has released the hold.
    await expireLicenseRequest(requestId, LAZY);
    return notActionable(await declineStateOf(requestId, scope));
  }
  if ("creatorId" in scope && isAutoApproving(state)) {
    return notActionable(state);
  }
  const claimed = await claimPaymentAction(requestId, "decline");
  if (!claimed) return notActionable(await declineStateOf(requestId, scope));
  const done = await cancelClaimed(claimed, actor, reason);
  if (done?.to === "declined") return { ok: true };
  const after = await declineStateOf(requestId, scope);
  if (after.status === "declined") return { ok: true };
  return after.status === "awaiting_approval" && !after.paymentAction
    ? { ok: false, reason: "retry", status: after.status }
    : notActionable(after);
}

/**
 * The cancel a decline or an expiry claimed (02 §8.2; 03 T8, T9; 07 D24, D25, D30), outside any transaction and keyed
 * by the claim's attempt: ok → the fenced finish; else Stripe's word through reconcileFromStripe with the claim, which
 * releases it while the hold still waits. Never throws: after a failure the claim stays for the stuck-claim reconcile.
 * The finish's result when this call wrote the ending, else null.
 */
async function cancelClaimed(
  claimed: ClaimedRequest,
  actor: Actor,
  statusReason?: DeclineReason,
): Promise<TransitionResult | null> {
  const claim = {
    action: claimed.paymentAction,
    claimedAt: claimed.paymentActionAt,
  };
  const reason = claim.action === "decline" ? "decline" : "expire";
  try {
    if (!claimed.stripePaymentIntentId) {
      throw new Error("cancelClaimed: a waiting request without a hold");
    }
    const outcome = await cancel(
      claimed.currency,
      claimed.id,
      claimed.stripePaymentIntentId,
      reason,
      claimed.stripeAttempt,
    );
    if (outcome.ok) {
      return await finishCanceled(claimed.id, { claim, actor, statusReason });
    }
    await reconcileFromStripe(claimed.id, {
      actor,
      claim,
      declineReason: statusReason,
    });
  } catch (error) {
    logEvent("warn", "license_request.cancel_claim_failed", {
      requestId: claimed.id,
      action: claim.action,
      error: errorName(error),
    });
  }
  return null;
}

/** The stored request. */
async function storedRequest(requestId: string): Promise<LicenseRequest> {
  const [row] = await db
    .select()
    .from(licenseRequest)
    .where(eq(licenseRequest.id, requestId));
  if (!row) throw new Error("license request: unknown request");
  return row;
}

/**
 * T9 (03 §5.1; 07 D25, D57, D77): expires waiting request `requestId` once its deadline has passed on the database's
 * clock: the expire claim, the cancel (abandoned, `pi-cancel:<id>:expire:<attempt>`), then expired / deadline, or
 * Stripe's word when the cancel isn't ok (a hold that still waits releases the claim, so the request is due again). Any
 * actor: the deadline decides, not who asks. Null when nothing was claimed (not due, claimed or decided); the finish's
 * result when this call wrote the ending; else the request as it now is (expired by the webhook, approved by a late
 * capture, or waiting).
 */
export async function expireLicenseRequest(
  requestId: string,
  actor: Actor,
): Promise<TransitionResult | null> {
  const claimed = await claimPaymentAction(requestId, "expire");
  if (!claimed) return null;
  const done = await cancelClaimed(claimed, actor);
  return done ?? unchangedResult(await storedRequest(requestId));
}

/**
 * Expires the waiting requests nobody holds whose deadline has passed (02 §8.4; 03 §7.10), soonest first, one at a time:
 * one request (/r), one creator's (their pages), or up to `limit` (the cron, which starts none after `stopAt`, epoch
 * ms). A request that fails is logged and the rest go on. Returns how many are now expired, never how many were tried:
 * a released claim is due again, so a caller rerunning only after a full batch stops.
 */
export async function expireDueRequests({
  requestId,
  creatorId,
  limit = 100,
  actor = LAZY,
  stopAt,
}: {
  requestId?: string;
  creatorId?: string;
  limit?: number;
  actor?: Actor;
  stopAt?: number;
} = {}): Promise<number> {
  const due = await db
    .select({ id: licenseRequest.id })
    .from(licenseRequest)
    .where(
      and(
        requestId ? eq(licenseRequest.id, requestId) : undefined,
        creatorId ? eq(licenseRequest.creatorId, creatorId) : undefined,
        eq(licenseRequest.status, "awaiting_approval"),
        isNull(licenseRequest.paymentAction),
        pastDeadline,
      ),
    )
    .orderBy(asc(licenseRequest.expiresAt), asc(licenseRequest.id))
    .limit(limit);
  let expired = 0;
  for (const { id } of due) {
    if (stopAt !== undefined && Date.now() >= stopAt) break;
    try {
      const result = await expireLicenseRequest(id, actor);
      if (result?.to === "expired") expired += 1;
    } catch (error) {
      logEvent("warn", "license_request.expire_failed", {
        requestId: id,
        error: errorName(error),
      });
    }
  }
  return expired;
}

/**
 * payment_intent.canceled (02 §8.1; 03 T6, T10, T13; 07 D25, D26). The event is never trusted alone: a waiting request is
 * reconciled from its own PaymentIntent, so it ends only once Stripe says the hold is canceled (declined for a decline
 * claim; expired with deadline for an expire claim, with hold_released for none, Stripe's own cancel, J8.7). A capture
 * claim is its holder's to finish, unless stuck (07 D26: then capture_failed). An ended request records the late event.
 * Acts as the webhook. A retrieve that throws throws, so the delivery fails and Stripe sends it again.
 */
export async function handlePaymentIntentCanceled(
  requestId: string,
): Promise<TransitionResult> {
  const before = await storedRequest(requestId);
  if (before.status !== "awaiting_approval") {
    if (isTerminal(before.status)) {
      await writeAudit(
        db,
        WEBHOOK,
        ignoredEvent(
          requestId,
          before.status,
          canceledEventFor(claimOf(before)),
          { stripeEvent: "payment_intent.canceled" },
        ),
      );
    }
    return unchangedResult(before);
  }
  const claim = claimOf(before);
  if (claim?.action === "capture" && !isStuckClaim(claim.claimedAt)) {
    return unchangedResult(before);
  }
  await reconcileFromStripe(requestId, { actor: WEBHOOK });
  const after = await storedRequest(requestId);
  return {
    changed: after.status !== before.status,
    from: before.status,
    to: after.status,
    effects: [],
    row: after,
  };
}

/**
 * The video can still be licensed (07 D27, D110), under its lock (`status` is the lock's read): published, not hidden by
 * a mock posting (07 D51), and nothing running or holding that this request can't sit beside.
 */
async function videoAvailable(
  tx: Tx,
  requestId: string,
  videoId: string,
  status: VideoStatus,
  platforms: readonly SocialProviderId[],
): Promise<boolean> {
  const [row] = await tx
    .select({ postingPlatforms: postingPlatformsColumn })
    .from(video)
    .where(eq(video.id, videoId));
  if (!row || !isPubliclyAvailable({ status, ...row }, platforms)) return false;
  return (await assertStillLicensable(tx, requestId)).ok;
}

/**
 * T2 or T3 in one short transaction (02 §8.1 row 1; 07 D32, D81, D110): the video's lock, always first, then the asserts,
 * the video and the hold's length: at least an hour to approve (03 T2), from the request's own window. The first that
 * fails abandons the request, naming the asserts that failed; all passing authorizes it.
 */
async function decideAuthorization(
  row: LicenseRequest,
  auth: Authorization,
  sessionCurrency: string | null,
  actor: Actor,
  platforms: readonly SocialProviderId[],
): Promise<{ result: TransitionResult; reason: AbandonReason | null }> {
  const mismatches = authorizationMismatches(row, auth, sessionCurrency);
  const now = new Date();
  // The deadline counts from the instant stored as authorized_at.
  const authorizedAt = auth.authorizedAt ?? now;
  const expiresAt = computeExpiresAt({
    authorizedAt,
    captureBefore: auth.captureBefore,
    approvalWindowHours: approvalWindowOf(row.approvalWindowHours),
  });
  const ids = {
    stripePaymentIntentId: auth.paymentIntentId,
    stripeChargeId: auth.chargeId,
  };
  return db.transaction(async (tx) => {
    const { status } = await lockVideoForLicensing(tx, row.videoId);
    let reason: AbandonReason | null = null;
    if (mismatches.length > 0) reason = "amount_mismatch";
    else if (
      !(await videoAvailable(tx, row.id, row.videoId, status, platforms))
    ) {
      reason = "video_unavailable";
    } else if (expiresAt.getTime() < now.getTime() + HOLD_TOO_SHORT_MS) {
      reason = "hold_too_short";
    }
    if (!reason) {
      const patch = {
        ...ids,
        authorizedAt,
        captureBefore: auth.captureBefore,
        expiresAt,
        // The opt-in's Customer, which every renewal of the chain charges (07 D115).
        ...(row.autoRenewOptIn ? { stripeCustomerId: auth.customerId } : {}),
      };
      const result = await applyTransition(
        tx,
        row.id,
        "authorized",
        patch,
        actor,
      );
      return { result, reason };
    }
    const patch = {
      ...ids,
      abandonedAt: now,
      statusReason: reason,
      incrementStripeAttempt: true,
    };
    const result = await applyTransition(tx, row.id, reason, patch, actor);
    if (result.changed && mismatches.length > 0) {
      await writeAudit(tx, actor, {
        action: "license_request.amount_mismatch",
        entityType: "license_request",
        entityId: row.id,
        data: { fields: mismatches },
      });
    }
    return { result, reason };
  });
}
