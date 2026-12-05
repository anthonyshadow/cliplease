import "server-only";
import { Resend } from "resend";
import { within } from "@/lib/upload/retry";
import { env, ownerEmail } from "@/server/env";
import { EmailSendError, type EmailSendErrorKind } from "../errors";
import { isRecipientAllowed, RECIPIENT_NOT_ALLOWED } from "../recipients";
import type { EmailDriver } from "../types";

/**
 * One send's time limit (P26): well under the cron's 15 s reserve. A send that lands after it is safe to try again, since
 * every try carries the row's idempotency key (Resend keeps it 24 h).
 */
export const RESEND_SEND_TIMEOUT_MS = 8_000;

/** The part of Resend's client the driver uses, so a test can stand in for it. */
export type ResendEmails = Pick<Resend["emails"], "send">;

const TIMED_OUT = Symbol("timed out");

/**
 * The production transport (02 §5.10; research §7): html and text come from render(), never Resend's `react:` prop, so
 * the console driver shows exactly what Resend sends. Resend answers a failure instead of throwing; the driver throws it
 * as an EmailSendError. It refuses whom `sender` (EMAIL_FROM) can't reach: the test sender's rule (owner answer Q-286).
 */
export function createResendDriver({
  apiKey,
  sender = env.EMAIL_FROM,
  owner = ownerEmail(),
  emails = new Resend(apiKey).emails,
}: {
  apiKey: string;
  sender?: string;
  owner?: string | null;
  emails?: ResendEmails;
}): EmailDriver {
  return {
    provider: "resend",
    refuses: (to) =>
      isRecipientAllowed(to, sender, owner) ? null : RECIPIENT_NOT_ALLOWED,
    async send({ from, to, subject, html, text }, options) {
      const result = await within(
        emails.send(
          { from, to, subject, html, text },
          { idempotencyKey: options?.idempotencyKey },
        ),
        RESEND_SEND_TIMEOUT_MS,
        TIMED_OUT,
      );
      if (result === TIMED_OUT) {
        throw new EmailSendError({
          kind: "transient",
          providerCode: "timeout",
        });
      }
      if (result.error) {
        throw new EmailSendError(classifyResendError(result.error));
      }
      return { providerMessageId: result.data.id };
    },
  };
}

/** Resend's error names that a later try can get past. */
const RATE_LIMITED = new Set([
  "rate_limit_exceeded",
  "daily_quota_exceeded",
  "monthly_quota_exceeded",
]);
const TRANSIENT = new Set([
  "application_error",
  "internal_server_error",
  "concurrent_idempotent_requests",
]);

/**
 * Pure. A Resend error's kind and code, from its name and status only (its message can carry an address). A name that
 * isn't one of Resend's codes is recorded as `unknown`.
 */
export function classifyResendError(error: {
  name: string;
  statusCode: number | null;
}): { kind: EmailSendErrorKind; providerCode: string } {
  const providerCode = /^[a-z_]{1,64}$/.test(error.name)
    ? error.name
    : "unknown";
  return { kind: kindOf(providerCode, error.statusCode), providerCode };
}

/** A 403 `validation_error` is the test sender refusing a recipient other than the account's own (research §7). */
function kindOf(code: string, status: number | null): EmailSendErrorKind {
  if (status === 403 && code === "validation_error") return "not_allowed";
  if (RATE_LIMITED.has(code) || status === 429) return "rate_limited";
  if (TRANSIENT.has(code) || status === null || status >= 500) {
    return "transient";
  }
  return "permanent";
}
