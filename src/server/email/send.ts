import "server-only";
import { createHash } from "node:crypto";
import { and, asc, eq, inArray, lt, or, sql } from "drizzle-orm";
import { createElement, type ReactElement } from "react";
import { db, type Tx } from "@/db/client";
import { emailLog } from "@/db/schema";
import type { EmailLog } from "@/db/schema/types";
import { renderEmail } from "@/emails/render";
import { SignInCode } from "@/emails/sign-in-code";
import { normalizeEmail } from "@/lib/validation/email";
import { TokenCipherError } from "@/server/crypto/token-cipher";
import { env } from "@/server/env";
import { errorName, logEvent } from "@/server/log";
import { activeEmailProvider, emailDriver } from "./drivers";
import { EmailSendError } from "./errors";
import { composeLicenseApprovedEmail } from "./license-emails";
import {
  composeAutoRenewChangedEmail,
  composeRenewalLockedEmail,
  composeRenewalPaymentFailedEmail,
  composeRenewalPriceEmail,
  composeRenewalReminderEmail,
  composeRenewalSucceededEmail,
  composeReservationEmail,
} from "./renewal-emails";
import { composeRequestEmail, OBSOLETE } from "./request-emails";
import { signInCodeSubject } from "./subjects";
import type { EmailDriver, EmailProvider, EmailTemplateId } from "./types";

export type { EmailTemplateId } from "./types";

// The transactional outbox (02 §5.10; 07 D34): a transition queues its email_log rows in its own transaction, the caller
// sends them after the commit (runEffects), and webhook deliveries and the crons retry what is left. A row is sent at
// most once per key (03 I21): each send first claims the row for 2 minutes, and only the claim's own sender records its
// outcome. Senders never throw, and the error column holds a code, never a message (it could carry an address or a buyer
// link). An email that must not go out (the Resend test sender's recipient rule, a request that ended) is recorded
// failed with its reason and never retried (owner answers Q-286, Q-289).

/** Sends per row: the first one and two retries (07 D34). */
export const MAX_EMAIL_ATTEMPTS = 3;
/**
 * A claim's lease: a claimed row is "queued" again, and no other sender takes it until this long after the claim (its
 * sender then died mid-send). A row never tried waits as long for the request that queued it.
 */
const LEASE = sql`interval '2 minutes'`;
const leaseOver = lt(emailLog.updatedAt, sql`now() - ${LEASE}`);

/**
 * A failed row with attempts left, due again `attempts` minutes after its last try: a minute, then two (audit A9; owner
 * answer Q-131).
 */
const retryable = and(
  eq(emailLog.status, "failed"),
  lt(emailLog.attempts, MAX_EMAIL_ATTEMPTS),
  lt(
    emailLog.updatedAt,
    sql`now() - make_interval(mins => ${emailLog.attempts}::int)`,
  ),
);

/** A failed send's code: a provider's `<kind>:<code>`, else the error's class. */
function sendErrorCode(error: unknown): string {
  return error instanceof EmailSendError
    ? error.code
    : `send:${errorName(error)}`;
}

/** An email skipped on purpose: logged by its recipient's hash and the reason, never the address (Q-286). */
function logSkipped(fields: {
  emailLogId?: string;
  template: string;
  recipientHash: string;
  reason: string;
}): void {
  logEvent("warn", "email.skipped", fields);
}

/** email_log.recipient_hash: sha256 hex of the lowercased address (03 §3.8). */
export function recipientHash(address: string): string {
  return createHash("sha256").update(normalizeEmail(address)).digest("hex");
}

/**
 * Inserts one queued email_log row inside `tx`, the transaction of the change that causes it, or on `db` for a notice
 * that changes nothing else (a renewal reminder). Returns its id, or null when the key is already queued (ON CONFLICT
 * DO NOTHING).
 */
export async function queueEmail(
  tx: Pick<Tx, "insert">,
  email: {
    template: Exclude<EmailTemplateId, "sign-in-code">;
    /** email_log_entity_type's values a sender queues today (P22f adds the plan and the price proposal). */
    entityType:
      | "user"
      | "license_request"
      | "license"
      | "social_account"
      | "renewal_plan"
      | "renewal_price_proposal"
      | "renewal_reservation";
    entityId: string;
    idempotencyKey: string;
    to: string;
    subject: string;
  },
): Promise<string | null> {
  const [row] = await tx
    .insert(emailLog)
    .values({
      template: email.template,
      recipientHash: recipientHash(email.to),
      subject: email.subject,
      entityType: email.entityType,
      entityId: email.entityId,
      idempotencyKey: email.idempotencyKey,
      provider: activeEmailProvider(),
    })
    .onConflictDoNothing({ target: emailLog.idempotencyKey })
    .returning({ id: emailLog.id });
  return row?.id ?? null;
}

