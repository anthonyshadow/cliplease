import { Link } from "react-email";
import type { Currency } from "@/lib/domain/values";
import { formatLicenseDate, formatMoney } from "@/lib/format";
import { EmailLayout } from "./components/email-layout";
import * as s from "./components/styles";
import { REQUEST_EMAIL_COPY as COPY } from "./request-copy";

export type LicenseApprovedProps = {
  handle: string;
  title: string;
  scope: string;
  code: string;
  amountTotalCents: number;
  currency: Currency;
  /** The buyer's /l link, with its key: never logged. */
  url: string;
  /** My licenses, `{APP_URL}/licenses` (owner answer Q-194): a footer link, never a second button. */
  licensesUrl: string;
  /** The license's public record, `{APP_URL}/verify/{code}`. */
  verifyUrl: string;
  /** An exclusive license's end (07 D113): its line names it; null for a standard license. */
  exclusiveEndsAt: Date | null;
  /** The license's renewal chain (07 D133): its auto-renewal; null for a standard license (or a pre-0005 dev one). */
  renewal: { autoRenew: boolean } | null;
};

/**
 * license-approved, to the buyer once the license is issued (05 §8; 01 J9.3; 07 D98): the body, the amounts' currency
 * under it, an exclusive license's line with its end in UTC (05 §8 callout 11; 07 D84, D113) and, for a chain with
 * auto-renewal off, the line that it doesn't renew automatically (07 D123, D133), the context with the
 * license's code, Get file and license, then after the hairline My licenses' link (owner answer Q-194) and the public
 * record (the period outside the link, so a copied URL normalizes). A standard license's email has no dates, and never
 * a posting's link (07 D70).
 */
export function LicenseApproved(p: LicenseApprovedProps) {
  return (
    <EmailLayout
      audience="buyer"
      headline={COPY.approvedSubject(p.code)}
      paragraphs={[
        COPY.approvedBody(
          p.handle,
          formatMoney(p.amountTotalCents, p.currency),
        ),
        COPY.amountsIn(p.currency),
        ...(p.exclusiveEndsAt
          ? [COPY.exclusiveApproved(formatLicenseDate(p.exclusiveEndsAt))]
          : []),
        ...(p.renewal && !p.renewal.autoRenew
          ? [COPY.doesntRenewAutomatically]
          : []),
      ]}
      context={[p.title, p.scope, COPY.licenseLine(p.code)]}
      button={{ label: COPY.getFileAndLicense, url: p.url }}
      footerLines={[
        <>
          {`${COPY.seeAllLicenses} `}
          <Link href={p.licensesUrl} style={s.link}>
            {p.licensesUrl}
          </Link>
        </>,
        <>
          {`${COPY.verifyLead} `}
          <Link href={p.verifyUrl} style={s.link}>
            {p.verifyUrl}
          </Link>
          .
        </>,
      ]}
    />
  );
}
