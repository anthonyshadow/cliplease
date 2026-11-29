"use client";

import { Check } from "lucide-react";
import {
  type ChangeEvent,
  type KeyboardEvent,
  useId,
  useRef,
  useState,
} from "react";
import { Button } from "@/components/ui/button";
import { MaskedAddress } from "@/components/ui/masked-address";
import {
  FIELD_ERROR,
  FieldMessages,
  fieldIds,
  TextField,
} from "@/components/ui/text-field";
import { useFocusAfterRender } from "@/components/ui/use-focus-after-render";
import { useResendTimer } from "@/components/ui/use-resend-timer";
import { detailsFieldError } from "@/lib/licensing/details";
import {
  INLINE_EMAIL_CODE_COPY,
  INLINE_EMAIL_CODE_ERRORS,
  type InlineEmailCodeErrorKey,
  inlineEmailCodeErrorKey,
  RENEWAL_OPT_IN_COPY,
} from "@/lib/renewals/opt-in";
import { maskEmail, normalizeOtpInput } from "@/lib/sign-in";
import { cn } from "@/lib/utils";
import { normalizeEmail } from "@/lib/validation/email";

const COPY = INLINE_EMAIL_CODE_COPY;

/** Where focus goes once the step has re-rendered. */
type FocusTarget = "email" | "send" | "code" | "confirmed";

const FOCUS_SELECTORS: Record<FocusTarget, string> = {
  email: "[data-inline-email]",
  send: "[data-send-code]",
  code: "[data-inline-code]",
  confirmed: "[data-email-confirmed]",
};

/** The browser auth client, loaded on first use: nothing auth-related loads before the box is ticked (J7.20; DS-31). */
const loadAuthClient = async () =>
  (await import("@/lib/auth-client")).authClient;

const offline = () => navigator.onLine === false;

/**
 * 04 §9.36 InlineEmailCode: confirms the Email with /sign-in's Better Auth calls (send, then verify-and-sign-in), no
 * Server Action. Send · Sending · Code · Checking · Confirmed, each failure under the control it came from (a send's under
 * Send code, a check's under the code field), never while typing. The Email field here and Your details' are one value
 * (owner answer Q-222); the Code step lasts while it still names the address the code went to. The 6th digit verifies at
 * once (once per code). A session with the same email is confirmed by the page; another session's email is offered.
 * Focus moves to the code field when a code is sent and to the Confirmed line when confirmed; a polite live region
 * says both.
 */
