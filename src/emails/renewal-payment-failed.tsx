import { formatMoney } from "@/lib/format";
import type { PaymentFailureVariant } from "@/lib/renewals/charge-rules";
import { EmailLayout } from "./components/email-layout";
import { RenewalFacts } from "./components/renewal-facts";
import {
  cardEnding,
  RENEWAL_EMAIL_COPY,
  type RenewalEmailData,
} from "./renewal-copy";

const COPY = RENEWAL_EMAIL_COPY.paymentFailed;

/**
 * renewal-payment-failed (07 D123, D136; 05 §8; owner answer Q-230): the first failure at the charge slot, at once.
 * The subject is the headline; the first line by the failure's variant, then when to pay by (but in "confirm", whose
 * line says it), RenewalFacts and **Pay now** → `/licenses/<licenseId>`. Never "we'll try again" (07 D136). DRAFT.
 */
export function RenewalPaymentFailed({
  data,
  variant,
}: {
  data: RenewalEmailData;
  variant: PaymentFailureVariant;
}) {
  const { facts } = data;
  const total = formatMoney(
    facts.renewalPrice.totalCents,
    facts.renewalPrice.currency,
  );
  const first = {
    soft: COPY.soft(total, cardEnding(data.card)),
    needs_authentication: COPY.needs_authentication(total, facts.videoTitle),
    new_card: COPY.new_card,
    confirm: COPY.confirm(total, facts.date),
  }[variant];
  return (
    <EmailLayout
      headline={COPY.subject}
      paragraphs={
        variant === "confirm" ? [first] : [first, COPY.payBy(facts.date)]
      }
      block={<RenewalFacts facts={facts} />}
      context={[]}
      button={{ label: COPY.button, url: facts.manageUrl }}
      audience="buyer"
    />
  );
}
