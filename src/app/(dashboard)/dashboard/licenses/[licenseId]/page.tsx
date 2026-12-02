import { Lock } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PayoutLineView } from "@/components/inbox/result-line";
import { CREATOR_NAV } from "@/components/layout/creator-nav";
import { SETTINGS_COLUMN } from "@/components/layout/gutter";
import { RenewalPriceEditor } from "@/components/pricing/renewal-price-editor";
import { Button } from "@/components/ui/button";
import { type Fact, FactList } from "@/components/ui/fact-list";
import { Notice } from "@/components/ui/notice";
import { TERTIARY } from "@/components/ui/primary-width";
import { StatusPill } from "@/components/ui/status-pill";
import { BackLink } from "@/components/videos/back-link";
import { formatMoney, formatPostDate } from "@/lib/format";
import {
  LICENSE_RECORD_COPY,
  licenseDate,
} from "@/lib/licensing/license-record";
import { PRIVATE_PAGE } from "@/lib/private-page";
import { CREATOR_LICENSE_COPY } from "@/lib/renewals/creator-copy";
import { type RenewalView, totalOf } from "@/lib/renewals/display";
import { creatorLicensePath, verifyPath } from "@/lib/urls";
import { isUuid } from "@/lib/validation/uuid";
import { requireCreator } from "@/server/auth/session";
import { afterResponse } from "@/server/licensing/effects";
import {
  type CreatorLicense,
  type CreatorLicenseDetail,
  getCreatorLicenseDetail,
} from "@/server/licensing/licenses";
import { runRenewalStepsForPlan } from "@/server/renewals/cron";
import { LicenseStatus } from "../licenses-table";

const COPY = CREATOR_LICENSE_COPY;

/** The tab names the list the page belongs to; private, as every page with a licensee's name (07 §9.2). */
export const metadata: Metadata = {
  ...PRIVATE_PAGE,
  title: LICENSE_RECORD_COPY.dashboard.title,
};

const day = (iso: string) => formatPostDate(new Date(iso));

/**
 * S32 `/dashboard/licenses/[licenseId]` (05 §6.12; 04 §9.38, §11.12; 07 D119, D127; owner answers Q-239, Q-240): one
 * sold license and its renewal chain, in one max-w-reading column left-aligned with the title at every tier (07 D145):
 * ‹ Licenses; the code, the licensee (never the buyer's email), the status with «Exclusive»; the facts; the chain's
 * terms newest first, each with what the creator got and its payout line; then Renewal: the chain's label, the agreed
 * price, the notices (the locked renewal, a new price waiting for its renewal, a decrease from the next term, a declined
 * increase) and RenewalPriceEditor. A reserved chain only says its price is locked; an ended one has no section; a
 * standard license says it doesn't renew. Another creator's license, an unknown or a malformed id → 404. The chain's
 * renewal steps run after the response (07 D124).
 */
export default async function CreatorLicensePage({
  params,
}: PageProps<"/dashboard/licenses/[licenseId]">) {
  const { licenseId } = await params;
  if (!isUuid(licenseId)) notFound();
  const { creator } = await requireCreator(creatorLicensePath(licenseId));
  const detail = await getCreatorLicenseDetail(creator.id, licenseId);
  if (!detail) notFound();
  const { license, facts, terms, renewal } = detail;
  const planId = renewal?.view.planId;
  if (planId) afterResponse(() => runRenewalStepsForPlan(planId));
  const factRows: Fact[] = [
    { label: COPY.facts.video, value: license.title },
    { label: COPY.facts.use, value: facts.use },
    { label: COPY.facts.territory, value: facts.territory },
    { label: COPY.facts.term, value: facts.term },
    {
      label: COPY.facts.starts,
      value: licenseDate(license.startsAt),
    },
    ...(license.endsAt
      ? [
          {
            label: COPY.facts.ends,
            value: licenseDate(license.endsAt),
          },
        ]
      : []),
  ];
  return (
    <div className={SETTINGS_COLUMN}>
      <BackLink href={CREATOR_NAV.licenses.href}>{COPY.back}</BackLink>
      <div className="flex flex-col items-start gap-2">
        <h1 className="text-title-1 text-ink tracking-code wrap-anywhere">
          {license.code}
        </h1>
        <p className="text-body text-ink wrap-anywhere">
          {license.licenseeName}
        </p>
        <LicenseStatus license={license} />
      </div>
      <section aria-label={license.title} className="rounded-lg bg-surface p-5">
        <FactList facts={factRows} />
      </section>
      <Terms terms={terms} />
      <RenewalSection detail={detail} />
      <Button asChild variant="link" className={TERTIARY}>
        <Link href={verifyPath(license.code)}>
          {LICENSE_RECORD_COPY.dashboard.viewPublicRecord}
        </Link>
      </Button>
    </div>
  );
}

