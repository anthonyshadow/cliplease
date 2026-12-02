import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { cache } from "react";
import {
  type RenewalCheckoutLine,
  RenewalPanel,
} from "@/components/buyer/renewal-panel";
import {
  LICENSE_FACTS_CARD,
  LicenseFacts,
} from "@/components/cleared/license-facts";
import { LicenseFiles } from "@/components/cleared/license-files";
import { AutoRefresh } from "@/components/layout/auto-refresh";
import { CopyLinkField } from "@/components/ui/copy-link-field";
import { StatusPill } from "@/components/ui/status-pill";
import { ToastOnMount } from "@/components/ui/toast";
import { BackLink } from "@/components/videos/back-link";
import { formatLicenseDate, formatMoney } from "@/lib/format";
import { INBOX_COPY } from "@/lib/licensing/inbox";
import {
  isDownloadFailed,
  LICENSE_RECORD_COPY,
  licenseStatusPill,
} from "@/lib/licensing/license-record";
import { PRIVATE_PAGE } from "@/lib/private-page";
import { renewalCheckoutReturn } from "@/lib/renewals/checkout-return";
import {
  RENEWAL_COPY,
  renewalHasPrimary,
  renewOfferOf,
} from "@/lib/renewals/display";
import { originalExtension } from "@/lib/upload/limits";
import {
  myLicenseDownloadPath,
  myLicensePath,
  myLicensesPath,
  verifyPath,
} from "@/lib/urls";
import { getSessionUser, requireUser } from "@/server/auth/session";
import { getBuyerLicense } from "@/server/buyers/queries";
import { env } from "@/server/env";
import { afterResponse } from "@/server/licensing/effects";
import {
  manualRenewalStoppedForPrice,
  type RenewalReturn,
  reconcileRenewalCheckoutReturn,
} from "@/server/renewals/checkout";
import { runRenewalStepsForPlan } from "@/server/renewals/cron";
import { settleEndedChain } from "@/server/renewals/reservation";
import { licenseRenewalView } from "@/server/renewals/view";
import { payRenewalNow } from "./actions";

const COPY = LICENSE_RECORD_COPY.myLicenses;
const BUYER = LICENSE_RECORD_COPY.buyer;

/** One read per request, shared by the metadata and the page (the session user is the same object in both). */
const buyerLicense = cache(getBuyerLicense);

/**
 * PRIVATE_PAGE on every answer (07 §9.2; a My licenses row is a client navigation), with the video's title (the root
 * template adds " · ClipLease"), read only for the signed-in buyer's own license, so a 404 for another email's id never
 * carries its title: signed out, or not theirs, the page reads "ClipLease". It never redirects; the page does.
 */
export async function generateMetadata({
  params,
}: PageProps<"/licenses/[licenseId]">): Promise<Metadata> {
  const user = await getSessionUser();
  const found = user
    ? await buyerLicense(user, (await params).licenseId)
    : null;
  return found
    ? { ...PRIVATE_PAGE, title: found.license.snapshot.video.title }
    : PRIVATE_PAGE;
}

/**
 * A Checkout return's reconcile can record the renewal and send the creator's transfer after the response (07 D75):
 * every route that can send one stops within 60 s, inside the transfer claim's 2-minute lease (P19b).
 */
export const maxDuration = 60;

/**
 * The panel's line for a Checkout return (04 §11.11): checking, paid, canceled (`price_changed` when the creator's new
 * price stopped that renewal, owner answer Q-250), or none.
 */
function checkoutLine(
  returned: RenewalReturn | null,
  canceled: "canceled" | "price_changed" | null,
): RenewalCheckoutLine | null {
  if (returned?.state === "pending") return { kind: "checking" };
  if (returned?.state === "paid") {
    // A reservation purchase starts at the payment (07 D122): "starts today".
    const message = returned.startedAtPayment
      ? RENEWAL_COPY.checkoutReturn.paidToday
      : RENEWAL_COPY.checkoutReturn.paid(formatLicenseDate(returned.startsAt));
    return { kind: "paid", message };
  }
  return canceled ? { kind: canceled } : null;
}

/**
 * S31 `/licenses/[licenseId]` (05 §4.10 callouts 1–3 and 8; 04 §9.37; 07 D16, D98, D113, D126), in the (buyer) layout's
 * one centered column: ‹ My licenses; the title, "@{handle} · {code}", the status pill and «Exclusive» or "Standard";
 * the license's facts as /l prints them; its files through the session routes, with /l's gates and failed line (owner
 * answer Q-185); "Anyone can check this license:" with the public record's link. The RenewalPanel sits between the
 * facts and the files: a chain's state, or «Doesn't renew» for a standard license (P22b; 07 D133), with Pay now in
 * payment_needed and a Checkout return's line (`?session_id=` reconciled first; `?checkout=canceled`; P22e). Signed
 * out → the sign-in; another email's, an unknown or a malformed id → the generic 404, never a 403. No loading.tsx: a
 * streamed route answers 200, and these 404s must be real (owner answer Q-110 a, as /l).
 */