export function InlineEmailCode({
  email,
  onEmailChange,
  sessionEmail,
  confirmed,
  required,
  onConfirmed,
}: {
  /** The Email, shared with Your details. */
  email: string;
  onEmailChange: (email: string) => void;
  /** The signed-in email (normalized), or null. */
  sessionEmail: string | null;
  /** The page has the email confirmed: the block is its one line. */
  confirmed: boolean;
  /** RENEWAL_OPT_IN_COPY.confirmFirst is due (a press, or `auth_required`), until a failure of the block's own. */
  required: boolean;
  /** A code checked, or the session's email taken: signed in as `email`. */
  onConfirmed: (email: string) => void;
}) {
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [emailError, setEmailError] = useState<string | null>(null);
  const [failure, setFailure] = useState<InlineEmailCodeErrorKey | null>(null);
  const [pending, setPending] = useState<"send" | "verify" | null>(null);
  const resendTimer = useResendTimer();
  const [live, setLive] = useState("");
  const busy = useRef(false); // one call at a time: the 6th digit, Enter and clicks never overlap
  const lastTried = useRef<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const focusTarget = useRef<FocusTarget>("code");
  const focusAfterRender = useFocusAfterRender(() =>
    root.current?.querySelector<HTMLElement>(
      FOCUS_SELECTORS[focusTarget.current],
    ),
  );
  const introId = useId();
  const sendId = useId();
  const codeId = useId();
  const address = normalizeEmail(email);
  const codeStep = sentTo !== null && address === sentTo;

  const moveFocus = (target: FocusTarget) => {
    focusTarget.current = target;
    focusAfterRender();
  };

  const fail = (key: InlineEmailCodeErrorKey, target: FocusTarget) => {
    if (key === "invalidEmail") {
      setEmailError(INLINE_EMAIL_CODE_ERRORS.invalidEmail);
      moveFocus("email");
      return;
    }
    setFailure(key);
    moveFocus(target);
  };

  const confirm = (confirmedEmail: string) => {
    setLive(COPY.liveConfirmed);
    onConfirmed(confirmedEmail);
    moveFocus("confirmed");
  };

  async function send() {
    if (busy.current) return;
    const problem = detailsFieldError("buyerEmail", email);
    if (problem) {
      setEmailError(problem);
      moveFocus("email");
      return;
    }
    busy.current = true;
    setPending("send");
    setFailure(null);
    setEmailError(null);
    const from: FocusTarget = codeStep ? "code" : "send";
    try {
      const client = await loadAuthClient();
      const { error } = await client.emailOtp.sendVerificationOtp({
        email: address,
        type: "sign-in",
      });
      if (error) {
        fail(inlineEmailCodeErrorKey(error, "send"), from);
        return;
      }
      setSentTo(address);
      setCode("");
      lastTried.current = null;
      resendTimer.sent();
      setLive(COPY.liveSent(maskEmail(address)));
      moveFocus("code");
    } catch {
      fail(offline() ? "offline" : "sendFailed", from);
    } finally {
      busy.current = false;
      setPending(null);
    }
  }

  async function verify(raw: string) {
    if (busy.current || sentTo === null) return;
    const otp = normalizeOtpInput(raw);
    if (otp === null) {
      fail("badCode", "code");
      return;
    }
    busy.current = true;
    lastTried.current = otp;
    setPending("verify");
    setFailure(null);
    try {
      const client = await loadAuthClient();
      const { error } = await client.signIn.emailOtp({ email: sentTo, otp });
      if (error) {
        fail(inlineEmailCodeErrorKey(error, "verify"), "code");
        return;
      }
      confirm(sentTo);
    } catch {
      fail(offline() ? "offline" : "generic", "code");
    } finally {
      busy.current = false;
      setPending(null);
    }
  }

  function changeCode(event: ChangeEvent<HTMLInputElement>) {
    const value = event.target.value;
    setCode(value);
    const otp = normalizeOtpInput(value);
    if (otp !== null && otp !== lastTried.current) void verify(otp);
  }

  const onEnter =
    (action: () => void) => (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      action();
    };

  function changeEmail() {
    if (busy.current) return;
    setSentTo(null);
    setFailure(null);
    moveFocus("email");
  }

  const message =
    failure !== null
      ? INLINE_EMAIL_CODE_ERRORS[failure]
      : required
        ? RENEWAL_OPT_IN_COPY.confirmFirst
        : null;
  const otherSession =
    sessionEmail !== null && sessionEmail !== address ? sessionEmail : null;

  return (
    <div ref={root} className="flex flex-col gap-3 pl-8.5">
      <p aria-live="polite" className="sr-only">
        {live}
      </p>
      {confirmed ? (
        <p
          data-email-confirmed
          tabIndex={-1}
          className="flex items-start gap-2 rounded-sm text-callout text-ink"
        >
          <Check aria-hidden size={16} className="mt-0.5 shrink-0" />
          <span className="min-w-0 wrap-anywhere">
            {COPY.confirmed(address)}
          </span>
        </p>
      ) : codeStep ? (
        <fieldset aria-labelledby={introId} className="flex flex-col gap-3">
          <p id={introId} className="text-callout text-ink-2">
            {`${COPY.codeIntro} `}
            <MaskedAddress email={sentTo} />
          </p>
          <div className="flex flex-wrap items-end gap-3">
            <TextField
              id={codeId}
              data-inline-code
              label={COPY.code}
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]*"
              maxLength={6}
              value={code}
              readOnly={pending === "verify"}
              onChange={changeCode}
              onKeyDown={onEnter(() => void verify(code))}
              aria-invalid={message ? true : undefined}
              aria-describedby={message ? fieldIds(codeId).error : undefined}
              className="w-40"
              inputClassName={cn(
                "tabular-nums tracking-code",
                message && FIELD_ERROR,
              )}
            />
            <Button
              variant="secondary"
              size="sm"
              loading={pending === "verify"}
              loadingLabel={COPY.checking}
              onClick={() => void verify(code)}
              className="mb-1.5 lg:mb-1"
            >
              {COPY.confirm}
            </Button>
          </div>
          <FieldMessages id={codeId} error={message} />
          <div className="flex flex-wrap gap-x-4">
            {resendTimer.canResend ? (
              <Button
                variant="tertiary"
                size="sm"
                className="px-0"
                loading={pending === "send"}
                loadingLabel={COPY.sending}
                onClick={() => void send()}
              >
                {COPY.resend}
              </Button>
            ) : null}
            <Button
              variant="tertiary"
              size="sm"
              className="px-0"
              disabled={pending !== null}
              onClick={changeEmail}
            >
              {COPY.differentEmail}
            </Button>
          </div>
        </fieldset>
      ) : (
        <fieldset aria-labelledby={introId} className="flex flex-col gap-3">
          <p id={introId} className="text-callout text-ink-2">
            {COPY.intro}
          </p>
          {otherSession ? (
            <div className="flex flex-col items-start gap-1">
              <p className="text-callout text-ink-2 wrap-anywhere">
                {COPY.signedInAs(otherSession)}
              </p>
              <Button
                variant="tertiary"
                size="sm"
                wrap
                className="px-0"
                onClick={() => confirm(otherSession)}
              >
                {COPY.takeSession(otherSession)}
              </Button>
            </div>
          ) : null}
          <TextField
            data-inline-email
            label={COPY.email}
            type="email"
            inputMode="email"
            autoComplete="email"
            value={email}
            error={emailError ?? undefined}
            onChange={(event) => {
              onEmailChange(event.target.value);
              setEmailError(null);
            }}
            onKeyDown={onEnter(() => void send())}
          />
          <div className="flex flex-col items-start gap-1">
            <Button
              data-send-code
              variant="secondary"
              size="sm"
              loading={pending === "send"}
              loadingLabel={COPY.sending}
              aria-describedby={message ? fieldIds(sendId).error : undefined}
              onClick={() => void send()}
            >
              {COPY.send}
            </Button>
            <FieldMessages id={sendId} error={message} />
          </div>
        </fieldset>
      )}
    </div>
  );
}
