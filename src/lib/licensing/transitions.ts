import type { LicenseRequestStatus, PaymentAction } from "@/lib/domain/values";

// The license request state table (02 §5.7; 03 §5.1; 07 §2.2, D117). Pure: the state machine (src/server/licensing/
// state-machine.ts) is its only writer. A renewal row (origin auto_renewal or manual_renewal) starts in renewal_pending
// and leaves it only through the three renewal events; no checkout event moves it, and no renewal event moves a
// checkout row.

/** What can happen to a request (07 §2.2). Not a database value, so not in values.ts. */
export const LICENSE_REQUEST_EVENTS = [
  "authorized",
  "checkout_expired",
  "checkout_failed",
  "amount_mismatch",
  "hold_too_short",
  "video_unavailable",
  "captured",
  "capture_failed",
  "declined",
  "expired",
  // Renewal rows (07 D117): sent from P22d on
  "renewal_paid",
  "renewal_failed",
  "renewal_canceled",
] as const;

export type LicenseRequestEvent = (typeof LICENSE_REQUEST_EVENTS)[number];

/** From each status, the status each event leads to; an event a status doesn't list is ignored there (03 T13). */
export const TRANSITIONS: Record<
  LicenseRequestStatus,
  Partial<Record<LicenseRequestEvent, LicenseRequestStatus>>
> = {
  checkout_pending: {
    authorized: "awaiting_approval",
    checkout_expired: "abandoned",
    checkout_failed: "abandoned",
    amount_mismatch: "abandoned",
    hold_too_short: "abandoned",
    video_unavailable: "abandoned",
  },
  awaiting_approval: {
    captured: "approved",
    capture_failed: "capture_failed",
    declined: "declined",
    expired: "expired",
  },
  approved: {},
  declined: {},
  expired: {},
  abandoned: {},
  capture_failed: {},
  renewal_pending: {
    renewal_paid: "approved",
    renewal_failed: "renewal_failed",
    renewal_canceled: "renewal_canceled",
  },
  renewal_canceled: {},
  renewal_failed: {},
};

/** Where `event` takes a request in status `from`, or null when it doesn't apply there. */
export function nextStatus(
  from: LicenseRequestStatus,
  event: LicenseRequestEvent,
): LicenseRequestStatus | null {
  return TRANSITIONS[from][event] ?? null;
}

/** The statuses nothing leaves (03 §5.1; 07 D117): the five endings and the two renewal endings. */
const TERMINAL: ReadonlySet<LicenseRequestStatus> = new Set([
  "approved",
  "declined",
  "expired",
  "abandoned",
  "capture_failed",
  "renewal_canceled",
  "renewal_failed",
]);

export function isTerminal(status: LicenseRequestStatus): boolean {
  return TERMINAL.has(status);
}

/**
 * The endings that never charge and leave no license (03 T3, T7–T10, T14): Stripe saying their PaymentIntent succeeded
 * is money moved late (OQ-12), and a card they saved for auto-renewal is detached (07 D115).
 */
export const NOT_CHARGED: ReadonlySet<LicenseRequestStatus> = new Set([
  "declined",
  "expired",
  "capture_failed",
  "abandoned",
]);

/** status_reason of a renewal_failed row (07 D117): text, not a pgEnum. */
export const RENEWAL_FAILED_REASONS = [
  "payment_failed",
  "creator_unavailable",
  "needs_new_card",
  "needs_authentication",
] as const;
export type RenewalFailedReason = (typeof RENEWAL_FAILED_REASONS)[number];

/** status_reason of a renewal_canceled row (07 D117): text, not a pgEnum. */
export const RENEWAL_CANCELED_REASONS = [
  "auto_renew_off",
  "price_increase_not_accepted",
  "license_revoked",
  "video_unavailable",
  "not_paid",
  "superseded",
  /** The creator changed the renewal price while the buyer's own renewal was open (owner answer Q-250). */
  "price_changed",
] as const;
export type RenewalCanceledReason = (typeof RENEWAL_CANCELED_REASONS)[number];

/** A request's status as a page names it: a stored one, or 'processing' while a claim is in flight (07 D26). */
export type DisplayStatus = LicenseRequestStatus | "processing";

/** 07 D81: an auto_approve request that hasn't fallen back to its creator (the server's SQL is autoApproveOpen). */
export function isAutoApproveOpen(r: {
  autoApprove: boolean;
  autoApproveFallbackAt: Date | null;
}): boolean {
  return r.autoApprove && r.autoApproveFallbackAt === null;
}

/**
 * 07 D81: an auto_approve request whose automatic approval may still run — waiting, auto-approve open, before its
 * deadline; a claim doesn't change it (the system's capture reads Processing… too).
 */
export function isAutoApproving(r: {
  status: LicenseRequestStatus;
  autoApprove: boolean;
  autoApproveFallbackAt: Date | null;
  overdue: boolean;
}): boolean {
  return r.status === "awaiting_approval" && isAutoApproveOpen(r) && !r.overdue;
}

/**
 * What the request pages show (07 D26, D81; owner answer Q-142 a): 'processing' while any claim (capture, decline or
 * expire) holds a waiting request, even past its deadline; 'expired' for an unclaimed waiting request at or past its
 * deadline, so its actions go while the lazy expiry runs; 'processing' too while its automatic approval may still run
 * (isAutoApproving), so the creator gets no buttons; else the stored status. `overdue` comes from the database's clock,
 * the one the claims read (never the render's, 02 §4.4 rule 3). "Not charged" copy reads the stored status only (07
 * D25).
 */
export function displayStatus(r: {
  status: LicenseRequestStatus;
  paymentAction: PaymentAction | null;
  overdue: boolean;
  autoApprove: boolean;
  autoApproveFallbackAt: Date | null;
}): DisplayStatus {
  if (r.status !== "awaiting_approval") return r.status;
  if (r.paymentAction) return "processing";
  if (r.overdue) return "expired";
  return isAutoApproving(r) ? "processing" : r.status;
}

/**
 * The status a page shows (07 D26): 'processing' while a claim on an awaiting_approval row is in flight (even past its
 * deadline), 'expired' for an awaiting_approval row at or past its deadline with no claim, else the stored status.
 */
export function effectiveStatus(
  r: {
    status: LicenseRequestStatus;
    expiresAt: Date | null;
    paymentAction: PaymentAction | null;
  },
  now: Date,
): DisplayStatus {
  if (r.status !== "awaiting_approval") return r.status;
  if (r.paymentAction) return "processing";
  if (r.expiresAt && now >= r.expiresAt) return "expired";
  return r.status;
}
