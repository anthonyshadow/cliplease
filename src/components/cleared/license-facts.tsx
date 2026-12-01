import { FactList } from "@/components/ui/fact-list";
import { StatusPill } from "@/components/ui/status-pill";
import { formatMoney } from "@/lib/format";
import {
  amountsIn,
  LICENSE_RECORD_COPY,
  licenseDate,
  licenseStatusPill,
  type RecordStatus,
  rightsLabel,
  termText,
  territoryText,
} from "@/lib/licensing/license-record";
import type { LicenseSnapshotV1 } from "@/lib/licensing/snapshot";
import { CopyText } from "./copy-text";

const COPY = LICENSE_RECORD_COPY;

/** The card a license's facts sit in, on /l's LicenseCard and /licenses/[licenseId] (04 §10.2 item 5; 04 §9.37). */
export const LICENSE_FACTS_CARD =
  "flex flex-col gap-4 rounded-lg border border-hairline bg-surface p-5";

/**
 * A license's facts as its snapshot records them (04 §10.2 item 5; 05 §4.4 callout 4, §4.10 callout 3; 07 D98, D113):
 * License with the code's Copy · Renewal of {code} for a renewal term (07 D113) · Status (an upcoming term adds "Starts
 * on {start_date}", 04 §10.2) · Use · Term · Territory · Rights · Licensed to · Paid {total}, then "Amounts in …".
 * `status` is publicStatus's answer; `amountTotalCents` the request's, in the snapshot's currency.
 */
export function LicenseFacts({
  snapshot,
  status,
  amountTotalCents,
}: {
  snapshot: LicenseSnapshotV1;
  status: RecordStatus;
  amountTotalCents: number;
}) {
  const facts = COPY.buyer.facts;
  const pill = licenseStatusPill(status);
  const { currency } = snapshot.amounts;
  return (
    <>
      <FactList
        facts={[
          {
            label: facts.license,
            value: (
              <CopyText
                text={snapshot.code}
                name={COPY.buyer.copyNames.code}
                on="surface"
                textClassName="text-title-2 tracking-code tabular-nums"
              />
            ),
          },
          ...(snapshot.renewalOfCode
            ? [
                {
                  label: COPY.renewalOf,
                  value: (
                    <span className="tracking-code tabular-nums">
                      {snapshot.renewalOfCode}
                    </span>
                  ),
                },
              ]
            : []),
          {
            label: facts.status,
            value: (
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <StatusPill tone={pill.tone} dot={pill.dot}>
                  {pill.label}
                </StatusPill>
                {status === "upcoming" ? (
                  <span className="tabular-nums">
                    {COPY.startsOn(licenseDate(snapshot.startsAt))}
                  </span>
                ) : null}
              </span>
            ),
          },
          { label: facts.use, value: snapshot.scope.useLabel },
          { label: facts.term, value: termText(snapshot) },
          { label: facts.territory, value: territoryText(snapshot.scope) },
          { label: COPY.rights.label, value: rightsLabel(snapshot) },
          { label: facts.licensedTo, value: snapshot.licensee.name },
          {
            label: facts.paid,
            value: (
              <span className="tabular-nums">
                {formatMoney(amountTotalCents, currency)}
              </span>
            ),
          },
        ]}
        className="wrap-anywhere"
      />
      <p className="text-footnote text-ink-2">{amountsIn(currency)}</p>
    </>
  );
}
