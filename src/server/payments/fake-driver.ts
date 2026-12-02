import "server-only";
import { and, eq, isNotNull } from "drizzle-orm";
import { db } from "@/db/client";
import {
  creatorProfile,
  licenseRequest,
  moneyMovement,
  renewalPlan,
} from "@/db/schema";
import type { Currency, MoneyMovementKind } from "@/lib/domain/values";
import { DAY_MS } from "@/lib/time";
import { isUuid } from "@/lib/validation/uuid";
import type {
  Authorization,
  FoundTransfer,
  PaymentsDriver,
  PiStatus,
} from "./driver";
import { renewalPaymentOf, savedCardOf } from "./fake-card";
import { transferGroupFor } from "./keys";

/** A card hold lasts 7 days (07 D35). */
const HOLD_MS = 7 * DAY_MS;

/** A fake id: the kind, the request id and, for a renewal Checkout, `_r<attempt>`. */
const FAKE_ID = /^(cs|pi|pm)_fake_(.+?)(?:_r(\d+))?$/;

/**
 * The request behind a fake id (`cs_fake_<id>`, a renewal's `cs_fake_<id>_r<attempt>`, `pi_fake_<id>`, `pm_fake_<id>`);
 * anything else throws before any query.
 */
function requestIdOf(kind: "cs" | "pi" | "pm", fakeId: string): string {
  const match = FAKE_ID.exec(fakeId);
  const requestId = match?.[2];
  const renewalSession = match?.[3] !== undefined;
  if (
    match?.[1] !== kind ||
    !requestId ||
    !isUuid(requestId) ||
    (renewalSession && kind !== "cs")
  ) {
    throw new Error(`fake driver: unknown ${kind}_fake id`);
  }
  return requestId;
}

/**
 * What the fake reads of a request: everything it reports is derived from the row, never stored. Like Stripe, an account
 * knows only its own: another currency's request is unknown here (07 D95).
 */
async function requestRow(requestId: string, currency: Currency) {
  const [row] = await db
    .select({
      id: licenseRequest.id,
      status: licenseRequest.status,
      currency: licenseRequest.currency,
      amountTotalCents: licenseRequest.amountTotalCents,
      paymentIntentId: licenseRequest.stripePaymentIntentId,
      authorizedAt: licenseRequest.authorizedAt,
      origin: licenseRequest.origin,
      autoRenewOptIn: licenseRequest.autoRenewOptIn,
      sessionId: licenseRequest.stripeCheckoutSessionId,
      checkoutExpiresAt: licenseRequest.checkoutExpiresAt,
      expiresAt: licenseRequest.expiresAt,
      // A renewal row's chain (null for a checkout row): its Customer and saved card.
      planFirstRequestId: renewalPlan.firstLicenseRequestId,
      planPaymentMethodId: renewalPlan.stripePaymentMethodId,
    })
    .from(licenseRequest)
    .leftJoin(renewalPlan, eq(renewalPlan.id, licenseRequest.renewalPlanId))
    .where(eq(licenseRequest.id, requestId));
  if (!row) throw new Error("fake driver: unknown request");
  if (row.currency !== currency) {
    throw new Error(
      `fake driver: a ${row.currency} request on the ${currency} account`,
    );
  }
  return row;
}

type RequestRow = Awaited<ReturnType<typeof requestRow>>;

/**
 * What a revoke gave back on the request (07 D35, D86), as Stripe would report it: the amount of its `kind` row once that
 * row succeeded, and the fake id `prefix` + the request id when that amount is > 0 (owner answer Q-206).
 */
async function returned(
  requestId: string,
  kind: Extract<MoneyMovementKind, "buyer_refund" | "transfer_reversal">,
  prefix: "re_fake_" | "trr_fake_",
): Promise<{ cents: number; id: string | null }> {
  const [row] = await db
    .select({ amountCents: moneyMovement.amountCents })
    .from(moneyMovement)
    .where(
      and(
        eq(moneyMovement.licenseRequestId, requestId),
        eq(moneyMovement.kind, kind),
        eq(moneyMovement.status, "succeeded"),
      ),
    );
  const cents = row?.amountCents ?? 0;
  return { cents, id: cents > 0 ? `${prefix}${requestId}` : null };
}

