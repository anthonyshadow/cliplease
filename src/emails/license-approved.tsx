import { Fragment, type ReactNode } from "react";
import { Link } from "react-email";
import type { Currency, RenewableTermKey } from "@/lib/domain/values";
import {
  formatEmailDateTime,
  formatLicenseDate,
  formatMoney,
} from "@/lib/format";
import { RENEWAL_COPY } from "@/lib/renewals/display";
import { RENEWAL_OPT_IN_COPY, renewalTermsText } from "@/lib/renewals/opt-in";
import type { RenewalPrice } from "@/lib/renewals/price";
import { EmailLayout } from "./components/email-layout";
import * as s from "./components/styles";
import { REQUEST_EMAIL_COPY as COPY } from "./request-copy";

/** A chain with auto-renewal on, as license-approved's enrollment block states it (owner answer Q-223; DRAFT). */
export type EnrolledRenewal = {
  autoRenew: true;
  /** The agreed renewal price. */
  price: RenewalPrice;
  termKey: RenewableTermKey;
  /** The term's end, which is the renewal date (07 D134). */
  endsAt: Date;
  /** The buyer's zone: the renewal date reads in it, with UTC after it (07 D84, D123). */
  timeZone: string;
  /** The price is locked from the start (a 30-day term: lockAt ≤ startsAt), so no renewal-locked email follows (07 D133). */
  lockedFromStart: boolean;
  /** `{APP_URL}/licenses/{licenseId}`. */
  manageUrl: string;
  /** `{APP_URL}/legal/terms#auto-renewal`. */
  termsUrl: string;
};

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
  renewal: { autoRenew: false } | EnrolledRenewal | null;
};

/**
 * The enrollment block (owner answer Q-223): the lead and the status line, the renewal terms as the opt-in stated them
 * (the charge on the renewal date, the reminders, the higher-price rule, how to turn it off), a 30-day term's lock line,
 * My licenses' link for this license and the Renewal terms. The amounts only, never the card (04 §9.37).
 */
function enrollmentParagraphs(r: EnrolledRenewal): ReactNode[] {
  const renewalDate = formatEmailDateTime(r.endsAt, r.timeZone);
  const total = formatMoney(r.price.totalCents, r.price.currency);
  return [
    <Fragment key="lead">
      <strong>{RENEWAL_OPT_IN_COPY.enrolledLead}</strong>
      <br />
      {RENEWAL_COPY.statusLine.on(renewalDate)}
    </Fragment>,
    renewalTermsText({
      price: r.price,
      renewalDate,
      endDate: formatLicenseDate(r.endsAt),
      termKey: r.termKey,
      card: "your card",
    }),
    ...(r.lockedFromStart
      ? [RENEWAL_OPT_IN_COPY.lockedFor(renewalDate, total)]
      : []),
    <Link key="manage" href={r.manageUrl} style={s.link}>
      {RENEWAL_OPT_IN_COPY.manageLink}
    </Link>,
    <Fragment key="terms">
      {`${RENEWAL_OPT_IN_COPY.termsLead} `}
      <Link href={r.termsUrl} style={s.link}>
        {r.termsUrl}
      </Link>
    </Fragment>,
  ];
}

/**
 * license-approved, to the buyer once the license is issued (05 §8; 01 J9.3; 07 D98): the body, the amounts' currency
 * under it, an exclusive license's line with its end in UTC (05 §8 callout 11; 07 D84, D113) and, for a chain, its
 * enrollment block when auto-renewal is on (P22c) or the line that it doesn't renew automatically (07 D123, D133), the
 * context with the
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
        ...(p.renewal === null
          ? []
          : p.renewal.autoRenew
            ? enrollmentParagraphs(p.renewal)
            : [COPY.doesntRenewAutomatically]),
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
