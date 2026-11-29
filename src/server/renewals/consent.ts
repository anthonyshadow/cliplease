import "server-only";
import { and, eq, sql } from "drizzle-orm";
import type { Tx } from "@/db/client";
import { renewalConsent } from "@/db/schema";
import type { NewRenewalConsent } from "@/db/schema/types";

// The renewal consent record (02 §5.13; 03 §3.7b; 07 D114, D121, D129): append-only evidence, written in the
// transaction of the action it records, never a card number. The only update is completeRenewalConsent's single
// completion write when the payment it belongs to succeeds.

/** Every column but the keys: each consent states all of its evidence, null where it has none. */
type RenewalConsentInput = Required<
  Omit<NewRenewalConsent, "id" | "createdAt">
>;

/** Records one consent (02 §5.13) in the caller's transaction. */
export async function recordRenewalConsent(
  tx: Tx,
  i: RenewalConsentInput,
): Promise<{ consentId: string }> {
  const [row] = await tx
    .insert(renewalConsent)
    .values(i)
    .returning({ consentId: renewalConsent.id });
  if (!row) throw new Error("recordRenewalConsent: nothing inserted");
  return row;
}

/**
 * The single completion write (03 §3.7b): the request's auto_renew_on consent gains its plan, its Checkout Session and
 * the card's last 4, each only where still null. Throws when the request has no such consent: a plan never turns
 * auto-renewal on without one (I36).
 */
export async function completeRenewalConsent(
  tx: Tx,
  i: {
    licenseRequestId: string;
    renewalPlanId: string;
    stripeCheckoutSessionId: string | null;
    cardLast4: string | null;
  },
): Promise<{ consentId: string }> {
  const [row] = await tx
    .update(renewalConsent)
    .set({
      renewalPlanId: sql`coalesce(${renewalConsent.renewalPlanId}, ${i.renewalPlanId}::uuid)`,
      stripeCheckoutSessionId: sql`coalesce(${renewalConsent.stripeCheckoutSessionId}, ${i.stripeCheckoutSessionId})`,
      cardLast4: sql`coalesce(${renewalConsent.cardLast4}, ${i.cardLast4})`,
    })
    .where(
      and(
        eq(renewalConsent.licenseRequestId, i.licenseRequestId),
        eq(renewalConsent.kind, "auto_renew_on"),
      ),
    )
    .returning({ consentId: renewalConsent.id });
  if (!row) {
    throw new Error(
      "completeRenewalConsent: the request has no opt-in consent",
    );
  }
  return row;
}