/**
 * The request's transfers as Stripe would list them (02 §5.8): the creator_transfer row once it has recorded a transfer,
 * to the creator's account, reversed by the transfer_reversal row once that succeeded.
 */
async function transfersOf(requestId: string): Promise<FoundTransfer[]> {
  const rows = await db
    .select({
      transferId: moneyMovement.stripeObjectId,
      amountCents: moneyMovement.amountCents,
      destinationAccountId: creatorProfile.stripeAccountId,
    })
    .from(moneyMovement)
    .innerJoin(
      licenseRequest,
      eq(licenseRequest.id, moneyMovement.licenseRequestId),
    )
    .innerJoin(creatorProfile, eq(creatorProfile.id, licenseRequest.creatorId))
    .where(
      and(
        eq(moneyMovement.licenseRequestId, requestId),
        eq(moneyMovement.kind, "creator_transfer"),
        isNotNull(moneyMovement.stripeObjectId),
      ),
    );
  const reversed = await returned(requestId, "transfer_reversal", "trr_fake_");
  return rows.flatMap(({ transferId, amountCents, destinationAccountId }) =>
    transferId && destinationAccountId
      ? [
          {
            transferId,
            amountCents,
            amountReversedCents: reversed.cents,
            reversalId: reversed.id,
            destinationAccountId,
          },
        ]
      : [],
  );
}

/**
 * The PaymentIntent a request's status stands for (07 D35). A request still in checkout reports a hold placed now (owner
 * answer Q-119 a): the fake Pay (P16b) authorizes through its event before the buyer comes back, and P16b's return path
 * accepts a session only once it is complete. A request that never got a hold, or a renewal row (P22e), has none.
 */
function piStatusOf(row: RequestRow): PiStatus {
  switch (row.status) {
    case "checkout_pending":
    case "awaiting_approval":
      return "requires_capture";
    case "approved":
      return "succeeded";
    case "declined":
    case "expired":
    case "capture_failed":
      return "canceled";
    case "abandoned":
      if (row.paymentIntentId) return "canceled";
      throw new Error("fake driver: this request never had a payment");
    case "renewal_pending":
    case "renewal_canceled":
    case "renewal_failed":
      throw new Error(
        "fake driver: a renewal row's payment is renewalAuthorization's",
      );
  }
}

/**
 * A renewal row's PaymentIntent `pi_fake_<id>` (02 §5.8 "Renewal parity"): always succeeded (the fake's charges never
 * fail; only the reconcile, findRenewalPayments, says whether a row was paid), captured automatically, on the chain's
 * Customer `cus_fake_<firstRequestId>`. A buyer-present payment (the row holds a session) paid with its own card
 * `pm_fake_<id>`, saved for later unless a manual row's box was left unticked; an off-session one used the plan's.
 */
function renewalAuthorization(
  paymentIntentId: string,
  row: RequestRow,
): Authorization {
  const buyerPresent = row.sessionId !== null;
  // The session's saveCard, as the row decided it: a manual row only with its box (P22g; Stripe saves nothing else).
  const savesCard =
    buyerPresent && (row.origin !== "manual_renewal" || row.autoRenewOptIn);
  return renewalPaymentOf({
    paymentIntentId,
    chargeId: `ch_fake_${row.id}`,
    requestId: row.id,
    amountCents: row.amountTotalCents,
    currency: row.currency,
    // The payment time: the stored one once paid, else now (the charge just happened).
    paidAt: row.authorizedAt ?? new Date(),
    customerId: row.planFirstRequestId
      ? `cus_fake_${row.planFirstRequestId}`
      : null,
    paymentMethodId: buyerPresent
      ? `pm_fake_${row.id}`
      : row.planPaymentMethodId,
    setupFutureUsage: savesCard ? "off_session" : null,
  });
}

