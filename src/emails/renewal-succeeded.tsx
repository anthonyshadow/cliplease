import { amountsIn } from "@/lib/licensing/license-record";
import { priceWithBreakdown } from "@/lib/renewals/display";
import type { RenewalPrice } from "@/lib/renewals/price";
import { EmailLayout } from "./components/email-layout";
import { RenewalFacts } from "./components/renewal-facts";
import {
  RENEWAL_EMAIL_COPY as COPY,
  cardLabel,
  type RenewalEmailData,
} from "./renewal-copy";
import { REQUEST_EMAIL_COPY } from "./request-copy";

/** What the receipt states about the payment and the new term (the facts block describes its next renewal). */
export type RenewalReceipt = {
  /** The new term's code. */
  code: string;
  /** What was charged: the renewal row's amounts. */
  paid: RenewalPrice;
  /** The new term's start and end, formatLicenseDate (UTC); its end's UTC day for the subject. */
  startsAt: string;
  endsAt: string;
  endDay: string;
  /** A 30-day term is locked from its start (07 D133): "Your renewal price for {renewal_date} is locked at {total}." */
  lockLine: string | null;
  /** The new term's `/l/<token>`: never logged. */
  url: string;
};

/**
 * renewal-succeeded (07 D123; 05 §8; owner answer Q-230): the receipt after every renewal. The subject names the new
 * term's code and end; the paragraphs what was charged to which card, the new term and the currency, a 30-day term's lock
 * line; RenewalFacts for the next renewal; Get file and license. DRAFT (OQ-28).
 */
export function RenewalSucceeded({
  receipt,
  next,
}: {
  receipt: RenewalReceipt;
  next: RenewalEmailData;
}) {
  return (
    <EmailLayout
      headline={COPY.succeeded.subject(receipt.code, receipt.endDay)}
      paragraphs={[
        `${COPY.succeeded.charged(priceWithBreakdown(receipt.paid), cardLabel(next.card))} ${COPY.succeeded.term(receipt.startsAt, receipt.endsAt)}`,
        amountsIn(receipt.paid.currency),
        ...(receipt.lockLine ? [receipt.lockLine] : []),
      ]}
      block={<RenewalFacts facts={next.facts} />}
      context={[]}
      button={{ label: REQUEST_EMAIL_COPY.getFileAndLicense, url: receipt.url }}
      audience="buyer"
    />
  );
}
