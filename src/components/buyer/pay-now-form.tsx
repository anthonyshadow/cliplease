"use client";

import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { PRIMARY_WIDTH } from "@/components/ui/primary-width";
import { useFormAction } from "@/components/ui/use-form-action";
import { RENEWAL_COPY } from "@/lib/renewals/display";
import type { ActionError } from "@/lib/result";

/** The page's payRenewalNow, bound to its license. */
export type PayNowAction = (
  state: ActionError | null,
  formData: FormData,
) => Promise<ActionError | null>;

/**
 * Pay now · {total} (04 §9.37 payment_needed, §11.11; 05 §4.10 callout 12): a form post of `action`, which reads
 * "Starting checkout…" while it runs and then goes to Checkout (a full navigation, never prefetched). A refusal shows
 * above it in a Banner, announced again on each refusal (never red: 04 §9.37); "already paid" is info. Full width below
 * md, its own width from md (07 D149), with "Renewal closes 30 minutes before your license ends." under it.
 */
export function PayNowForm({
  action,
  total,
}: {
  action: PayNowAction;
  total: string;
}) {
  const { state, pending, resultKey, formProps } = useFormAction(action, null);
  return (
    <form {...formProps} className="flex flex-col gap-3">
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
        loading={pending}
        loadingLabel={RENEWAL_COPY.payNow.pending}
        className={PRIMARY_WIDTH}
      >
        {RENEWAL_COPY.payNow.label(total)}
      </Button>
      <p className="text-footnote text-ink-2">{RENEWAL_COPY.payNow.closes}</p>
    </form>
  );
}