/**
 * Sends a 6-digit sign-in code (02 §5.10). The subject never contains the code, and no email_log row or log line ever
 * does (07 D47). An address the test sender can't reach is skipped, logged `email.skipped` without it, and the form
 * still says "Check your email". Better Auth swallows a failed send and answers 200, so `email.send_failed` is what shows
 * it (P17). Called only from the Better Auth sendVerificationOTP hook.
 */
export async function sendSignInCode(to: string, code: string): Promise<void> {
  const template = "sign-in-code";
  const driver = emailDriver();
  const refused = driver.refuses?.(to);
  if (refused) {
    logSkipped({ template, recipientHash: recipientHash(to), reason: refused });
    return;
  }
  try {
    await driver.send({
      template,
      from: env.EMAIL_FROM,
      to,
      subject: signInCodeSubject(),
      ...(await renderEmail(createElement(SignInCode, { code }))),
    });
  } catch (error) {
    logEvent("error", "email.send_failed", {
      template,
      error: sendErrorCode(error),
    });
    throw error;
  }
}

/**
 * Sends the queued rows `emailLogIds` (just committed by a transition or a renewals run), one after another through one
 * driver. Returns how many were sent. Never throws.
 */
export async function sendQueuedEmails(
  emailLogIds: readonly string[],
): Promise<number> {
  let sent = 0;
  if (emailLogIds.length === 0) return sent;
  try {
    const rows = await db
      .select()
      .from(emailLog)
      .where(
        and(
          inArray(emailLog.id, [...emailLogIds]),
          eq(emailLog.status, "queued"),
        ),
      )
      .orderBy(asc(emailLog.createdAt));
    const driver = emailDriver();
    for (const row of rows) if (await sendRow(row, driver)) sent += 1;
  } catch (error) {
    logEvent("error", "email.outbox_failed", { error: errorName(error) });
  }
  return sent;
}

/**
 * Sends the queued rows untouched for 2 min (never tried, or claimed by a sender that died) and retries the failed ones
 * with attempts left, oldest first, at most `limit`; a cron passes `stopAt` (epoch ms), after which no row starts.
 * Returns how many were sent. Never throws.
 */
export async function retryEmailOutbox(opts: {
  limit: number;
  stopAt?: number;
}): Promise<number> {
  let sent = 0;
  try {
    const rows = await db
      .select()
      .from(emailLog)
      .where(or(and(eq(emailLog.status, "queued"), leaseOver), retryable))
      .orderBy(asc(emailLog.createdAt))
      .limit(opts.limit);
    const driver = emailDriver();
    for (const row of rows) {
      if (opts.stopAt !== undefined && Date.now() >= opts.stopAt) break;
      if (await sendRow(row, driver)) sent += 1;
    }
  } catch (error) {
    logEvent("error", "email.outbox_failed", { error: errorName(error) });
  }
  return sent;
}

type Outcome =
  | { ok: true; provider: EmailProvider; providerMessageId: string | null }
  /** `final`: retrying can't help, so the row takes its last attempt. `skipped`: never sent, on purpose. */
  | { ok: false; error: string; final: boolean; skipped?: true };

/** An email that must not go out: failed with `reason`, never retried (owner answers Q-286, Q-289). */
const skip = (reason: string): Outcome => ({
  ok: false,
  error: reason,
  final: true,
  skipped: true,
});

/** Claims, sends and records one row. True when it was sent. */
async function sendRow(row: EmailLog, driver: EmailDriver): Promise<boolean> {
  try {
    const claimed = await claim(row);
    if (!claimed) return false;
    const outcome = await deliver(claimed, driver);
    // Only this claim's sender records it: a sender that took the row after the lease ran out has its own claim.
    await db
      .update(emailLog)
      .set(
        outcome.ok
          ? {
              status: "sent",
              sentAt: new Date(),
              provider: outcome.provider,
              providerMessageId: outcome.providerMessageId,
              error: null,
            }
          : {
              status: "failed",
              error: outcome.error,
              attempts: outcome.final ? MAX_EMAIL_ATTEMPTS : undefined,
            },
      )
      .where(
        and(eq(emailLog.id, row.id), eq(emailLog.attempts, claimed.attempts)),
      );
    if (!outcome.ok) {
      const { id: emailLogId, template } = row;
      if (outcome.skipped) {
        logSkipped({
          emailLogId,
          template,
          recipientHash: row.recipientHash,
          reason: outcome.error,
        });
      } else {
        logEvent("warn", "email.send_failed", {
          emailLogId,
          template,
          error: outcome.error,
        });
      }
    }
    return outcome.ok;
  } catch (error) {
    logEvent("error", "email.send_failed", {
      emailLogId: row.id,
      template: row.template,
      error: errorName(error),
    });
    return false;
  }
}

