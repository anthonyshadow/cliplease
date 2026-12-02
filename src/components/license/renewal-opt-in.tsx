"use client";

import { type ReactNode, useId } from "react";
import { Checkbox } from "@/components/ui/checkbox";
import { INLINE_LINK } from "@/components/ui/inline-link";
import type { RenewableTermKey } from "@/lib/domain/values";
import { formatPostDate } from "@/lib/format";
import { renewalIntervalLabel } from "@/lib/renewals/display";
import { RENEWAL_OPT_IN_COPY, renewalTermsText } from "@/lib/renewals/opt-in";
import type { RenewalPrice } from "@/lib/renewals/price";
import { estimateRenewalDate } from "@/lib/renewals/reservation";
import { renewalTermsPath } from "@/lib/urls";

const COPY = RENEWAL_OPT_IN_COPY;

/**
 * 04 §9.36 RenewalOptIn: "Renew automatically {interval}", never pre-ticked, with the DRAFT disclosure always under it
 * (docs/08 §9: disclosed before purchase) and linked by aria-describedby. The amounts are the current quote's; the
 * renewal date is the term's estimated end from `termStartsAt` (a purchase: the page's render time), a UTC day, so the
 * server and the browser print the same date (07 D134; approval sets the real one). `children`: InlineEmailCode while ticked. The page owns the tick,
 * so any change of choice clears it.
 */
export function RenewalOptIn({
  termKey,
  price,
  termStartsAt,
  checked,
  onCheckedChange,
  children,
}: {
  termKey: RenewableTermKey;
  price: RenewalPrice;
  /** ISO: the term's start: when the server rendered the page (a purchase), or the new term's (Renew now, Renew for; P22g). */
  termStartsAt: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  children?: ReactNode;
}) {
  const termsId = useId();
  // The term's end is its renewal date (07 D134).
  const renewalDate = formatPostDate(
    estimateRenewalDate(new Date(termStartsAt), termKey),
  );
  return (
    <div data-renewal-opt-in className="flex flex-col">
      <Checkbox
        checked={checked}
        onCheckedChange={(value) => onCheckedChange(value === true)}
        label={COPY.box(renewalIntervalLabel(termKey))}
        aria-describedby={termsId}
      />
      <p id={termsId} className="pl-8.5 text-footnote text-ink-2">
        {`${renewalTermsText({
          price,
          renewalDate,
          endDate: renewalDate,
          termKey,
          card: "this card",
        })} `}
        <a
          href={renewalTermsPath}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={COPY.termsLinkLabel}
          className={INLINE_LINK}
        >
          {COPY.termsLink}
        </a>
      </p>
      {children ? <div className="mt-3">{children}</div> : null}
    </div>
  );
}
