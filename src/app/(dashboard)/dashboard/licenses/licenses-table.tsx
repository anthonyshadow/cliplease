import Link from "next/link";
import { PayoutLineView } from "@/components/inbox/result-line";
import { Button } from "@/components/ui/button";
import { type DataColumn, DataTable } from "@/components/ui/data-table";
import { StatusPill } from "@/components/ui/status-pill";
import { formatMoney, formatPostDate } from "@/lib/format";
import { INBOX_COPY } from "@/lib/licensing/inbox";
import {
  downloadsText,
  LICENSE_RECORD_COPY,
} from "@/lib/licensing/license-record";
import { creatorLicenseStatusLabel } from "@/lib/licensing/revoke-display";
import { creatorLicensePath, verifyPath } from "@/lib/urls";
import type { CreatorLicense } from "@/server/licensing/licenses";

const COPY = LICENSE_RECORD_COPY.dashboard;
const COLUMN = COPY.columns;

/**
 * Its pill (Valid filled, Upcoming neutral with a hollow dot, Expired neutral, Revoked danger, «Revoked · refunded» once
 * the buyer was refunded, J9.8), an upcoming renewal term's "Starts on {date}" (07 D117; P22e), and an exclusive
 * license's neutral tag (07 D127).
 */
export function LicenseStatus({ license }: { license: CreatorLicense }) {
  const pill = creatorLicenseStatusLabel(license);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <StatusPill tone={pill.tone} dot={pill.dot}>
        {pill.label}
      </StatusPill>
      {license.status === "upcoming" ? (
        <span className="text-footnote text-ink-2 tabular-nums">
          {LICENSE_RECORD_COPY.startsOn(
            formatPostDate(new Date(license.startsAt)),
          )}
        </span>
      ) : null}
      {license.exclusive ? (
        <StatusPill>{INBOX_COPY.exclusiveTag}</StatusPill>
      ) : null}
    </div>
  );
}

/**
 * A chain's current term (07 D127, D134): the Renewal pill ("Auto-renew on · renews {renewal_date}" / "Auto-renew off" /
 * "Reserved until …" / "Ended") with the status line beside it, so the renewal date and the auto-renewal status sit
 * side by side. Any other license has no cell: a stacked row then has no Renewal label.
 */
function RenewalCell({
  renewal,
}: {
  renewal: NonNullable<CreatorLicense["renewal"]>;
}) {
  return (
    <div className="flex flex-col items-start gap-1">
      <StatusPill tone={renewal.pill.tone} dot={renewal.pill.dot}>
        {renewal.pill.label}
      </StatusPill>
      {renewal.statusLine ? (
        <span className="text-footnote text-ink-2 tabular-nums">
          {renewal.statusLine}
        </span>
      ) : null}
    </div>
  );
}

/**
 * The prompt's columns (05 §6.10's subset; Type comes with P22g). What the creator got sits with its payout line (P19b)
 * under it; Renewal follows Status (P22b); the downloads read "Downloaded {n} times", nothing at 0 (Q-186); the row's
 * actions are Details (its page and the chain's renewal price, P22f) and the public record.
 */
const COLUMNS: readonly DataColumn<CreatorLicense>[] = [
  {
    header: COLUMN.code,
    cell: (l) => (
      <span className="whitespace-nowrap tracking-code">{l.code}</span>
    ),
  },
  { header: COLUMN.licensedTo, cell: (l) => l.licenseeName },
  { header: COLUMN.video, cell: (l) => l.title },
  { header: COLUMN.scope, cell: (l) => l.scope },
  // A UTC day, as 05 §6.10 draws "Issued 15 Oct 2026" (AD-64).
  {
    header: COLUMN.issued,
    cell: (l) => (
      <span className="whitespace-nowrap tabular-nums">
        {formatPostDate(new Date(l.issuedAt))}
      </span>
    ),
  },
  {
    header: COLUMN.youGot,
    cell: (l) => (
      <div className="flex flex-col gap-1">
        <span className="tabular-nums">
          {formatMoney(l.licensePriceCents, l.currency)}
        </span>
        <PayoutLineView request={l.payout} />
      </div>
    ),
  },
  { header: COLUMN.status, cell: (l) => <LicenseStatus license={l} /> },
  {
    header: COLUMN.renewal,
    cell: (l) => (l.renewal ? <RenewalCell renewal={l.renewal} /> : null),
  },
  { header: COLUMN.downloads, cell: (l) => downloadsText(l.downloads) },
  {
    header: COLUMN.details,
    action: true,
    cell: (l) => (
      <Button asChild variant="link" size="sm">
        {/* Not prefetched: the list holds up to 50 rows, each a dynamic page (as the Library's tiles, B2). */}
        <Link href={creatorLicensePath(l.id)} prefetch={false}>
          {COPY.details}
        </Link>
      </Button>
    ),
  },
  {
    header: COLUMN.publicRecord,
    action: true,
    cell: (l) => (
      <Button asChild variant="link" size="sm">
        <Link href={verifyPath(l.code)}>{COPY.viewPublicRecord}</Link>
      </Button>
    ),
  },
];

/** S22's list (05 §6.10; 04 §9.31): stacked rows below lg, the table from lg, on a surface card. */
export function LicensesTable({
  licenses,
}: {
  licenses: readonly CreatorLicense[];
}) {
  return (
    <DataTable
      caption={COPY.title}
      columns={COLUMNS}
      rows={licenses}
      rowKey={(l) => l.id}
      className="rounded-lg bg-surface lg:px-2 lg:py-1"
    />
  );
}