/** 05 §6.12 callout 4: the chain's terms, newest first, each "{n} · {code}" with its status, dates and payout. */
function Terms({ terms }: { terms: readonly CreatorLicense[] }) {
  return (
    <section aria-labelledby="terms-heading" className="flex flex-col gap-3">
      <h2 id="terms-heading" className="text-title-2 text-ink">
        {COPY.terms.heading}
      </h2>
      <ol className="flex flex-col divide-y divide-hairline rounded-lg bg-surface px-5">
        {terms.map((t, i) => (
          <li key={t.id} className="flex flex-col gap-2 py-4">
            <p className="text-callout font-semibold text-ink tabular-nums tracking-code wrap-anywhere">
              {COPY.terms.title(terms.length - i, t.code)}
            </p>
            <LicenseStatus license={t} />
            <p className="text-footnote text-ink-2 tabular-nums">
              {t.endsAt
                ? COPY.terms.dates(day(t.startsAt), day(t.endsAt))
                : day(t.startsAt)}
            </p>
            <div className="flex flex-col gap-1">
              <p className="text-footnote text-ink tabular-nums">
                {COPY.terms.youGot(
                  formatMoney(t.licensePriceCents, t.currency),
                )}
              </p>
              <PayoutLineView request={t.payout} />
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** 05 §6.12 callouts 5–13 for the chain's state; the editor only while a new price can apply. */
function RenewalSection({ detail }: { detail: CreatorLicenseDetail }) {
  const { renewal, terms } = detail;
  const r = COPY.renewal;
  const heading = (
    <h2 id="renewal-heading" className="text-title-2 text-ink">
      {r.heading}
    </h2>
  );
  if (!renewal) {
    return (
      <section
        aria-labelledby="renewal-heading"
        className="flex flex-col gap-2"
      >
        {heading}
        <p className="text-callout text-ink-2">{r.standard}</p>
      </section>
    );
  }
  const { view, feeBps } = renewal;
  if (view.displayState === "ended") return null;
  const label = terms.find((t) => t.id === view.licenseId)?.renewal?.pill;
  const pill = label ? (
    <StatusPill tone={label.tone} dot={label.dot}>
      {label.label}
    </StatusPill>
  ) : null;
  if (view.displayState === "reserved") {
    return (
      <section
        aria-labelledby="renewal-heading"
        className="flex flex-col gap-3"
      >
        {heading}
        {pill}
        {view.reservationEndsAt && view.currentPrice ? (
          <p className="text-callout text-ink tabular-nums wrap-anywhere">
            {r.reservedFor(
              detail.license.licenseeName,
              day(view.reservationEndsAt),
              totalOf(view.currentPrice),
            )}
          </p>
        ) : null}
        <p className="text-callout text-ink-2">{r.reserved}</p>
      </section>
    );
  }
  const agreed = view.agreedPrice;
  return (
    <section aria-labelledby="renewal-heading" className="flex flex-col gap-4">
      {heading}
      <div className="flex flex-col items-start gap-2">
        {pill}
        <p className="text-callout text-ink-2">{r.canTurnOff}</p>
      </div>
      {agreed ? (
        <div className="flex flex-col gap-1">
          <p className="text-callout font-semibold text-ink">{r.agreedLabel}</p>
          <p className="text-callout text-ink-2 tabular-nums wrap-anywhere">
            {r.agreed(
              formatMoney(agreed.licensePriceCents, agreed.currency),
              totalOf(agreed),
              formatMoney(agreed.platformFeeCents, agreed.currency),
            )}
          </p>
          {view.autoRenew && view.lockDate && !view.lockedPrice ? (
            <p className="text-footnote text-ink-2 tabular-nums">
              {r.locksOn(day(view.lockDate))}
            </p>
          ) : null}
        </div>
      ) : null}
      <RenewalNotices view={view} />
      {agreed ? (
        <RenewalPriceEditor
          licenseId={view.licenseId}
          currency={agreed.currency}
          feeBps={feeBps}
        />
      ) : null}
    </section>
  );
}

/** The notices above the field (04 §9.38): each one only while it is true. */
function RenewalNotices({ view }: { view: RenewalView }) {
  const r = COPY.renewal;
  const renewalDay = view.renewalDate ? day(view.renewalDate) : "";
  const locked = view.autoRenew ? view.lockedPrice : null;
  const decrease = view.recentDecrease?.fromNextTerm
    ? view.recentDecrease.newPrice
    : null;
  const declined =
    !view.autoRenew &&
    view.autoRenewOffReason === "price_increase_declined" &&
    view.currentPrice &&
    view.autoRenewChangedAt
      ? r.declined(totalOf(view.currentPrice), day(view.autoRenewChangedAt))
      : null;
  return (
    <>
      {locked ? (
        <Notice icon={Lock}>{r.locked(renewalDay, totalOf(locked))}</Notice>
      ) : null}
      {view.proposal ? (
        <Notice>
          {r.pending(
            totalOf(view.proposal.newPrice),
            day(view.proposal.appliesOn),
          )}
        </Notice>
      ) : null}
      {decrease ? (
        <Notice>
          {r.scheduled(
            totalOf(decrease),
            renewalDay,
            totalOf(locked ?? view.agreedPrice ?? decrease),
          )}
        </Notice>
      ) : null}
      {declined ? <Notice>{declined}</Notice> : null}
      {view.autoRenew ? null : (
        <p className="text-callout text-ink-2">{r.off}</p>
      )}
    </>
  );
}
