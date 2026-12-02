import { formatMoney } from "@/lib/format";
import type { RenewalPrice } from "@/lib/renewals/price";
import { EmailLayout } from "./components/email-layout";
import { RenewalFacts } from "./components/renewal-facts";
import {
  RENEWAL_EMAIL_COPY as COPY,
  type RenewalEmailData,
} from "./renewal-copy";

/**
 * renewal-price-response (07 D137: the one email of an answer; a decline is the only answer since owner answer Q-239):
 * auto-renewal is off, the license runs to its end, the declined price can still be paid by renewing; no 30-day hold
 * after a decline (owner answer Q-242). DRAFT (OQ-28).
 */
export function RenewalPriceResponse({
  data,
  declined,
  handle,
}: {
  data: RenewalEmailData;
  declined: RenewalPrice;
  /** The creator's handle, who may license the video to others after the end. */
  handle: string;
}) {
  const { facts } = data;
  const r = COPY.priceResponse;
  return (
    <EmailLayout
      headline={r.declinedSubject}
      paragraphs={[
        r.declined(
          facts.date,
          formatMoney(declined.totalCents, declined.currency),
          handle,
        ),
      ]}
      block={<RenewalFacts facts={facts} />}
      context={[]}
      button={{ label: COPY.button.manage, url: facts.manageUrl }}
      audience="buyer"
    />
  );
}
