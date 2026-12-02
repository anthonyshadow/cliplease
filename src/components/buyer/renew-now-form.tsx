"use client";

import { useState } from "react";
import {
  type PayNowAction,
  RenewalCheckoutForm,
} from "@/components/buyer/pay-now-form";
import { RenewalOptIn } from "@/components/license/renewal-opt-in";
import { formatMoney } from "@/lib/format";
import { RENEWAL_COPY, type RenewOffer } from "@/lib/renewals/display";

/** What RenewBlock passes: the page's renewal Checkout action and the buyer's own renewal offer. */
export type RenewProps = { action: PayNowAction; offer: RenewOffer };

/**
 * Renew now · {total} or Renew for {total} (04 §9.37, §11.11; 05 §4.10 callouts 14–16; 07 D121, D122): the signed-in
 * RenewalOptIn ("Renew automatically {interval}", never pre-ticked, no code step: the buyer is signed in) with the new
 * term's dates, posted with `action` as RenewalCheckoutForm does.
 */
export function RenewNowForm({ action, offer }: RenewProps) {
  const [autoRenew, setAutoRenew] = useState(false);
  const total = formatMoney(offer.price.totalCents, offer.price.currency);
  const reservation = offer.kind === "reservation";
  return (
    <RenewalCheckoutForm
      action={action}
      label={
        reservation
          ? RENEWAL_COPY.reservation.label(total)
          : RENEWAL_COPY.renewNow.label(total)
      }
      note={
        reservation ? RENEWAL_COPY.reservation.note : RENEWAL_COPY.payNow.closes
      }
    >
      <input type="hidden" name="autoRenew" value={autoRenew ? "on" : "off"} />
      {/* The total this page showed: a price changed since is refused (owner answer Q-250). */}
      <input
        type="hidden"
        name="expectedTotalCents"
        value={offer.price.totalCents}
      />
      <RenewalOptIn
        termKey={offer.termKey}
        price={offer.price}
        termStartsAt={offer.termStartsAt}
        checked={autoRenew}
        onCheckedChange={setAutoRenew}
      />
    </RenewalCheckoutForm>
  );
}
