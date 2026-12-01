import { LoaderCircle } from "lucide-react";
import Link from "next/link";
import { type PayNowAction, PayNowForm } from "@/components/buyer/pay-now-form";
import { PriceChangeCard } from "@/components/buyer/price-change-card";
import { LICENSE_FACTS_CARD } from "@/components/cleared/license-facts";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { FactList } from "@/components/ui/fact-list";
import { StatusPill } from "@/components/ui/status-pill";
import { LICENSE_RECORD_COPY } from "@/lib/licensing/license-record";
import {
  RENEWAL_COPY,
  type RenewalView,
  renewalDisplayCopy,
} from "@/lib/renewals/display";

/** What a return from a renewal Checkout shows at the panel's top (04 §9.37, §11.11). */
export type RenewalCheckoutLine =
  | { kind: "checking" }
  | { kind: "paid"; message: string }
  | { kind: "canceled" };

/**
 * 04 §9.37 RenewalPanel (P22b; 07 D126, D134): the hairline card (canvas and surface are both white, so the border
 * draws it) with "Renewal" and the state's pill, the status line (the renewal date, the term's end, beside the
 * auto-renewal status), the state's sentence when it adds something (Q-218), the reason line, the FactList and the
 * charge line, and in `account` mode the lock line once the price locked (P22d, Q-227). `account` is
 * /licenses/[licenseId]'s: a Checkout return's line on top ("Checking your payment…", the paid line, or the canceled
 * Banner), and **Pay now · {total}** when the page passes it (payment_needed, the open row's amount; P22e).
 * A notified increase adds PriceChangeCard with Decline, and a lower price its decrease line (P22f; owner answers
 * Q-239, Q-240); Turn off and Renew now come with P22g. `token` is /l's (04 §10.2 item 9a), with one full-width
 * secondary **Manage in My licenses** through the sign-in, and no reason line (a forwarded /l link shows only what 9a
 * lists).
 */
export function RenewalPanel(
  props:
    | {
        mode: "account";
        view: RenewalView;
        /** Pay now and its total, when the page decided it shows (05 WF-15: the page's one primary). */
        payNow?: { action: PayNowAction; total: string } | null;
        checkout?: RenewalCheckoutLine | null;
      }
    | { mode: "token"; view: RenewalView; manageHref: string },
) {
  const copy = renewalDisplayCopy(props.view);
  // My licenses only, as the row (owner answer Q-227): a forwarded /l link shows only what 04 §10.2 item 9a lists.
  const lockLine = props.mode === "account" ? copy.lockLine : null;
  const checkout = props.mode === "account" ? props.checkout : null;
  const payNow = props.mode === "account" ? props.payNow : null;

  return (
    <section aria-labelledby="renewal-heading" className={LICENSE_FACTS_CARD}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <h2 id="renewal-heading" className="text-title-2 text-ink">
          {RENEWAL_COPY.heading}
        </h2>
        <StatusPill tone={copy.pill.tone} dot={copy.pill.dot}>
          {copy.pill.label}
        </StatusPill>
      </div>
      {checkout ? <CheckoutReturnLine line={checkout} /> : null}
      {copy.statusLine || copy.sentence || lockLine ? (
        <div className="flex flex-col gap-1">
          {copy.statusLine ? (
            <p className="text-callout font-semibold text-ink tabular-nums">
              {copy.statusLine}
            </p>
          ) : null}
          {copy.sentence ? (
            <p className="text-callout text-ink tabular-nums">
              {copy.sentence}
            </p>
          ) : null}
          {lockLine ? (
            <p className="text-footnote text-ink-2 tabular-nums wrap-anywhere">
              {lockLine}
            </p>
          ) : null}
          {props.mode === "account" && copy.reasonLine ? (
            <p className="text-footnote text-ink-2 tabular-nums">
              {copy.reasonLine}
            </p>
          ) : null}
          {props.mode === "account" && copy.decreaseLine ? (
            <p className="text-footnote text-ink-2 tabular-nums wrap-anywhere">
              {copy.decreaseLine}
            </p>
          ) : null}
        </div>
      ) : null}
      {props.mode === "account" && copy.priceChange && props.view.proposal ? (
        <PriceChangeCard
          licenseId={props.view.licenseId}
          proposalId={props.view.proposal.id}
          declinable={props.view.proposal.declinableNow}
          copy={copy.priceChange}
        />
      ) : null}
      <FactList
        facts={copy.facts.map((f) => ({
          label: f.label,
          value: <span className="tabular-nums">{f.value}</span>,
        }))}
        className="wrap-anywhere"
      />
      {copy.note ? (
        <p className="text-footnote text-ink-2">{copy.note}</p>
      ) : null}
      {payNow ? (
        <PayNowForm action={payNow.action} total={payNow.total} />
      ) : null}
      {props.mode === "token" ? (
        // Never prefetched: /l asks nothing of the sign-in until the tap (Q-193).
        <Button asChild variant="secondary" className="w-full">
          <Link href={props.manageHref} prefetch={false}>
            {LICENSE_RECORD_COPY.myLicenses.manage}
          </Link>
        </Button>
      ) : null}
    </section>
  );
}

/** The return's line: a spinner while the payment is checked, the paid line (the page toasts it too), or the Banner. */
function CheckoutReturnLine({ line }: { line: RenewalCheckoutLine }) {
  const words = RENEWAL_COPY.checkoutReturn;
  switch (line.kind) {
    case "checking":
      return (
        <p
          role="status"
          className="flex items-center gap-2 text-callout text-ink"
        >
          <LoaderCircle
            aria-hidden
            size={16}
            strokeWidth={2}
            className="shrink-0 animate-spin text-ink-2"
          />
          {words.checking}
        </p>
      );
    case "paid":
      return (
        <p
          role="status"
          className="text-callout font-semibold text-ink tabular-nums"
        >
          {line.message}
        </p>
      );
    case "canceled":
      return <Banner tone="info">{words.canceled}</Banner>;
  }
}
