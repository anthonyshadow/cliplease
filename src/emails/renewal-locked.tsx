import { formatMoney } from "@/lib/format";
import { EmailLayout } from "./components/email-layout";
import { RenewalFacts } from "./components/renewal-facts";
import {
  RENEWAL_EMAIL_COPY as COPY,
  type RenewalEmailData,
} from "./renewal-copy";

/**
 * renewal-locked (07 D123, D133; 05 §8; owner answer Q-226): at the price lock of a 6-month or 1-year term, the locked
 * price and the renewal date in the subject, the first paragraph, RenewalFacts and Manage auto-renewal. DRAFT (OQ-28).
 */
export function RenewalLocked({ data }: { data: RenewalEmailData }) {
  const { facts } = data;
  const total = formatMoney(
    facts.renewalPrice.totalCents,
    facts.renewalPrice.currency,
  );
  return (
    <EmailLayout
      headline={COPY.locked.subject(total, data.renewalDay)}
      paragraphs={[COPY.locked.body(facts.videoTitle, facts.date)]}
      block={<RenewalFacts facts={facts} />}
      context={[]}
      button={{ label: COPY.button.manage, url: facts.manageUrl }}
      audience="buyer"
    />
  );
}
