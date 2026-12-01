import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import type { ReactNode } from "react";
import { READING_COLUMN, SHELL_MAIN } from "@/components/layout/gutter";
import { CheckoutHoldClock } from "@/components/license/checkout-hold-clock";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { PRIMARY_WIDTH, TERTIARY } from "@/components/ui/primary-width";
import { formatMoney } from "@/lib/format";
import { CHECKOUT_COPY } from "@/lib/licensing/checkout-copy";
import { cn } from "@/lib/utils";
import {
  type FakeCheckout,
  openFakeCheckout,
} from "@/server/payments/fake-checkout";
import {
  fakeCheckoutCancel,
  fakeCheckoutExpire,
  fakeCheckoutExtend,
  fakeCheckoutPay,
} from "./actions";

const COPY = CHECKOUT_COPY;

export const metadata: Metadata = {
  title: COPY.fakeTitle,
  robots: { index: false, follow: false },
};

/**
 * Pay's work after the response can capture an auto-approve request and send the creator's transfer (07 D75, D81):
 * every route that can send one stops within 60 s, inside the 2-minute claim lease (P19b). Its actions file is "use
 * server", which can't export it.
 */
export const maxDuration = 60;

/**
 * S28, the fake driver's checkout (05 §10; 07 D35), development and test only: the request's snapshot laid out like
 * Stripe's two line items (and, for an auto-renewal opt-in, its submit line under the total, 07 D142), the unpaid hold's
 * clock with Pay under it, then Cancel and Let it expire (02 §5.8), which stay whatever the clock says (owner answer
 * Q-176). A renewal's recovery Checkout (P22e) reads "Renewal · {title}" and "Charged now, no hold. Renews {code}.", with
 * no clock. 05 §10 draws no NavBar, so the page brings its own <main> in the reading column. A request past checkout
 * goes to its /r page (a renewal row to /licenses). Like Stripe's, these three buttons show no pending label: each
 * answers with a redirect.
 */
export default async function FakeCheckoutPage({
  params,
}: PageProps<"/dev/fake-checkout/[requestId]">) {
  const checkout = await openFakeCheckout((await params).requestId);
  if (!checkout) notFound();
  if (!checkout.open) redirect(checkout.returnPath());
  const total = formatMoney(checkout.amountTotalCents, checkout.currency);
  const pay = (
    <form
      action={fakeCheckoutPay.bind(null, checkout.id)}
      className="flex flex-col"
    >
      <Button type="submit" className={PRIMARY_WIDTH}>
        {COPY.pay(total)}
      </Button>
    </form>
  );
  return (
    <main className={SHELL_MAIN}>
      <div className={READING_COLUMN}>
        <Banner tone="warning" live={false}>
          {COPY.fakeBanner}
        </Banner>
        {checkout.renewal ? (
          // A renewal's recovery Checkout (P22e; owner answer Q-230): charged now, so no hold and no clock.
          <>
            <Heading
              title={COPY.renewal.label(checkout.title)}
              line={COPY.renewal.line(checkout.scope)}
            />
            <Lines checkout={checkout} />
            <p className="text-footnote text-ink-2 tabular-nums">
              {COPY.renewal.noHold(checkout.renewal.renewedCode)}
            </p>
            {pay}
          </>
        ) : (
          <LicenseCheckout checkout={checkout} pay={pay} />
        )}
        <div className="flex flex-col gap-3">
          <form action={fakeCheckoutCancel.bind(null, checkout.id)}>
            <Button type="submit" variant="secondary">
              {COPY.cancel}
            </Button>
          </form>
          <form action={fakeCheckoutExpire.bind(null, checkout.id)}>
            <Button type="submit" variant="tertiary" className={TERTIARY}>
              {COPY.letItExpire}
            </Button>
          </form>
        </div>
      </div>
    </main>
  );
}

function Heading({ title, line }: { title: string; line: string }) {
  return (
    <div className="flex flex-col gap-1">
      <h1 className="text-title-1 text-ink wrap-anywhere">{title}</h1>
      <p className="text-body text-ink-2">{line}</p>
    </div>
  );
}

/** Stripe's two line items and the total. */
function Lines({ checkout }: { checkout: FakeCheckout }) {
  const lines = [
    { label: COPY.license, cents: checkout.licensePriceCents },
    { label: COPY.serviceFee, cents: checkout.platformFeeCents },
    { label: COPY.total, cents: checkout.amountTotalCents, total: true },
  ];
  return (
    <dl className="flex flex-col gap-2">
      {lines.map((line) => (
        <div
          key={line.label}
          className={cn(
            "flex items-baseline justify-between gap-4 text-body text-ink",
            line.total && "font-semibold",
          )}
        >
          <dt>{line.label}</dt>
          <dd className="tabular-nums">
            {formatMoney(line.cents, checkout.currency)}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** A license checkout: the snapshot, the opt-in's submit line, and the unpaid hold's clock with Pay under it. */
function LicenseCheckout({
  checkout,
  pay,
}: {
  checkout: FakeCheckout;
  pay: ReactNode;
}) {
  return (
    <>
      <Heading
        title={checkout.title}
        line={checkout.exclusive ? checkout.label : checkout.scope}
      />
      <Lines checkout={checkout} />
      {checkout.renewalConsentLine ? (
        <p className="text-footnote text-ink-2 tabular-nums">
          {checkout.renewalConsentLine}
        </p>
      ) : null}
      <CheckoutHoldClock
        holdUntil={checkout.holdUntil.toISOString()}
        sessionEndsAt={checkout.sessionEndsAt.toISOString()}
        now={checkout.now.toISOString()}
        extend={fakeCheckoutExtend.bind(null, checkout.id)}
        releaseUrl={`/dev/fake-checkout/${checkout.id}/release`}
        licensePath={checkout.licensePath}
      >
        {pay}
      </CheckoutHoldClock>
    </>
  );
}
