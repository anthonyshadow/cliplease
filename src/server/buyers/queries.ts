import "server-only";
import { desc, eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { license, licenseRequest } from "@/db/schema";
import {
  type RecordStatus,
  recordStatus,
} from "@/lib/licensing/license-record";
import { needsBuyer, type RenewalView } from "@/lib/renewals/display";
import { normalizeEmail } from "@/lib/validation/email";
import { isUuid } from "@/lib/validation/uuid";
import type { SessionUser } from "../auth/session";
import {
  type BuyerLicense,
  readBuyerLicense,
} from "../licensing/buyer-license";
import { loadRenewalViews } from "../renewals/view";
import { rethrowRedacted } from "../rethrow-redacted";
import { ownedBy } from "./owned-by";

// My licenses (S30, S31; 03 §7.11, §7.6; 07 D126): a signed-in buyer's licenses, matched by the session's email in its
// stored form (normalizeEmail, which license_request_buyer_email_lower holds every row to) on approved requests only.
// Never through the buyer key: this module doesn't import it (02 §9.5). Every query's error goes through
// rethrowRedacted, since its message would carry the email (02 §9.9, 07 D47). Every term of a renewal chain (every
// exclusive license, 07 D133) is its own row (07 D126, 05 WF-14): the chain's renewal view sits on its current term's
// row (renewal_plan.current_license_id, 07 D134), and the running term's row names a paid upcoming next term (04 §9.37).

/** 03 §7.11: the newest 100 (license_request_buyer_email_created_idx). */
const LIST_LIMIT = 100;

/** One My licenses row (02 §5.14; owner answer Q-192: no amount). Dates are ISO 8601. */
export type BuyerLicenseRow = {
  licenseId: string;
  videoId: string;
  code: string;
  /** The snapshot's, as the record keeps them (07 D71). */
  videoTitle: string;
  creatorHandle: string;
  /** publicStatus at the time of the read (07 D117). */
  status: RecordStatus;
  exclusive: boolean;
  startsAt: string;
  /** null = perpetual. */
  endsAt: string | null;
  /**
   * The chain's renewal view (02 §5.14) on its current term's row; null on its other terms, for a standard license, and
   * a plan-less pre-0005 dev one (Q-217).
   */
  renewal: RenewalView | null;
  /** The chain's paid next term when it hasn't started, on the row of the term it renews (04 §9.37 line 4). */
  nextTerm: { code: string; startsAt: string } | null;
};

/** A license on /licenses/[licenseId] and its two download routes: /l's shape plus its status at the request's time. */
export type BuyerLicenseDetail = BuyerLicense & { status: RecordStatus };

/**
 * The buyer's licenses, at most 100 requests: one row per term (a renewal chain's every term, a standard license);
 * rows whose renewal needs the buyer first, then newest request first (the id breaks a tie).
 */
export async function listBuyerLicenses(
  user: Pick<SessionUser, "email">,
): Promise<BuyerLicenseRow[]> {
  const rows = await db
    .select({
      licenseId: license.id,
      videoId: license.videoId,
      code: license.code,
      videoTitle: sql<string>`${license.snapshot}->'video'->>'title'`,
      creatorHandle: sql<string>`${license.snapshot}->'creator'->>'handle'`,
      exclusive: license.exclusive,
      startsAt: license.startsAt,
      endsAt: license.endsAt,
      revokedAt: license.revokedAt,
      renewalPlanId: license.renewalPlanId,
    })
    .from(licenseRequest)
    .innerJoin(license, eq(license.licenseRequestId, licenseRequest.id))
    .where(ownedBy(user))
    .orderBy(desc(licenseRequest.createdAt), desc(licenseRequest.id))
    .limit(LIST_LIMIT)
    .catch((error: unknown) => rethrowRedacted(error, "buyers.list_failed"));
  const now = new Date();
  const planIds = new Set(rows.flatMap((r) => r.renewalPlanId ?? []));
  const views = await loadRenewalViews(db, [...planIds], now).catch(
    (error: unknown) => rethrowRedacted(error, "buyers.renewals_failed"),
  );
  const byId = new Map(rows.map((r) => [r.licenseId, r]));
  const listed = rows.map(
    ({ revokedAt, startsAt, endsAt, renewalPlanId, ...row }) => {
      const view = renewalPlanId ? views.get(renewalPlanId) : undefined;
      const current = view ? byId.get(view.licenseId) : undefined;
      // The chain's current term starts later, where this one ends: the next term (T16, J9.1).
      const next =
        current &&
        current.licenseId !== row.licenseId &&
        current.startsAt > now &&
        current.startsAt.getTime() === endsAt?.getTime()
          ? current
          : undefined;
      return {
        ...row,
        status: recordStatus({ revokedAt, startsAt, endsAt }, now),
        startsAt: startsAt.toISOString(),
        endsAt: endsAt?.toISOString() ?? null,
        renewal: view?.licenseId === row.licenseId ? view : null,
        nextTerm: next
          ? { code: next.code, startsAt: next.startsAt.toISOString() }
          : null,
      };
    },
  );
  // Rows whose renewal needs the buyer first (04 §9.37); the sort is stable, so each group keeps its order.
  const first = (r: BuyerLicenseRow) =>
    r.renewal !== null && needsBuyer(r.renewal.displayState) ? 0 : 1;
  return listed.toSorted((a, b) => first(a) - first(b));
}

/**
 * The buyer's license `licenseId`, or null for an id that isn't a uuid (checked before the query), an unknown id,
 * another email's license or a request that isn't approved: the same answer for each, so an id tells a guesser nothing.
 */
export async function getBuyerLicense(
  user: Pick<SessionUser, "email">,
  licenseId: string,
): Promise<BuyerLicenseDetail | null> {
  if (!isUuid(licenseId)) return null;
  const found = await readBuyerLicense(
    eq(license.id, licenseId),
    eq(licenseRequest.buyerEmail, normalizeEmail(user.email)),
  ).catch((error: unknown) =>
    rethrowRedacted(error, "buyers.license_read_failed"),
  );
  if (!found) return null;
  return { ...found, status: recordStatus(found.license, new Date()) };
}
