import "server-only";
import { and, eq, sql } from "drizzle-orm";
import { db } from "../db/client";
import { auditEvent } from "../db/schema";
import type { AuditActorType } from "../lib/domain/values";
import { SCOPED_NAME } from "../lib/log-line";
import { redact } from "../lib/redact";
import type { Actor } from "./auth/actor";

// The audit writer (02 §5, 07 D47). Relative imports: scripts/seed.ts loads it under tsx.

/** db, or a transaction: anything that can insert. */
export type AuditExecutor = Pick<typeof db, "insert">;

/**
 * Actor → audit_event.actor_type (07 D47): system/webhook → stripe, system/cron → cron, every other system source →
 * system with the source in data.source; a signed-in buyer is a buyer.
 */
export function auditActorType(actor: Actor): {
  actorType: AuditActorType;
  actorUserId: string | null;
  source?: string;
} {
  switch (actor.kind) {
    case "creator":
    case "admin":
      return { actorType: actor.kind, actorUserId: actor.userId };
    case "buyer":
      return { actorType: "buyer", actorUserId: null };
    case "buyer_user":
      return { actorType: "buyer", actorUserId: actor.userId };
    case "system":
      if (actor.source === "webhook")
        return { actorType: "stripe", actorUserId: null };
      if (actor.source === "cron")
        return { actorType: "cron", actorUserId: null };
      return { actorType: "system", actorUserId: null, source: actor.source };
  }
}

/** One audit entry: what happened to which entity, with optional data (redacted on the way in). */
export type AuditEntry = {
  action: string;
  entityType: string;
  entityId: string;
  data?: Record<string, unknown>;
};

/** The audit_event row for `entry`, after the scope.action check and the redaction. */
function auditRow(actor: Actor, entry: AuditEntry) {
  if (!SCOPED_NAME.test(entry.action)) {
    throw new Error(
      `audit action "${entry.action}" must look like scope.action`,
    );
  }
  const { actorType, actorUserId, source } = auditActorType(actor);
  // Audit rows keep `code` (license codes, provider error codes); every other log rule applies.
  const data = redact(
    { ...entry.data, ...(source ? { source } : {}) },
    { keepKeys: ["code"] },
  );
  return {
    actorType,
    actorUserId,
    action: entry.action,
    entityType: entry.entityType,
    entityId: entry.entityId,
    data: data as Record<string, unknown>,
  };
}

/**
 * Inserts one audit_event. `action` must look like scope.action (checked before the insert). `data` is redacted, so
 * tokens, secrets and emails never reach it.
 */
export async function writeAudit(
  exec: AuditExecutor,
  actor: Actor,
  entry: AuditEntry,
): Promise<void> {
  await exec.insert(auditEvent).values(auditRow(actor, entry));
}

/** writeAudit for many entries by one actor, in one INSERT (none for an empty list); every action is checked first. */
export async function writeAudits(
  exec: AuditExecutor,
  actor: Actor,
  entries: readonly AuditEntry[],
): Promise<void> {
  const rows = entries.map((entry) => auditRow(actor, entry));
  if (rows.length === 0) return;
  await exec.insert(auditEvent).values(rows);
}

/** The payment a money flag names: the PaymentIntent, its amount and currency (02's Authorization fits). */
type FlaggedPayment = {
  paymentIntentId: string;
  amountCents: number;
  currency: string;
};

/**
 * writeAudit for a money flag on Events (07 D25; owner answers Q-232, Q-266), once per PaymentIntent: when entity
 * `entry.entityId` already has `entry.action` for that PaymentIntent, a redelivery or a reconcile that finds the same
 * payment again writes nothing. The payment's id, amount and currency join `data`. Its own transaction, under a
 * transaction-scoped advisory lock on the flag and the payment: two paths at once write one row (a partial unique index
 * on `data->>'paymentIntentId'` would do it without the lock, but that is a migration).
 */
export async function writeAuditOncePerPayment(
  actor: Actor,
  entry: AuditEntry,
  { paymentIntentId, amountCents, currency }: FlaggedPayment,
): Promise<void> {
  await db.transaction(async (tx) => {
    const flag = `${entry.entityType}:${entry.entityId}:${entry.action}:${paymentIntentId}`;
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${flag}, 0))`,
    );
    const [seen] = await tx
      .select({ id: auditEvent.id })
      .from(auditEvent)
      .where(
        and(
          // audit_event_entity_idx's leading columns.
          eq(auditEvent.entityType, entry.entityType),
          eq(auditEvent.entityId, entry.entityId),
          eq(auditEvent.action, entry.action),
          sql`${auditEvent.data}->>'paymentIntentId' = ${paymentIntentId}`,
        ),
      )
      .limit(1);
    if (seen) return;
    await writeAudit(tx, actor, {
      ...entry,
      data: { ...entry.data, amountCents, currency, paymentIntentId },
    });
  });
}
