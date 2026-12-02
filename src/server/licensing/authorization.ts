import "server-only";
import type { LicenseRequest } from "@/db/schema/types";
import type { Authorization } from "../payments/driver";
import { transferGroupFor } from "../payments/keys";

// The D32 asserts on a held PaymentIntent (07 D32, as amended by D74 and D95): a platform charge for the request's own
// total in its own currency, captured by hand, with no Connect routing (separate charges and transfers). An auto-renewal
// opt-in's card is saved for off-session use with its Customer, and only an opt-in's (07 D115, D125). Payouts are not
// checked: a buyer can pay before the creator sets them up (07 D74).

/** What `auth` and its session's currency get wrong about request `row`, by field name; empty when it may be held. */
export function authorizationMismatches(
  row: Pick<
    LicenseRequest,
    "id" | "amountTotalCents" | "currency" | "autoRenewOptIn"
  >,
  auth: Authorization,
  sessionCurrency: string | null,
): string[] {
  return failing([
    ["amountCents", auth.amountCents === row.amountTotalCents],
    ["currency", auth.currency === row.currency],
    ["sessionCurrency", sessionCurrency === row.currency],
    ["captureMethod", auth.captureMethod === "manual"],
    ...routingChecks(row.id, auth),
    ...savedCardChecks(row.autoRenewOptIn, auth),
  ]);
}

/**
 * What a succeeded renewal payment gets wrong about renewal row `row` (07 D120; owner answer Q-232), by field name:
 * succeeded, the row's amount and currency, captured automatically (charged now, no hold), the same Connect routing as
 * any request's, and the chain's Customer. Empty when it may be recorded.
 */
export function renewalPaymentMismatches(
  row: Pick<LicenseRequest, "id" | "amountTotalCents" | "currency"> & {
    customerId: string | null;
  },
  auth: Authorization,
): string[] {
  return failing([
    ["status", auth.status === "succeeded"],
    ["amountCents", auth.amountCents === row.amountTotalCents],
    ["currency", auth.currency === row.currency],
    ["captureMethod", auth.captureMethod === "automatic"],
    ...routingChecks(row.id, auth),
    // A chain with no Customer yet (never on: a manual renewal, P22g) takes the payment's; the request id binds it.
    [
      "customerId",
      row.customerId === null || auth.customerId === row.customerId,
    ],
  ]);
}

type Check = [field: string, ok: boolean];

const failing = (checks: Check[]): string[] =>
  checks.filter(([, ok]) => !ok).map(([field]) => field);

/** The request's own metadata and transfer group, and no Connect routing: a platform charge (07 D74). */
function routingChecks(requestId: string, auth: Authorization): Check[] {
  return [
    ["metadataRequestId", auth.metadataRequestId === requestId],
    ["applicationFeeCents", auth.applicationFeeCents === null],
    ["destination", auth.destination === null],
    ["onBehalfOf", auth.onBehalfOf === null],
    ["transferGroup", auth.transferGroup === transferGroupFor(requestId)],
  ];
}

/** The saved card's asserts (07 D115, D125): an opt-in's is saved off-session with its Customer; no other row saves one. */
function savedCardChecks(optedIn: boolean, auth: Authorization): Check[] {
  return optedIn
    ? [
        ["setupFutureUsage", auth.setupFutureUsage === "off_session"],
        ["customerId", auth.customerId !== null],
        ["paymentMethodId", auth.paymentMethodId !== null],
      ]
    : [["setupFutureUsage", auth.setupFutureUsage === null]];
}
