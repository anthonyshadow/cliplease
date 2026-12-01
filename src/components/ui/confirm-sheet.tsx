"use client";

import { AlertDialog } from "radix-ui";
import { type MouseEvent, type ReactNode, useEffect, useRef } from "react";
import { Button, type ButtonLoadingProps } from "./button";
import {
  CLOSE_BUTTON_CLASS,
  CloseGlyph,
  Grabber,
  SCRIM_CLASS,
  SHEET_BODY_CLASS,
  SHEET_CLASS,
  SHEET_FOOTER_CLASS,
  SHEET_HEADER_CLASS,
} from "./sheet";

/** While the confirm action runs it shows `confirmLoadingLabel` ("Revoking…"), so the label is required with it. */
type ConfirmLoading =
  | { confirmLoading?: false; confirmLoadingLabel?: undefined }
  | { confirmLoading: boolean; confirmLoadingLabel: string };

export type ConfirmSheetProps = {
  /** The element that opens the sheet (wrapped with AlertDialog Trigger `asChild`). */
  trigger?: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  title: ReactNode;
  /** Read before the buttons: linked by aria-describedby. Leave it out when the title says everything. */
  description?: ReactNode;
  /** Above the description, outside it: a status Banner the sheet's state brings (the Disable sheet's still-open one). */
  lead?: ReactNode;
  /** Where focus goes when the sheet closes; by default it returns to `trigger`. */
  onCloseAutoFocus?: (event: Event) => void;
  children?: ReactNode;
  /** Left out when the sheet's state leaves only the safe action (the Disable sheet once only captures are left). */
  confirmLabel?: string;
  confirmVariant?: "destructive" | "primary" | "secondary";
  onConfirm?: (event: MouseEvent<HTMLButtonElement>) => void;
  /** The safe action, e.g. "Keep license", "Not now". */
  cancelLabel: string;
  /** `primary` only for TurnOffAutoRenewSheet, whose safe action is the primary (04 §9.22). */
  cancelVariant?: "secondary" | "primary";
} & ConfirmLoading;

/**
 * 04 §9.22: Sheet visuals on Radix AlertDialog (`role="alertdialog"`). The safe button gets the initial focus. The
 * only place a `destructive` Button appears. Esc, the close button and the safe button dismiss; a scrim tap doesn't.
 * `onConfirm` runs first; call `event.preventDefault()` in it to keep the sheet open while work runs (with
 * `confirmLoading`), then close it through `open` / `onOpenChange`.
 */
export function ConfirmSheet({
  trigger,
  open,
  onOpenChange,
  title,
  description,
  lead,
  children,
  confirmLabel,
  confirmVariant = "destructive",
  confirmLoading = false,
  confirmLoadingLabel,
  onConfirm,
  cancelLabel,
  cancelVariant = "secondary",
  onCloseAutoFocus,
}: ConfirmSheetProps) {
  // Two Cancel parts (the close button and the safe button) share Radix's one cancel ref, so the initial focus is
  // set here explicitly rather than left to whichever attached last.
  const safeRef = useRef<HTMLButtonElement>(null);
  const loading: ButtonLoadingProps =
    confirmLoadingLabel === undefined
      ? {}
      : { loading: confirmLoading, loadingLabel: confirmLoadingLabel };
  const onlySafe = confirmLabel === undefined;
  // A confirm that goes while the sheet is open takes the focus with it: it moves to the safe button, the one left.
  useEffect(() => {
    if (onlySafe) safeRef.current?.focus({ preventScroll: true });
  }, [onlySafe]);
  // Both footer buttons wrap a long label at 320 px ("Decline and turn off auto-renewal") instead of overflowing.
  const confirm = onlySafe ? null : (
    <AlertDialog.Action asChild>
      <Button variant={confirmVariant} wrap {...loading} onClick={onConfirm}>
        {confirmLabel}
      </Button>
    </AlertDialog.Action>
  );
  const safe = (
    <AlertDialog.Cancel asChild>
      <Button ref={safeRef} variant={cancelVariant} wrap>
        {cancelLabel}
      </Button>
    </AlertDialog.Cancel>
  );
  // The footer takes the primary first (stacked on mobile, reversed to the right from md).
  const safeIsPrimary = cancelVariant === "primary";
  return (
    <AlertDialog.Root open={open} onOpenChange={onOpenChange}>
      {trigger ? (
        <AlertDialog.Trigger asChild>{trigger}</AlertDialog.Trigger>
      ) : null}
      <AlertDialog.Portal>
        <AlertDialog.Overlay className={SCRIM_CLASS} />
        <AlertDialog.Content
          className={SHEET_CLASS}
          // Radix links a Description when there is one; without one it must be told there is none.
          {...(description ? {} : { "aria-describedby": undefined })}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            safeRef.current?.focus({ preventScroll: true });
          }}
          onCloseAutoFocus={onCloseAutoFocus}
        >
          <Grabber />
          <div className={SHEET_HEADER_CLASS}>
            <AlertDialog.Title className="min-w-0 flex-1 pt-2.5 text-title-2 text-ink">
              {title}
            </AlertDialog.Title>
            <AlertDialog.Cancel
              aria-label="Close"
              className={CLOSE_BUTTON_CLASS}
            >
              <CloseGlyph />
            </AlertDialog.Cancel>
          </div>
          <div className={SHEET_BODY_CLASS}>
            {lead ? <div className="mb-4">{lead}</div> : null}
            {description ? (
              <AlertDialog.Description className="text-body text-ink">
                {description}
              </AlertDialog.Description>
            ) : null}
            {children}
          </div>
          <div className={SHEET_FOOTER_CLASS}>
            {safeIsPrimary ? safe : confirm}
            {safeIsPrimary ? confirm : safe}
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