export default async function MyLicensePage({
  params,
  searchParams,
}: PageProps<"/licenses/[licenseId]">) {
  const { licenseId } = await params;
  const user = await requireUser(myLicensePath(licenseId));
  const found = await buyerLicense(user, licenseId);
  if (!found) notFound();
  const { license, request, refunded, status } = found;
  const { snapshot } = license;
  const pill = licenseStatusPill(status);
  const query = await searchParams;
  // Stripe's return first (07 D120): a paid renewal shows in the view below.
  const { sessionId, canceled } = renewalCheckoutReturn(query);
  const returned =
    sessionId && license.renewalPlanId
      ? await reconcileRenewalCheckoutReturn(license.renewalPlanId, sessionId)
      : null;
  const stopped =
    canceled && license.renewalPlanId
      ? await manualRenewalStoppedForPrice({
          planId: license.renewalPlanId,
          videoId: snapshot.video.id,
        })
      : false;
  const checkout = checkoutLine(
    returned,
    canceled ? (stopped ? "price_changed" : "canceled") : null,
  );
  const now = new Date();
  let renewal = await licenseRenewalView(found, now);
  // Owner answer Q-241: an ended term or reservation is closed before the page renders, so the buyer sees the real state.
  if (renewal.planId && renewal.displayState === "ended") {
    await settleEndedChain(renewal.planId);
    renewal = await licenseRenewalView(found, now);
  }
  // Pay now, decided once (05 WF-15: the page's one primary while it shows): hidden while a return is checked.
  const action = payRenewalNow.bind(null, license.id);
  const price = renewal.lockedPrice;
  const payNow =
    price && renewalHasPrimary(renewal) && checkout?.kind !== "checking"
      ? { action, total: formatMoney(price.totalCents, price.currency) }
      : null;
  // Renew now / Renew for (07 D121, D122): the buyer's own renewal, hidden while a return is checked.
  const offer =
    checkout?.kind === "checking" ? null : renewOfferOf(renewal, now);
  const renew = offer ? { action, offer } : null;
  // The chain's renewal steps after the response (07 D124): the lock, a due reminder, an ending, never a charge. This
  // view may be one step behind; a reload shows the result.
  const { planId } = renewal;
  if (planId) afterResponse(() => runRenewalStepsForPlan(planId));
  return (
    <>
      <BackLink href={myLicensesPath}>{COPY.back}</BackLink>
      <div className="flex flex-col items-start gap-2">
        <h1 className="text-title-1 text-ink wrap-anywhere">
          {snapshot.video.title}
        </h1>
        <p className="text-callout text-ink-2 tabular-nums wrap-anywhere">
          {`@${snapshot.creator.handle} · `}
          <span className="tracking-code">{license.code}</span>
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill tone={pill.tone} dot={pill.dot}>
            {pill.label}
          </StatusPill>
          {license.exclusive ? (
            <StatusPill>{INBOX_COPY.exclusiveTag}</StatusPill>
          ) : (
            <span className="text-callout text-ink-2">{COPY.standard}</span>
          )}
        </div>
      </div>
      <div className={LICENSE_FACTS_CARD}>
        <LicenseFacts
          snapshot={snapshot}
          status={status}
          amountTotalCents={request.amountTotalCents}
        />
      </div>
      {/* "Checking your payment…": every 3 s for 30 s, as /r (05 §4.10 callout 19). */}
      {checkout?.kind === "checking" ? <AutoRefresh burst /> : null}
      {checkout?.kind === "paid" ? (
        <ToastOnMount message={checkout.message} />
      ) : null}
      <RenewalPanel
        mode="account"
        view={renewal}
        payNow={payNow}
        renew={renew}
        checkout={checkout}
      />
      <LicenseFiles
        status={status}
        revokedAt={license.revokedAt}
        refund={{
          refunded,
          totalCents: request.amountTotalCents,
          currency: request.currency,
        }}
        original={{
          href: myLicenseDownloadPath(license.id, "original"),
          type: originalExtension(license.originalMime).toUpperCase(),
          bytes: license.originalBytes,
        }}
        pdfHref={myLicenseDownloadPath(license.id, "pdf")}
        failed={isDownloadFailed(query)}
        secondary={payNow !== null || offer?.window === "open"}
      />
      <div className="flex flex-col gap-2">
        <p className="text-callout text-ink">{BUYER.verifyLead}</p>
        <CopyLinkField
          url={`${env.APP_URL}${verifyPath(license.code)}`}
          label={BUYER.verifyLink}
        />
      </div>
    </>
  );
}
