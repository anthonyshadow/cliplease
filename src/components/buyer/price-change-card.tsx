"use client";

import { useState } from "react";
import { declineRenewalPrice } from "@/app/(buyer)/licenses/[licenseId]/actions";
import { Button } from "@/components/ui/button";
import { ConfirmSheet } from "@/components/ui/confirm-sheet";
import { toast } from "@/components/ui/toast";
import { usePendingAction } from "@/components/ui/use-pending-action";
import { type PriceChangeCopy, RENEWAL_COPY } from "@/lib/renewals/display";

const COPY = RENEWAL_COPY.priceChange;
const NOTICE = RENEWAL_COPY.declineNotice;

/**
 * PriceChangeCard (04 §9.37; owner answers Q-239, Q-240), in the RenewalPanel on My licenses while a notified increase
 * waits for its renewal: "New renewal price", what changed (the new price's breakdown, up from the old total), the
 * renewal date it is charged on with "You don't need to do anything", the free extension when there was one, and how to
 * opt out. **Decline** (`secondary sm`, only while it can be declined) opens the decline notice (07 D137): acknowledging
 * it declines and turns auto-renewal off; Not now (the initial focus) decides nothing. The page refreshes either way.
 */
export function PriceChangeCard({
  licenseId,
  proposalId,
  declinable,
  copy,
}: {
  licenseId: string;
  proposalId: string;
  declinable: boolean;
  copy: PriceChangeCopy;
}) {
  const [open, setOpen] = useState(false);
  const [pending, run] = usePendingAction();

  async function onDecline() {
    const result = await run(() =>
      declineRenewalPrice({
        licenseId,
        proposalId,
        acknowledgedAutoRenewOff: true,
      }),
    );
    setOpen(false);
    if (result === null) return;
    toast(result.ok ? NOTICE.done : result.error.message);
  }

  return (
    <div
      data-price-change-card
      className="flex flex-col gap-3 rounded-md bg-fill p-4"
    >
      <h3 className="text-callout font-semibold text-ink">{COPY.header}</h3>
      <div className="flex flex-col gap-2 text-callout text-ink tabular-nums wrap-anywhere">
        <p>{copy.changed}</p>
        <p>{copy.applies}</p>
        {copy.extended ? <p>{copy.extended}</p> : null}
        <p className="text-ink-2">{copy.optOut}</p>
      </div>
      {declinable ? (
        <ConfirmSheet
          open={open}
          onOpenChange={setOpen}
          trigger={
            <Button variant="secondary" size="sm" className="self-start">
              {COPY.decline}
            </Button>
          }
          title={NOTICE.title}
          description={copy.noticeBody}
          confirmLabel={NOTICE.confirm}
          confirmLoading={pending}
          confirmLoadingLabel={NOTICE.pending}
          onConfirm={(event) => {
            event.preventDefault();
            void onDecline();
          }}
          cancelLabel={NOTICE.cancel}
        />
      ) : null}
    </div>
  );
}
