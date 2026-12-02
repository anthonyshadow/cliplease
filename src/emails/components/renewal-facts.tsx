import { Link } from "react-email";
import { formatMoney } from "@/lib/format";
import { priceWithBreakdown, RENEWAL_COPY } from "@/lib/renewals/display";
import { RENEWAL_OPT_IN_COPY } from "@/lib/renewals/opt-in";
import type { RenewalPrice } from "@/lib/renewals/price";
import { RENEWAL_EMAIL_COPY } from "../renewal-copy";
import * as s from "./styles";

/** What every renewal email states about its license (07 D123; docs/08 §6). */
export type RenewalFactsData = {
  licenseCode: string;
  videoTitle: string;
  autoRenew: boolean;
  /** The term's end, which is the renewal date (07 D134), as formatEmailDateTime in the buyer's zone. */
  date: string;
  /** The locked price once the renewal row is open, else what renewing costs now. */
  renewalPrice: RenewalPrice;
  /** An open increase awaiting the buyer's answer (P22f fills it): its price and, while `pending`, its deadline. */
  pendingChange: { newPrice: RenewalPrice; respondBy: string | null } | null;
  /** The reservation's end (05 §8's reservation emails; P22g, additive), or null. */
  reservedUntil?: string | null;
  /** `{APP_URL}/licenses/<licenseId>`: the page signs in with `next` when needed. */
  manageUrl: string;
};

/**
 * 04 §9.37 RenewalFacts: a two-column table in the light tokens' hex (src/emails is outside the token lint): License,
 * Renews on or Ends with Auto-renewal right under it (the date and the status read together, 07 D134), Renewal price
 * with its breakdown, and Price change only when one waits for the buyer. Then the one manage link (owner answer
 * Q-223's label), its URL in the plain text. Never a posting URL, card details or the buyer token.
 */
export function RenewalFacts({ facts }: { facts: RenewalFactsData }) {
  const f = RENEWAL_COPY.facts;
  const change = facts.pendingChange;
  const rows: [string, string][] = [
    [
      RENEWAL_EMAIL_COPY.facts.license,
      `${facts.licenseCode} · ${facts.videoTitle}`,
    ],
    [facts.autoRenew ? f.renewsOn : f.ends, facts.date],
    [f.autoRenewal, facts.autoRenew ? f.on : f.off],
  ];
  if (facts.reservedUntil) rows.push([f.reservedUntil, facts.reservedUntil]);
  rows.push([f.renewalPrice, priceWithBreakdown(facts.renewalPrice)]);
  if (change) {
    rows.push([
      RENEWAL_EMAIL_COPY.facts.priceChange,
      RENEWAL_EMAIL_COPY.facts.priceChangeValue(
        formatMoney(change.newPrice.totalCents, change.newPrice.currency),
        change.respondBy,
      ),
    ]);
  }
  return (
    <>
      <table role="presentation" style={s.factsTable}>
        <tbody>
          {rows.map(([label, value]) => (
            <tr key={label} style={s.factRow}>
              <td style={s.factLabel}>{label}</td>
              <td style={s.factValue}>{value}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <Link href={facts.manageUrl} style={s.factLink}>
        {RENEWAL_OPT_IN_COPY.manageLink}
      </Link>
    </>
  );
}