/** A renewal Checkout's state (02 §5.8): paid with this session, still open with it, else expired. */
function renewalSessionStatus(
  row: RequestRow,
  sessionId: string,
): "open" | "complete" | "expired" {
  if (row.sessionId !== sessionId) return "expired";
  if (row.status === "approved") return "complete";
  return row.status === "renewal_pending" ? "open" : "expired";
}

/**
 * The stateless fake (07 D35, D95) for development and test, in either currency. Payouts: the account id is derived from
 * the creator id, setup returns straight to Settings and payouts are always on. Checkout: the session, the PaymentIntent
 * and the charge are `cs_fake_` / `pi_fake_` / `ch_fake_` + the request id, every answer derived from the request's row
 * (a platform charge on this currency's account: no destination, no application fee, 07 D74); capture and cancel always
 * succeed and send no event. A transfer is `tr_fake_` + the request id, read back from the creator_transfer row that
 * recorded it; a refund `re_fake_` and a reversal `trr_fake_` + the request id (07 D76), always succeeded, read back from
 * the buyer_refund and transfer_reversal rows once they succeeded (owner answer Q-206). `appUrl` is the app's origin, as
 * the Stripe driver takes it.
 */
export function createFakeDriver({
  currency,
  appUrl,
}: {
  currency: Currency;
  appUrl: string;
}): PaymentsDriver {
  const checkoutUrl = (requestId: string) =>
    `${appUrl}/dev/fake-checkout/${requestId}`;
  return {
    name: "fake",
    currency,
    async createConnectedAccount({ id }) {
      return `acct_fake_${id}`;
    },
    async enableNegativeBalanceDebits() {
      return { ok: true };
    },
    async createOnboardingLink(_accountId, opts) {
      const back = new URL(opts?.returnTo ?? "/dashboard/settings", appUrl);
      back.searchParams.set("payouts", "returned");
      return back.toString();
    },
    async fetchPayoutsStatus() {
      return { status: "active", payoutsActive: true, needsInfo: false };
    },
    // No key, email or token goes anywhere: the page reads the request itself (owner answer Q-118 a).
    async createCheckout(i) {
      if (i.currency !== currency) {
        throw new Error(
          `fake driver: a ${i.currency} checkout on the ${currency} account`,
        );
      }
      if (!isUuid(i.requestId)) throw new Error("fake driver: bad request id");
      // A programming error: the opt-in always comes with its consent line, and only with it (07 D114).
      if (i.saveCardForRenewal !== (i.renewalConsentLine !== null)) {
        throw new Error(
          "fake driver: saveCardForRenewal without its consent line, or the reverse",
        );
      }
      return {
        sessionId: `cs_fake_${i.requestId}`,
        url: checkoutUrl(i.requestId),
      };
    },
    async retrieveCheckout(sessionId) {
      const row = await requestRow(requestIdOf("cs", sessionId), currency);
      const renewal = row.origin !== "checkout";
      // A stored PaymentIntent means the session completed, whatever happened next (02 §8.1).
      const status = renewal
        ? renewalSessionStatus(row, sessionId)
        : row.status === "checkout_pending"
          ? "open"
          : row.paymentIntentId
            ? "complete"
            : "expired";
      return {
        sessionId,
        requestId: row.id,
        paymentIntentId: `pi_fake_${row.id}`,
        amountTotalCents: row.amountTotalCents,
        currency: row.currency,
        status,
        url: status === "open" ? checkoutUrl(row.id) : null,
        // A renewal Checkout lasts until the row's deadline at most; a checkout row's until its own expiry.
        expiresAt:
          status !== "open"
            ? null
            : renewal
              ? row.expiresAt
              : row.checkoutExpiresAt,
      };
    },
    async getAuthorization(paymentIntentId): Promise<Authorization> {
      const row = await requestRow(
        requestIdOf("pi", paymentIntentId),
        currency,
      );
      if (row.origin !== "checkout") {
        return renewalAuthorization(paymentIntentId, row);
      }
      const status = piStatusOf(row);
      const refunded = await returned(row.id, "buyer_refund", "re_fake_");
      const authorizedAt =
        row.status === "checkout_pending" ? new Date() : row.authorizedAt;
      return {
        paymentIntentId,
        status,
        amountCents: row.amountTotalCents,
        currency: row.currency,
        applicationFeeCents: null,
        destination: null,
        transferGroup: transferGroupFor(row.id),
        onBehalfOf: null,
        chargeId: `ch_fake_${row.id}`,
        riskLevel: "normal",
        amountRefundedCents: refunded.cents,
        refundId: refunded.id,
        captureMethod: "manual",
        metadataRequestId: row.id,
        authorizedAt,
        captureBefore: authorizedAt
          ? new Date(authorizedAt.getTime() + HOLD_MS)
          : null,
        requestId: row.id,
        ...savedCardOf(row),
      };
    },
    async capture(paymentIntentId) {
      requestIdOf("pi", paymentIntentId);
      return { ok: true };
    },
    async cancel(paymentIntentId) {
      requestIdOf("pi", paymentIntentId);
      return { ok: true };
    },
    async createTransfer({ requestId }) {
      // Stateless (07 D35): the caller records the transfer on its money_movement row, which findTransfers reads back.
      if (!isUuid(requestId)) throw new Error("fake driver: not a request id");
      return { ok: true, transferId: `tr_fake_${requestId}` };
    },
    async findTransfers(requestId) {
      await requestRow(requestId, currency);
      return transfersOf(requestId);
    },
    async refund({ requestId, paymentIntentId }) {
      // The request's own PaymentIntent, on this account only (07 D95); the caller records the refund on its row.
      if (requestIdOf("pi", paymentIntentId) !== requestId) {
        throw new Error("fake driver: not the request's PaymentIntent");
      }
      await requestRow(requestId, currency);
      return {
        ok: true,
        refundId: `re_fake_${requestId}`,
        status: "succeeded",
      };
    },
    async reverseTransfer({ requestId }) {
      if (!isUuid(requestId)) throw new Error("fake driver: not a request id");
      await requestRow(requestId, currency);
      return { ok: true, reversalId: `trr_fake_${requestId}` };
    },
    async detachPaymentMethod(paymentMethodId) {
      // Stateless: a detach always succeeds, a second one too (Stripe's already-detached is ok, 07 D125).
      requestIdOf("pm", paymentMethodId);
      return { ok: true };
    },
    async chargeRenewal({ requestId }) {
      // Every call succeeds (02 §5.8); faults live only in the [int] scripted double.
      await requestRow(requestId, currency);
      return {
        ok: true,
        paymentIntentId: `pi_fake_${requestId}`,
        chargeId: `ch_fake_${requestId}`,
      };
    },
    async findRenewalPayments({ requestId }) {
      // Derived from the row: a paid renewal row's PaymentIntent, never one for an unpaid row.
      const row = await requestRow(requestId, currency);
      if (row.origin === "checkout" || row.status !== "approved") return [];
      return [
        {
          paymentIntentId: row.paymentIntentId ?? `pi_fake_${row.id}`,
          status: "succeeded",
          amountCents: row.amountTotalCents,
          currency: row.currency,
          chargeId: `ch_fake_${row.id}`,
        },
      ];
    },
    async createRenewalCheckout(i) {
      await requestRow(i.requestId, currency);
      // The attempt is the key's last segment: `renewal-checkout:<id>:<attempt>`.
      const attempt = i.idempotencyKey.split(":").at(-1);
      return {
        sessionId: `cs_fake_${i.requestId}_r${attempt}`,
        url: checkoutUrl(i.requestId),
      };
    },
    async expireCheckout(sessionId) {
      const row = await requestRow(requestIdOf("cs", sessionId), currency);
      const complete = row.status === "approved" && row.sessionId === sessionId;
      return { ok: true, status: complete ? "complete" : "expired" };
    },
    async parseWebhook() {
      // Webhooks come only from Stripe; the fake never accepts one (02 §5.8).
      throw new Error("fake driver: webhooks are Stripe-only");
    },
  };
}
