"use client";

import { useState } from "react";
import { turnOffAutoRenew } from "@/app/(buyer)/licenses/[licenseId]/actions";
import { Button } from "@/components/ui/button";
import { ConfirmSheet } from "@/components/ui/confirm-sheet";
import { PRIMARY_WIDTH } from "@/components/ui/primary-width";
import { toast } from "@/components/ui/toast";
import { usePendingAction } from "@/components/ui/use-pending-action";
import { RENEWAL_COPY } from "@/lib/renewals/display";

const COPY = RENEWAL_COPY.turnOff;

/**
 * TurnOffAutoRenewSheet (04 §9.22, §11.11; 07 D121; OQ-47), the only way to turn auto-renewal off: **Turn off
 * auto-renewal** (`secondary`) opens the warning verbatim; `primary` **Keep it on** has the initial focus, and it, Esc
 * and × call nothing. Confirming sends `confirmedWarning: true` ("Turning off…" while a charge in flight finishes), then
 * the sheet closes and a toast says what happened; the page refreshes into its new state.
 */
export function TurnOffAutoRenewSheet({
  licenseId,
  endDate,
  handle,
}: {
  licenseId: string;
  /** The current term's end, a UTC day ("20 Nov 2027"). */
  endDate: string;
  handle: string;
}) {
  const [open, setOpen] = useState(false);
  const [pending, run] = usePendingAction();

  async function onTurnOff() {
    const result = await run(() =>
      turnOffAutoRenew({ licenseId, confirmedWarning: true }),
    );
    setOpen(false);
    if (result === null) return;
    toast(result.ok ? result.data.message : result.error.message);
  }

  return (
    <ConfirmSheet
      open={open}
      onOpenChange={setOpen}
      trigger={
        <Button variant="secondary" className={PRIMARY_WIDTH}>
          {COPY.button}
        </Button>
      }
      title={COPY.title}
      description={COPY.body(endDate, handle)}
      confirmLabel={COPY.confirm}
      confirmVariant="secondary"
      confirmLoading={pending}
      confirmLoadingLabel={COPY.pending}
      onConfirm={(event) => {
        event.preventDefault();
        void onTurnOff();
      }}
      cancelLabel={COPY.keep}
      cancelVariant="primary"
    />
  );
}
