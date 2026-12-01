import { formatMoney } from "@/lib/format";
import type { RenewalPrice } from "@/lib/renewals/price";
import { EmailLayout } from "./components/email-layout";
import { RenewalFacts } from "./components/renewal-facts";
import {
  RENEWAL_EMAIL_COPY as COPY,
  perRenewal,
  type RenewalEmailData,
} from "./renewal-copy";

/** What a new renewal price email states, read at send time (the proposal, its plan and the creator's handle). */
export type PriceChangeEmailFacts = {
  handle: string;
  newPrice: RenewalPrice;
  oldPrice: RenewalPrice;
  /** renewalIntervalLabel's: "every year". */
  interval: string;
};

/**
 * renewal-price-proposed (owner answers Q-239, Q-240; 05 §8 where it fits, Q-237): `notice`, an increase the buyer
 * renews at on the renewal date unless they turn auto-renewal off (with `extension`, the term was extended for free so
 * the date is 45 days away); `informational`, auto-renewal is off and the price is the one a manual renewal pays. The
 * subject is the headline; RenewalFacts and Manage auto-renewal follow. DRAFT (OQ-28).
 */
export function RenewalPriceProposed({
  data,
  variant,
  change,
}: {
  data: RenewalEmailData;
  variant: "notice" | "extension" | "informational";
  change: PriceChangeEmailFacts;
}) {
  const { facts } = data;
  const total = formatMoney(
    change.newPrice.totalCents,
    change.newPrice.currency,
  );
  const p = COPY.priceProposed;
  const informational = variant === "informational";
  return (
    <EmailLayout
      headline={
        informational
          ? p.subject.informational(facts.videoTitle, total)
          : p.subject.notice(facts.videoTitle, data.renewalDay)
      }
      paragraphs={
        informational
          ? [p.informational(change.handle, total)]
          : [
              p.changed(
                change.handle,
                perRenewal(change.newPrice, change.interval),
                formatMoney(
                  change.oldPrice.totalCents,
                  change.oldPrice.currency,
                ),
              ),
              p.notice(facts.date, total),
              ...(variant === "extension" ? [p.extended(facts.date)] : []),
            ]
      }
      block={<RenewalFacts facts={facts} />}
      context={[]}
      button={{ label: COPY.button.manage, url: facts.manageUrl }}
      audience="buyer"
    />
  );
}
