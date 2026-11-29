import "server-only";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { license, licenseRequest } from "@/db/schema";
import { NOT_CHARGED } from "@/lib/licensing/transitions";
import { writeAudit } from "../audit";
import type { Actor } from "../auth/actor";
import { errorName, logEvent } from "../log";
import { detachPaymentMethod, getAuthorization } from "../payments";

// A saved card's life (02 §5.13, §9.16; 07 D115, D125; I41): a card saved by an auto-renewal opt-in is detached when its
// request ends without a license. Best effort, after commit: it never throws and never changes a status; a failure is
// audited for the admin's Events (renewal_plan.pm_detach_failed). The `{ planId }` form (turning off, a chain's end) is
// P22g's.

const RENEWALS: Actor = { kind: "system", source: "renewals" };

/**
 * Detaches the card request `requestId` saved for auto-renewal, once it ended without a license: an opted-in checkout
 * row with a PaymentIntent, in one of NOT_CHARGED, and no license. The card's id comes from the authorization (no column
 * holds it before a plan exists). A read that throws, or a detach that fails, writes renewal_plan.pm_detach_failed on
 * the request with its code.
 */
export async function detachSavedCard({
  requestId,
}: {
  requestId: string;
}): Promise<void> {
  try {
    const [row] = await db
      .select({
        currency: licenseRequest.currency,
        origin: licenseRequest.origin,
        autoRenewOptIn: licenseRequest.autoRenewOptIn,
        status: licenseRequest.status,
        paymentIntentId: licenseRequest.stripePaymentIntentId,
        licensed: sql<boolean>`exists (select 1 from ${license} l where l.license_request_id = ${licenseRequest.id})`,
      })
      .from(licenseRequest)
      .where(eq(licenseRequest.id, requestId));
    if (
      !row?.paymentIntentId ||
      row.origin !== "checkout" ||
      !row.autoRenewOptIn ||
      row.licensed ||
      !NOT_CHARGED.has(row.status)
    ) {
      return;
    }
    const failed = (paymentMethodId: string | null, code: string) =>
      writeAudit(db, RENEWALS, {
        action: "renewal_plan.pm_detach_failed",
        entityType: "license_request",
        entityId: requestId,
        data: { paymentMethodId, code },
      });
    let paymentMethodId: string | null;
    try {
      ({ paymentMethodId } = await getAuthorization(
        row.currency,
        row.paymentIntentId,
      ));
    } catch {
      await failed(null, "authorization_read_failed");
      return;
    }
    if (!paymentMethodId) return;
    const outcome = await detachPaymentMethod(row.currency, paymentMethodId);
    if (!outcome.ok) await failed(paymentMethodId, outcome.code);
  } catch (error) {
    logEvent("warn", "renewals.pm_detach_error", {
      requestId,
      error: errorName(error),
    });
  }
}
