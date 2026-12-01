"use server";

import { refresh } from "next/cache";
import { notFound } from "next/navigation";
import { z } from "zod";
import { formatMoney, formatPostDate } from "@/lib/format";
import {
  CREATOR_LICENSE_COPY,
  RENEWAL_PRICE_FIELD,
  renewalPriceInvalidMessage,
  renewalPriceSavedLine,
} from "@/lib/renewals/creator-copy";
import { type ActionResult, fieldError, formError } from "@/lib/result";
import { creatorLicensePath } from "@/lib/urls";
import { requireCreator, toActor } from "@/server/auth/session";
import { proposeRenewalPrice as propose } from "@/server/renewals/proposals";
import { redactErrors } from "@/server/rethrow-redacted";

const COPY = CREATOR_LICENSE_COPY.editor;

/** The field the editor's refusals go under. */
const FIELD = RENEWAL_PRICE_FIELD;

/** The boundary (02 §6.1): the domain checks the currency's minimum, whole dollars and the total again. */
const ProposeInput = z.object({
  licenseId: z.uuid(),
  licensePriceCents: z.number().int().nonnegative().max(99_999_999),
  confirmExtension: z.boolean().optional(),
});

/** What saving did, with its result line; or the free extension the creator must confirm first (Q-240). */
export type ProposeRenewalPriceOutcome =
  | { kind: "saved"; line: string }
  | {
      kind: "confirm_extension";
      /** CREATOR_LICENSE_COPY.editor.extension.body's three values, formatted on the server. */
      renewalDate: string;
      extendTo: string;
      total: string;
    };

/**
 * Save renewal price on /dashboard/licenses/[licenseId] (04 §9.38; 07 D119, D127; owner answers Q-239, Q-240): the
 * creator's new license price for the chain, recomputed and checked on the server. A short notice comes back as
 * `confirm_extension` until the creator confirms it; a save refreshes the page and returns 04 §11.12's result line.
 */
export async function proposeRenewalPrice(input: {
  licenseId: string;
  licensePriceCents: number;
  confirmExtension?: boolean;
}): Promise<ActionResult<ProposeRenewalPriceOutcome>> {
  return redactErrors("renewal.price_propose_failed", async () => {
    const parsed = ProposeInput.safeParse(input);
    if (!parsed.success) notFound();
    const { licenseId } = parsed.data;
    const ctx = await requireCreator(creatorLicensePath(licenseId));
    const result = await propose(toActor(ctx), parsed.data);
    if (result.ok) {
      refresh();
      return {
        ok: true,
        data: { kind: "saved", line: renewalPriceSavedLine(result) },
      };
    }
    if (result.reason === "not_found") notFound();
    switch (result.reason) {
      case "invalid_price":
        return fieldError(
          result.invalid,
          FIELD,
          renewalPriceInvalidMessage(result.invalid, result.currency),
        );
      case "same_price":
        return fieldError("same_price", FIELD, COPY.errors.same);
      case "plan_reserved":
        refresh();
        return formError(
          "plan_reserved",
          CREATOR_LICENSE_COPY.renewal.reserved,
        );
      case "plan_ended":
        refresh();
        return formError("plan_ended", COPY.errors.failed);
      case "renewal_in_progress":
        return formError(
          "renewal_in_progress",
          COPY.errors.inProgress(formatPostDate(result.renewalDate)),
        );
      case "confirm_extension":
        return {
          ok: true,
          data: {
            kind: "confirm_extension",
            renewalDate: formatPostDate(result.renewalDate),
            extendTo: formatPostDate(result.extendTo),
            total: formatMoney(result.price.totalCents, result.price.currency),
          },
        };
    }
  });
}
