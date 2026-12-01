"use server";

import { refresh } from "next/cache";
import { notFound, redirect } from "next/navigation";
import { z } from "zod";
import { RENEWAL_COPY } from "@/lib/renewals/display";
import { type ActionError, type ActionResult, formError } from "@/lib/result";
import { myLicensePath } from "@/lib/urls";
import { toBuyerActor } from "@/server/auth/actor";
import { requireUser } from "@/server/auth/session";
import { startRenewalCheckout } from "@/server/renewals/checkout";
import { declineRenewalPrice as decline } from "@/server/renewals/proposals";
import { requestContext } from "@/server/request-context";
import { redactErrors } from "@/server/rethrow-redacted";

/**
 * Pay now (04 §9.37; 05 §4.10 callout 12; 07 D120, D126): the signed-in buyer's recovery Checkout for license
 * `licenseId`'s chain. The domain call re-checks the email; then the buyer goes to Checkout (a client navigation; a 303
 * only for a form posted without JS). Otherwise the refusal, for the panel's banner.
 */
export async function payRenewalNow(
  licenseId: string,
  _state: ActionError | null,
): Promise<ActionError | null> {
  return redactErrors("renewals.checkout_start_failed", async () => {
    const id = String(licenseId);
    const user = await requireUser(myLicensePath(id));
    const result = await startRenewalCheckout(toBuyerActor(user), {
      licenseId: id,
    });
    if (result.ok) redirect(result.url);
    return formError(result.reason, RENEWAL_COPY.payNow.refused[result.reason]);
  });
}

const DeclineInput = z.object({
  licenseId: z.uuid(),
  proposalId: z.uuid(),
  /** The decline notice's acknowledgement (07 D137): only its confirm button sends it. */
  acknowledgedAutoRenewOff: z.literal(true),
});

/**
 * Decline and turn off auto-renewal (04 §11.11; 07 D137; owner answer Q-239): the signed-in buyer declines the new
 * renewal price `proposalId` on license `licenseId`'s page, with the request's address and user agent for the consent
 * row. The page refreshes either way; an answered or replaced price change is 04 §11.10's not-actionable refusal.
 */
export async function declineRenewalPrice(input: {
  licenseId: string;
  proposalId: string;
  acknowledgedAutoRenewOff: true;
}): Promise<ActionResult> {
  return redactErrors("renewals.price_decline_failed", async () => {
    const parsed = DeclineInput.safeParse(input);
    if (!parsed.success) notFound();
    const { licenseId, ...answer } = parsed.data;
    const user = await requireUser(myLicensePath(licenseId));
    const result = await decline(
      toBuyerActor(user),
      answer,
      await requestContext(),
    );
    if (!result.ok && result.reason === "not_found") notFound();
    refresh();
    return result.ok
      ? { ok: true, data: undefined }
      : formError(result.reason, RENEWAL_COPY.declineNotice.notActionable);
  });
}
