import { formatMoney } from "@/lib/format";
import { EmailLayout } from "./components/email-layout";
import { RenewalFacts } from "./components/renewal-facts";
import {
  RENEWAL_EMAIL_COPY as COPY,
  perRenewal,
  type RenewalEmailData,
} from "./renewal-copy";
import type { PriceChangeEmailFacts } from "./renewal-price-proposed";

/** When a lower price applies: the next renewal (auto-renewal on), the term after the locked one, or a manual renewal. */
export type DecreaseApplies =
  | "next_renewal"
  | "from_next_term"
  | "if_you_renew";

/**
 * renewal-price-decreased (05 §8; 07 D119 rules 1, 3, 4): the old and new totals per renewal, when it applies (the
 * renewal date, the next term's start, or "if you renew" with auto-renewal off), RenewalFacts. DRAFT (OQ-28).
 */
export function RenewalPriceDecreased({
  data,
  applies,
  change,
  nextTermStart,
}: {
  data: RenewalEmailData;
  applies: DecreaseApplies;
  change: PriceChangeEmailFacts;
  /** The start of the term after the locked renewal, for `from_next_term`. */
  nextTermStart: string | null;
}) {
  const { facts } = data;
  const d = COPY.priceDecreased;
  const when = {
    next_renewal: d.nextRenewal(facts.date),
    from_next_term: d.fromNextTerm(nextTermStart ?? facts.date),
    if_you_renew: d.ifYouRenew,
  }[applies];
  return (
    <EmailLayout
      headline={d.subject(
        formatMoney(change.newPrice.totalCents, change.newPrice.currency),
      )}
      paragraphs={[
        d.lowered(
          change.handle,
          facts.videoTitle,
          formatMoney(change.oldPrice.totalCents, change.oldPrice.currency),
          perRenewal(change.newPrice, change.interval),
        ),
        when,
      ]}
      block={<RenewalFacts facts={facts} />}
      context={[]}
      button={{ label: COPY.button.manage, url: facts.manageUrl }}
      audience="buyer"
    />
  );
}
