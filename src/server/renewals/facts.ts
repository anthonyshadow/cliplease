import "server-only";
import { eq, sql } from "drizzle-orm";
import type { db } from "@/db/client";
import { license, licenseRequest, renewalPlan } from "@/db/schema";
import type { RenewalEmailData } from "@/emails/renewal-copy";
import type { TermKey } from "@/lib/domain/values";
import { formatEmailDateTime, formatPostDate } from "@/lib/format";
import { renewalPriceOf } from "@/lib/renewals/display";
import {
  type RenewalReminderMode,
  renewalReminderMode,
} from "@/lib/renewals/reminders";
import { myLicensePath } from "@/lib/urls";
import { env } from "../env";
import { loadRenewalViews } from "./view";

// What a renewal email states (07 D123; docs/08 §6), read when it is sent: the chain's view as My licenses shows it
// (loadRenewalViews: the locked or current price, the open increase, auto-renewal), plus the facts only an email needs
// (the recipient, the buyer's zone, the saved card's brand and last 4). Never stored in email_log.

type Reader = Pick<typeof db, "select" | "selectDistinctOn">;

export type RenewalFacts = {
  data: RenewalEmailData;
  mode: RenewalReminderMode;
  /** The plan's buyer_email (07 D123). */
  recipientEmail: string;
  /** The creator's handle and the term's length, as the view reads them. */
  handle: string;
  termKey: TermKey;
};

/**
 * The renewal facts of license `licenseId`, which must still be its chain's current term: null when it has no chain,
 * no end, or a newer term took over (the notice became obsolete). The date is the term's end, the renewal date (07
 * D134), in the zone of the term's own request; the price renewalPriceOf's, as My licenses states it.
 */
export async function loadRenewalFacts(
  q: Reader,
  licenseId: string,
): Promise<RenewalFacts | null> {
  const [row] = await q
    .select({
      code: license.code,
      title: sql<string>`${license.snapshot}->'video'->>'title'`,
      endsAt: license.endsAt,
      planId: renewalPlan.id,
      currentLicenseId: renewalPlan.currentLicenseId,
      timeZone: licenseRequest.buyerTimeZone,
      recipientEmail: renewalPlan.buyerEmail,
      cardBrand: renewalPlan.cardBrand,
      cardLast4: renewalPlan.cardLast4,
      cardReconfirmRequiredAt: renewalPlan.cardReconfirmRequiredAt,
    })
    .from(license)
    .innerJoin(licenseRequest, eq(licenseRequest.id, license.licenseRequestId))
    .innerJoin(renewalPlan, eq(renewalPlan.id, license.renewalPlanId))
    .where(eq(license.id, licenseId));
  if (!row?.endsAt) return null;
  const view = (await loadRenewalViews(q, [row.planId], new Date())).get(
    row.planId,
  );
  // The term the steps queued it for must still be the chain's current term (renewal_plan.current_license_id), and the
  // view the one of that term.
  const price = view && renewalPriceOf(view);
  if (
    row.currentLicenseId !== licenseId ||
    view?.licenseId !== licenseId ||
    !price
  ) {
    return null;
  }
  const zoned = (at: Date) => formatEmailDateTime(at, row.timeZone);
  const change = view.pendingChange;
  return {
    data: {
      renewalDay: formatPostDate(row.endsAt),
      card: row.cardLast4
        ? { brand: row.cardBrand, last4: row.cardLast4 }
        : null,
      facts: {
        licenseCode: row.code,
        videoTitle: row.title,
        autoRenew: view.autoRenew,
        date: zoned(row.endsAt),
        renewalPrice: price,
        pendingChange: change && {
          newPrice: change.newPrice,
          respondBy: change.respondBy
            ? zoned(new Date(change.respondBy))
            : null,
        },
        reservedUntil: view.reservationEndsAt
          ? zoned(new Date(view.reservationEndsAt))
          : null,
        manageUrl: `${env.APP_URL}${myLicensePath(licenseId)}`,
      },
    },
    mode: renewalReminderMode({
      autoRenew: view.autoRenew,
      cardReconfirmRequired: row.cardReconfirmRequiredAt !== null,
    }),
    recipientEmail: row.recipientEmail,
    handle: view.creatorHandle,
    termKey: view.termKey,
  };
}