/**
 * Takes one attempt on `row` for the lease: only if no other sender has since (its attempts unchanged) and it is due:
 * queued and never tried, queued with its last claim's lease over, or failed with attempts left. The claimed row is
 * queued with a fresh updated_at, so nobody else takes it while it is being sent. Null when another sender has it.
 */
async function claim(row: EmailLog): Promise<EmailLog | null> {
  const [claimed] = await db
    .update(emailLog)
    .set({
      attempts: sql`${emailLog.attempts} + 1`,
      status: "queued",
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(emailLog.id, row.id),
        eq(emailLog.attempts, row.attempts),
        or(
          and(
            eq(emailLog.status, "queued"),
            or(eq(emailLog.attempts, 0), leaseOver),
          ),
          retryable,
        ),
      ),
    )
    .returning();
  return claimed ?? null;
}

/**
 * The row's message, built from its entity now, sent through `driver`; failures come back as codes. Whether it may go
 * out is settled before it is rendered.
 */
async function deliver(row: EmailLog, driver: EmailDriver): Promise<Outcome> {
  let message: Message | typeof OBSOLETE | null;
  let parts: { html: string; text: string };
  try {
    message = await compose(row);
    if (!message) return { ok: false, error: "entity_missing", final: true };
    if (message === OBSOLETE) return skip(OBSOLETE);
    if (recipientHash(message.to) !== row.recipientHash) {
      return { ok: false, error: "recipient_mismatch", final: true };
    }
    const refused = driver.refuses?.(message.to);
    if (refused) return skip(refused);
    parts = await renderEmail(message.element);
  } catch (error) {
    const code =
      error instanceof TokenCipherError
        ? "token_unreadable"
        : `compose:${errorName(error)}`;
    return { ok: false, error: code, final: false };
  }
  try {
    const sent = await driver.send(
      {
        template: message.template,
        from: env.EMAIL_FROM,
        to: message.to,
        subject: row.subject,
        ...parts,
      },
      { idempotencyKey: row.idempotencyKey },
    );
    return {
      ok: true,
      provider: driver.provider,
      providerMessageId: sent.providerMessageId,
    };
  } catch (error) {
    return {
      ok: false,
      error: sendErrorCode(error),
      final: error instanceof EmailSendError && error.final,
    };
  }
}

type Message = { template: EmailTemplateId; to: string; element: ReactElement };

/**
 * The recipient and message of an outbox row, by template; null when its entity is gone, OBSOLETE when a request email
 * no longer applies (owner answer Q-289).
 */
async function compose(
  row: EmailLog,
): Promise<Message | typeof OBSOLETE | null> {
  const { template } = row;
  switch (template) {
    case "request-new":
    case "request-received":
    case "request-declined": {
      const email = await composeRequestEmail(db, template, row.entityId);
      return email === OBSOLETE ? email : email && { template, ...email };
    }
    case "license-approved": {
      const email = await composeLicenseApprovedEmail(db, row.entityId);
      return email && { template, ...email };
    }
    case "renewal-locked": {
      const email = await composeRenewalLockedEmail(db, row.entityId);
      return email && { template, ...email };
    }
    case "renewal-reminder": {
      const email = await composeRenewalReminderEmail(db, row.entityId);
      return email && { template, ...email };
    }
    case "renewal-payment-failed": {
      const email = await composeRenewalPaymentFailedEmail(db, row.entityId);
      return email && { template, ...email };
    }
    case "renewal-succeeded": {
      const email = await composeRenewalSucceededEmail(db, row.entityId);
      return email && { template, ...email };
    }
    case "auto-renew-changed": {
      const email = await composeAutoRenewChangedEmail(
        db,
        row.entityId,
        row.idempotencyKey,
      );
      return email && { template, ...email };
    }
    case "renewal-reservation-started":
    case "renewal-reservation-reminder": {
      const email = await composeReservationEmail(db, template, row.entityId);
      return email && { template, ...email };
    }
    case "renewal-price-proposed":
    case "renewal-price-decreased":
    case "renewal-price-response": {
      const email = await composeRenewalPriceEmail(db, template, row.entityId);
      return email && { template, ...email };
    }
    default:
      throw new Error(`No outbox template ${template}`);
  }
}
