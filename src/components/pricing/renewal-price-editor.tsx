"use client";

import { type FormEvent, useRef, useState } from "react";
import {
  type ProposeRenewalPriceOutcome,
  proposeRenewalPrice,
} from "@/app/(dashboard)/dashboard/licenses/[licenseId]/actions";
import { Button } from "@/components/ui/button";
import { ConfirmSheet } from "@/components/ui/confirm-sheet";
import { PRIMARY_WIDTH } from "@/components/ui/primary-width";
import { TextField } from "@/components/ui/text-field";
import { toast } from "@/components/ui/toast";
import { usePendingAction } from "@/components/ui/use-pending-action";
import type { Currency } from "@/lib/domain/values";
import { formatMoney } from "@/lib/format";
import { CURRENCY_DISPLAY } from "@/lib/money/currency";
import { parseWholeDollars } from "@/lib/pricing/multiplier";
import {
  CREATOR_LICENSE_COPY,
  RENEWAL_PRICE_FIELD,
  renewalPriceInvalidMessage,
} from "@/lib/renewals/creator-copy";
import { validateRenewalPrice } from "@/lib/renewals/price";
import type { ActionResult } from "@/lib/result";
import { WHOLE_DOLLARS_MESSAGE } from "@/lib/validation/pricing";

const COPY = CREATOR_LICENSE_COPY.editor;

type Confirm = Extract<
  ProposeRenewalPriceOutcome,
  { kind: "confirm_extension" }
>;

/**
 * 04 §9.38 RenewalPriceEditor (05 §6.12 callouts 7–8; owner answers Q-239, Q-240): "New renewal price" in whole dollars
 * with the currency's adornment, a live preview of what the buyer pays and the creator gets at the platform's fee (not a
 * live region), and Save renewal price. The server decides what saving does: its result line replaces the helper
 * (role="status") and a toast repeats it; a short notice first asks to extend the term for free (a ConfirmSheet, Save
 * and extend · Not now). Refusals go under the field, shown on submit, never while typing (04 §9.6).
 */
export function RenewalPriceEditor({
  licenseId,
  currency,
  feeBps,
}: {
  licenseId: string;
  currency: Currency;
  /** The platform's fee now (env), for the preview only: the server prices the save itself. */
  feeBps: number;
}) {
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [line, setLine] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<
    (Confirm & { licensePriceCents: number }) | null
  >(null);
  const [saving, run] = usePendingAction();
  const [extending, runExtend] = usePendingAction();
  const input = useRef<HTMLInputElement>(null);
  const cents = parseWholeDollars(text);
  const checked =
    cents === null ? null : validateRenewalPrice(cents, currency, feeBps);
  const money = (c: number) => formatMoney(c, currency);

  function settle(
    result: ActionResult<ProposeRenewalPriceOutcome> | null,
    licensePriceCents: number,
  ) {
    if (result === null) return;
    if (!result.ok) {
      const { code, fields, message } = result.error;
      setError(
        fields?.[RENEWAL_PRICE_FIELD]?.[0] ??
          (code === "failed" ? COPY.errors.failed : message),
      );
      input.current?.focus();
      return;
    }
    if (result.data.kind === "confirm_extension") {
      setConfirm({ ...result.data, licensePriceCents });
      return;
    }
    setText("");
    setLine(result.data.line);
    toast(result.data.line);
  }

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLine(null);
    if (cents === null || checked === null) {
      setError(WHOLE_DOLLARS_MESSAGE);
      input.current?.focus();
      return;
    }
    if (!checked.ok) {
      setError(renewalPriceInvalidMessage(checked.reason, currency));
      input.current?.focus();
      return;
    }
    setError(null);
    const result = await run(() =>
      proposeRenewalPrice({ licenseId, licensePriceCents: cents }),
    );
    settle(result, cents);
  }

  async function onExtend(licensePriceCents: number) {
    const result = await runExtend(() =>
      proposeRenewalPrice({
        licenseId,
        licensePriceCents,
        confirmExtension: true,
      }),
    );
    setConfirm(null);
    settle(result, licensePriceCents);
  }

  return (
    <form
      data-renewal-price-editor
      noValidate
      onSubmit={onSubmit}
      className="flex min-w-0 flex-col gap-3"
    >
      <TextField
        ref={input}
        name={RENEWAL_PRICE_FIELD}
        label={COPY.label}
        prefix={CURRENCY_DISPLAY[currency].prefix}
        inputMode="decimal"
        autoComplete="off"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setError(null);
        }}
        helper={line ? undefined : COPY.helper}
        error={error ?? undefined}
        inputClassName="tabular-nums"
      />
      {checked?.ok ? (
        <p className="text-footnote text-ink-2 tabular-nums wrap-anywhere">
          {COPY.preview(
            money(checked.price.totalCents),
            money(checked.price.platformFeeCents),
            money(checked.price.licensePriceCents),
          )}
        </p>
      ) : null}
      <p
        role="status"
        className="text-footnote text-ink wrap-anywhere empty:hidden"
      >
        {line}
      </p>
      <Button
        type="submit"
        className={PRIMARY_WIDTH}
        loading={saving}
        loadingLabel={COPY.saving}
      >
        {COPY.save}
      </Button>
      <p className="text-footnote text-ink-2">{COPY.onlyBuyer}</p>
      <ConfirmSheet
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
        title={COPY.extension.title}
        description={
          confirm
            ? COPY.extension.body(
                confirm.renewalDate,
                confirm.extendTo,
                confirm.total,
              )
            : null
        }
        confirmLabel={COPY.extension.confirm}
        confirmVariant="primary"
        confirmLoading={extending}
        confirmLoadingLabel={COPY.saving}
        onConfirm={(event) => {
          event.preventDefault();
          if (confirm) void onExtend(confirm.licensePriceCents);
        }}
        cancelLabel={COPY.extension.cancel}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          input.current?.focus();
        }}
      />
    </form>
  );
}
