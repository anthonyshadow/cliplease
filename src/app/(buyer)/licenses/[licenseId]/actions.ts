"use server";

import { redirect } from "next/navigation";
import { RENEWAL_COPY } from "@/lib/renewals/display";
import { type ActionError, formError } from "@/lib/result";
import { myLicensePath } from "@/lib/urls";
import { toBuyerActor } from "@/server/auth/actor";
import { requireUser } from "@/server/auth/session";
import { startRenewalCheckout } from "@/server/renewals/checkout";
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
