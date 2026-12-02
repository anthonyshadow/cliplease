import { LoaderCircle } from "lucide-react";
import Link from "next/link";
import { type PayNowAction, PayNowForm } from "@/components/buyer/pay-now-form";
import { PriceChangeCard } from "@/components/buyer/price-change-card";
import {
  RenewNowForm,
  type RenewProps,
} from "@/components/buyer/renew-now-form";
import { TurnOffAutoRenewSheet } from "@/components/buyer/turn-off-auto-renew-sheet";
import { LICENSE_FACTS_CARD } from "@/components/cleared/license-facts";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { FactList } from "@/components/ui/fact-list";
import { Notice } from "@/components/ui/notice";
import { StatusPill } from "@/components/ui/status-pill";
import { formatPostDate } from "@/lib/format";
import { LICENSE_RECORD_COPY } from "@/lib/licensing/license-record";
import {
  priceWithBreakdown,
  RENEWAL_COPY,
  type RenewalView,
  renewalDisplayCopy,
} from "@/lib/renewals/display";

/** What a return from a renewal Checkout shows at the panel's top (04 §9.37, §11.11). */
export type RenewalCheckoutLine =
  | { kind: "checking" }
  | { kind: "paid"; message: string }
  | { kind: "canceled" }
  /** The creator changed the price while the checkout was open (owner answer Q-250). */
  | { kind: "price_changed" };

type RenewalPanelProps =
  | {
      mode: "account";
      view: RenewalView;
      /** Pay now and its total, when the page decided it shows (05 WF-15: the page's one primary). */
      payNow?: { action: PayNowAction; total: string } | null;
      /** Renew now / Renew for (P22g): the buyer's own renewal offer and its action, unless a return is checked. */
      renew?: RenewProps | null;
      checkout?: RenewalCheckoutLine | null;
    }
  | { mode: "token"; view: RenewalView; manageHref: string };

/**
 * 04 §9.37 RenewalPanel (P22b; 07 D126, D134): the hairline card (canvas and surface are both white, so the border
 * draws it) with "Renewal" and the state's pill, the status line (the renewal date, the term's end, beside the
 * auto-renewal status), the state's sentence when it adds something (Q-218), the reason line, the FactList and the
 * charge line, and in `account` mode the lock line once the price locked (P22d, Q-227). `account` is
 * /licenses/[licenseId]'s: a Checkout return's line on top ("Checking your payment…", the paid line, or the canceled
 * Banner), and **Pay now · {total}** when the page passes it (payment_needed, the open row's amount; P22e).
 * A notified increase adds PriceChangeCard with Decline, and a lower price its decrease line (P22f; owner answers
 * Q-239, Q-240). P22g adds **Turn off auto-renewal** while it is on (TurnOffAutoRenewSheet), and the buyer's own renewal:
 * Renew now with auto-renewal off, Renew for during the reservation (RenewBlock). `token` is /l's (04 §10.2 item 9a), with one full-width
 * secondary **Manage in My licenses** through the sign-in, and no reason line (a forwarded /l link shows only what 9a
 * lists).
 */
export function RenewalPanel(props: RenewalPanelProps) {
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
      {props.mode === "account" && props.renew ? (
        <RenewBlock renew={props.renew} handle={props.view.creatorHandle} />
      ) : null}
      {props.mode === "account" && canTurnOff(props.view) ? (
        <TurnOffAutoRenewSheet
          licenseId={props.view.licenseId}
          endDate={formatPostDate(new Date(props.view.endsAt ?? ""))}
          handle={props.view.creatorHandle}
        />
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

/**
 * The buyer's own renewal (04 §11.11; 05 §4.10 callouts 13–16; 07 D121, D122): during a reservation, its Notice and
 * Renew for {total}; with auto-renewal off, "You can renew from {lock_date}." before the window, the "Renew for another
 * {term}" block with Renew now · {total} while it is open, and the closed line after.
 */
function RenewBlock({ renew, handle }: { renew: RenewProps; handle: string }) {
  const { offer } = renew;
  const r = RENEWAL_COPY.renewNow;
  const form = <RenewNowForm {...renew} />;
  if (offer.kind === "reservation") {
    return (
      <div className="flex flex-col gap-4">
        <Notice title={RENEWAL_COPY.reservation.title}>
          {RENEWAL_COPY.reservation.body(
            offer.opensOn,
            offer.reservedUntil,
            priceWithBreakdown(offer.price),
            handle,
          )}
        </Notice>
        {offer.window === "open" ? (
          form
        ) : (
          <p className="text-footnote text-ink-2">{r.closed}</p>
        )}
      </div>
    );
  }
  switch (offer.window) {
    case "not_open":
      return (
        <p className="text-callout text-ink-2 tabular-nums">
          {r.from(offer.opensOn)}
        </p>
      );
    case "closed":
      return <p className="text-footnote text-ink-2">{r.closed}</p>;
    case "open":
      return (
        <div className="flex flex-col gap-3">
          <h3 className="text-callout font-semibold text-ink">
            {r.heading(RENEWAL_COPY.termWord[offer.termKey])}
          </h3>
          <div className="flex flex-col gap-1 text-callout text-ink tabular-nums wrap-anywhere">
            <p>{r.price(priceWithBreakdown(offer.price))}</p>
            <p>
              {r.dates(
                formatPostDate(new Date(offer.termStartsAt)),
                formatPostDate(new Date(offer.termEndsAt)),
              )}
            </p>
          </div>
          {form}
        </div>
      );
  }
}

/** Turn off shows while auto-renewal is on (07 D121): renewing automatically, with a new price, or needing a payment. */
const canTurnOff = (v: RenewalView) =>
  v.autoRenew &&
  v.endsAt !== null &&
  (v.displayState === "auto_renew_on" ||
    v.displayState === "price_change_pending" ||
    v.displayState === "payment_needed");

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
    case "price_changed":
      return <Banner tone="info">{words.priceChanged}</Banner>;
  }
}
