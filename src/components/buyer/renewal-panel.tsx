import Link from "next/link";
import { LICENSE_FACTS_CARD } from "@/components/cleared/license-facts";
import { Button } from "@/components/ui/button";
import { FactList } from "@/components/ui/fact-list";
import { StatusPill } from "@/components/ui/status-pill";
import { LICENSE_RECORD_COPY } from "@/lib/licensing/license-record";
import {
  RENEWAL_COPY,
  type RenewalView,
  renewalDisplayCopy,
} from "@/lib/renewals/display";

/**
 * 04 §9.37 RenewalPanel, read-only (P22b; 07 D126, D134): the hairline card (canvas and surface are both white, so the
 * border draws it) with "Renewal" and the state's pill, the status line (the renewal date, the term's end, beside the
 * auto-renewal status), the state's sentence when it adds something (Q-218), the reason line, the FactList and the
 * charge line, and in `account` mode the lock line once the price locked (P22d, Q-227). No action: Turn off, Renew
 * now, Accept / Decline and Pay now come with P22e–P22g. `account` is
 * /licenses/[licenseId]'s; `token` is /l's (04 §10.2 item 9a), with one full-width secondary **Manage in My licenses**
 * through the sign-in, and no reason line (a forwarded /l link shows only what 9a lists).
 */
export function RenewalPanel(
  props:
    | { mode: "account"; view: RenewalView }
    | { mode: "token"; view: RenewalView; manageHref: string },
) {
  const copy = renewalDisplayCopy(props.view);
  // My licenses only, as the row (owner answer Q-227): a forwarded /l link shows only what 04 §10.2 item 9a lists.
  const lockLine = props.mode === "account" ? copy.lockLine : null;
  return (
    <section aria-labelledby="renewal-heading" className={LICENSE_FACTS_CARD}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <h2 id="renewal-heading" className="text-title-2 text-ink">
          {RENEWAL_COPY.heading}
        </h2>
        <StatusPill tone={copy.pill.tone} dot={copy.pill.dot}>
          {copy.pill.label}
        </StatusPill>
      </div>
      {copy.statusLine || copy.sentence || lockLine ? (
        <div className="flex flex-col gap-1">
          {copy.statusLine ? (
            <p className="text-callout font-semibold text-ink tabular-nums">
              {copy.statusLine}
            </p>
          ) : null}
          {copy.sentence ? (
            <p className="text-callout text-ink tabular-nums">
              {copy.sentence}
            </p>
          ) : null}
          {lockLine ? (
            <p className="text-footnote text-ink-2 tabular-nums wrap-anywhere">
              {lockLine}
            </p>
          ) : null}
          {props.mode === "account" && copy.reasonLine ? (
            <p className="text-footnote text-ink-2 tabular-nums">
              {copy.reasonLine}
            </p>
          ) : null}
        </div>
      ) : null}
      <FactList
        facts={copy.facts.map((f) => ({
          label: f.label,
          value: <span className="tabular-nums">{f.value}</span>,
        }))}
        className="wrap-anywhere"
      />
      {copy.note ? (
        <p className="text-footnote text-ink-2">{copy.note}</p>
      ) : null}
      {props.mode === "token" ? (
        // Never prefetched: /l asks nothing of the sign-in until the tap (Q-193).
        <Button asChild variant="secondary" className="w-full">
          <Link href={props.manageHref} prefetch={false}>
            {LICENSE_RECORD_COPY.myLicenses.manage}
          </Link>
        </Button>
      ) : null}
    </section>
  );
}
