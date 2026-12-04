import "server-only";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { renewalPlan } from "@/db/schema";
import type { Currency } from "@/lib/domain/values";
import { writeAudit } from "../audit";
import type { Actor } from "../auth/actor";
import type { PaymentsEvent } from "../payments/driver";
import { updatePlanCard } from "./plan";

// A saved card the network updated (02 §8.1; 07 D120): Stripe's `payment_method.automatically_updated`, or the dev
// /dev/fake-card-update page's synthetic one (owner answer Q-231). Never a payments call.

export type CardUpdateEvent = Extract<
  PaymentsEvent,
  { type: "payment_method.automatically_updated" }
>;

/**
 * Applies card update `e` to the plan that charges its payment method now (renewal_plan_payment_method_idx), read
 * under the plan lock: the brand, last 4 and expiry, audited `renewal_plan.card_updated`. A brand change (Stripe's
 * previous brand differs) also sets card_reconfirm_required_at, so the next charge slot asks the buyer to confirm (07
 * D120), audited `renewal_plan.card_reconfirm_required` (an admin flag). No plan → `ignored`; the plan of another
 * platform account → `currency_mismatch` (the webhook audits it, owner answer Q-278). Audit data holds the plan and
 * brands only, never a card number or an email.
 */
export async function applyPaymentMethodUpdate(
  e: CardUpdateEvent,
  platformCurrency: Currency,
  a: Actor,
): Promise<
  | { outcome: "ignored" }
  | { outcome: "processed" | "currency_mismatch"; planId: string }
> {
  const brandChanged =
    e.previousBrand !== null && e.previousBrand !== e.card.brand;
  return db.transaction(async (tx) => {
    // The plan that charges this card now, locked (renewal_plan_payment_method_idx).
    const [plan] = await tx
      .select({ id: renewalPlan.id, currency: renewalPlan.currency })
      .from(renewalPlan)
      .where(eq(renewalPlan.stripePaymentMethodId, e.paymentMethodId))
      .for("update");
    if (!plan) return { outcome: "ignored" };
    if (plan.currency !== platformCurrency) {
      return { outcome: "currency_mismatch", planId: plan.id };
    }
    await updatePlanCard(tx, plan.id, {
      card: { paymentMethodId: e.paymentMethodId, ...e.card },
      ...(brandChanged && { reconfirmRequiredAt: new Date() }),
    });
    await writeAudit(tx, a, {
      action: "renewal_plan.card_updated",
      entityType: "renewal_plan",
      entityId: plan.id,
      data: { brand: e.card.brand, source: "network_update" },
    });
    if (brandChanged) {
      await writeAudit(tx, a, {
        action: "renewal_plan.card_reconfirm_required",
        entityType: "renewal_plan",
        entityId: plan.id,
        data: { previousBrand: e.previousBrand, brand: e.card.brand },
      });
    }
    return { outcome: "processed", planId: plan.id };
  });
}
