"use client";

import type { ReactNode } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { PRIMARY_WIDTH } from "@/components/ui/primary-width";
import { useFormAction } from "@/components/ui/use-form-action";
import { RENEWAL_COPY } from "@/lib/renewals/display";
import type { ActionError } from "@/lib/result";
import { cn } from "@/lib/utils";

/** The page's payRenewalNow, bound to its license. */
export type PayNowAction = (
  state: ActionError | null,
  formData: FormData,
) => Promise<ActionError | null>;

/**
 * A renewal Checkout's form (Pay now, Renew now, Renew for): `children` (Renew's opt-in), then a form post of `action`,
 * which reads "Starting checkout…" while it runs and then goes to Checkout (a full navigation, never prefetched). A
 * refusal shows above the button in a Banner, announced again on each refusal (never red: 04 §9.37); "already paid" is
 * info. Full width below md, its own width from md (07 D149); its label, which carries the total, wraps at 320 and
 * draws its figures tabular (P25d); `note` under it.
 */
export function RenewalCheckoutForm({
  action,
  label,
  note,
  children,
}: {
  action: PayNowAction;
  label: string;
  note: string;
  children?: ReactNode;
}) {
  const { state, pending, resultKey, formProps } = useFormAction(action, null);
  return (
    <form {...formProps} className="flex flex-col gap-3">
      {children}
      {state ? (
        <Banner
          key={resultKey}
          tone={state.error.code === "already_paid" ? "info" : "warning"}
        >
          {state.error.message}
        </Banner>
      ) : null}
      <Button
        type="submit"
        wrap
        loading={pending}
        loadingLabel={RENEWAL_COPY.payNow.pending}
        className={cn(PRIMARY_WIDTH, "tabular-nums")}
      >
        {label}
      </Button>
      <p className="text-footnote text-ink-2">{note}</p>
    </form>
  );
}

/**
 * Pay now · {total} (04 §9.37 payment_needed, §11.11; 05 §4.10 callout 12), with "Renewal closes 30 minutes before your
 * license ends." under it.
 */
export function PayNowForm({
  action,
  total,
}: {
  action: PayNowAction;
  total: string;
}) {
  return (
    <RenewalCheckoutForm
      action={action}
      label={RENEWAL_COPY.payNow.label(total)}
      note={RENEWAL_COPY.payNow.closes}
    />
  );
}
