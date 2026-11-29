"use server";

import { redirect } from "next/navigation";
import { StartCheckoutSchema } from "@/lib/validation/checkout";
import { getSessionUser } from "@/server/auth/session";
import { createLicenseRequest } from "@/server/licensing/requests";
import {
  type StartCheckoutRefusal,
  startCheckoutFieldErrors,
  startCheckoutFields,
  startCheckoutRefusal,
} from "@/server/licensing/start-checkout-form";
import { requestContext } from "@/server/request-context";
import { redactErrors } from "@/server/rethrow-redacted";

/**
 * The license page's Request license (02 §6.1; 07 D31, D114): the server prices and saves the request (with the
 * auto-renewal opt-in's session check), then the buyer goes to Checkout (a client navigation; a 303 only for a form
 * posted without JS). Otherwise the reason, for the page's banner.
 */
export async function startCheckout(
  formData: FormData,
): Promise<StartCheckoutRefusal> {
  return redactErrors("license_request.start_failed", async () => {
    const parsed = StartCheckoutSchema.safeParse(startCheckoutFields(formData));
    if (!parsed.success) return startCheckoutFieldErrors(parsed.error);
    // The session only for an opt-in (04 §9.36): a buyer who doesn't tick the box is never asked for one.
    const result = await createLicenseRequest(parsed.data, {
      ...(await requestContext()),
      sessionUser: parsed.data.autoRenew ? await getSessionUser() : null,
    });
    if (result.ok) redirect(result.checkoutUrl);
    return startCheckoutRefusal(result);
  });
}
