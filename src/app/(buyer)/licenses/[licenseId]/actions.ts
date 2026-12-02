"use server";

import { refresh } from "next/cache";
import { notFound, redirect } from "next/navigation";
import { z } from "zod";
import { formatPostDate } from "@/lib/format";
import { RENEWAL_COPY } from "@/lib/renewals/display";
import { type ActionError, type ActionResult, formError } from "@/lib/result";
import { myLicensePath } from "@/lib/urls";
import { toBuyerActor } from "@/server/auth/actor";
import { requireUser } from "@/server/auth/session";
import { startRenewalCheckout } from "@/server/renewals/checkout";
import { declineRenewalPrice as decline } from "@/server/renewals/proposals";
import { turnOffAutoRenew as turnOff } from "@/server/renewals/turn-off";
import { requestContext } from "@/server/request-context";
import { redactErrors } from "@/server/rethrow-redacted";

/** Each field on its own: a malformed one is left out, never the other with it. */
const RenewalCheckoutInput = z.object({
  autoRenew: z.enum(["on", "off"]).optional().catch(undefined),
  /** The total Renew now / Renew for showed; Pay now posts none (its row's amount is locked). */
  expectedTotalCents: z.coerce
    .number()
    .int()
    .nonnegative()
    .optional()
    .catch(undefined),
});

/**
 * A renewal Checkout for the signed-in buyer's license `licenseId` (04 §9.37, §11.11; 05 §4.10 callouts 12–16; 07 D120,
 * D121, D122, D126; 03 T20): Pay now while the chain's automatic row needs the buyer, else Renew now or Renew for with
 * the form's box ("Renew automatically …") and the total the page showed (a price changed since is refused, owner
 * answer Q-250; Pay now posts neither), the address and user agent going into the consents. The domain call re-checks
 * the email, the window and the video; then the buyer goes to Checkout (a client navigation; a 303 only for a form
 * posted without JS). Otherwise the refusal, for the panel's banner.
 */
export async function payRenewalNow(
  licenseId: string,
  _state: ActionError | null,
  formData: FormData,
): Promise<ActionError | null> {
  return redactErrors("renewals.checkout_start_failed", async () => {
    const id = String(licenseId);
    const user = await requireUser(myLicensePath(id));
    const form = RenewalCheckoutInput.parse({
      autoRenew: formData.get("autoRenew") ?? undefined,
      expectedTotalCents: formData.get("expectedTotalCents") ?? undefined,
    });
    const result = await startRenewalCheckout(
      toBuyerActor(user),
      {
        licenseId: id,
        autoRenew: form.autoRenew === "on",
        expectedTotalCents: form.expectedTotalCents,
      },
      await requestContext(),
    );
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

const TurnOffInput = z.object({
  licenseId: z.uuid(),
  /** The OQ-47 warning confirmed (07 D121): only TurnOffAutoRenewSheet's confirm sends it. */
  confirmedWarning: z.literal(true),
});

/**
 * Turn off auto-renewal (04 §9.22, §11.11; 07 D121; OQ-47): the signed-in buyer's license `licenseId`, after the
 * warning; the address and user agent go into the consent row. Returns the toast's words; a charge still running after
 * the wait is a refusal to try again. The page refreshes.
 */
export async function turnOffAutoRenew(input: {
  licenseId: string;
  confirmedWarning: true;
}): Promise<ActionResult<{ message: string }>> {
  return redactErrors("renewals.turn_off_failed", async () => {
    const parsed = TurnOffInput.safeParse(input);
    if (!parsed.success) notFound();
    const user = await requireUser(myLicensePath(parsed.data.licenseId));
    const result = await turnOff(
      toBuyerActor(user),
      parsed.data,
      await requestContext(),
    );
    if (!result.ok) {
      if (result.reason === "not_found") notFound();
      return formError(result.reason, RENEWAL_COPY.turnOff.charging);
    }
    refresh();
    return {
      ok: true,
      data: {
        message: result.renewalAlreadyPaid
          ? RENEWAL_COPY.turnOff.alreadyPaid
          : RENEWAL_COPY.turnOff.done(formatPostDate(result.endsAt)),
      },
    };
  });
}
