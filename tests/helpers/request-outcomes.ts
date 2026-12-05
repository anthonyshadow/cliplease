// What a waiting request's ending left, for [int] tests (P19; P19b, P19c and P19g reuse them): its licenses, the
// transitions that ended it, its outcome emails, its Stripe events and (P19b) its money movements. P19c adds its
// auto-approve fallbacks and every email it has (templates or keys, the authorization's two included). The renewal
// suites (P22e, P22f) read emails by key prefix and an entity's audit actions; the opt-in suites (P22c, P25c) a
// request's renewal consents and the plan it started. The outbox suites (P26) set when an email was last tried.
import { and, asc, eq, like, sql } from "drizzle-orm";
import { expect } from "vitest";
import { db } from "../../src/db/client";
import {
  auditEvent,
  emailLog,
  license,
  moneyMovement,
  renewalConsent,
  renewalPlan,
  stripeEvent,
} from "../../src/db/schema";
import type { License, MoneyMovement } from "../../src/db/schema/types";
import { auditsOf } from "./connect-flow";

/** The licenses issued for the request. */
export const licensesOf = (requestId: string): Promise<License[]> =>
  db.select().from(license).where(eq(license.licenseRequestId, requestId));

/** The request's one license: the test fails unless exactly one was issued. */
export async function onlyLicense(requestId: string): Promise<License> {
  const rows = await licensesOf(requestId);
  expect(rows).toHaveLength(1);
  const [row] = rows;
  if (!row) throw new Error("no license");
  return row;
}

/** The transitions that ended the waiting request: everything after its authorization. */
export async function endingsOf(requestId: string) {
  const transitions = await auditsOf(requestId, "license_request.transition");
  return transitions.filter(({ data }) => data.from === "awaiting_approval");
}

/** The request's auto-approve fallback audits (P19c; 07 D81). */
export const fallbacksOf = (requestId: string) =>
  auditsOf(requestId, "license_request.auto_approve_fallback");

/** The request's email_log rows, every template, by template. */
const emailRowsOf = (requestId: string) =>
  db
    .select({ template: emailLog.template, key: emailLog.idempotencyKey })
    .from(emailLog)
    .where(eq(emailLog.entityId, requestId))
    .orderBy(asc(emailLog.template));

/** The request's email templates, in order: request-new and request-received too, which outcomeEmails drops. */
export async function emailTemplatesOf(requestId: string): Promise<string[]> {
  return (await emailRowsOf(requestId)).map(({ template }) => template);
}

/** The request's email_log keys (`<template>/<id>`), sorted: request-new and request-received too (P19c). */
export async function emailKeysOf(requestId: string): Promise<string[]> {
  return (await emailRowsOf(requestId)).map(({ key }) => key).sort();
}

/**
 * email_log.updated_at for a row last tried `minutes` (and a second) ago: a failed row is due again `attempts` minutes
 * after its last try (owner answer Q-131), so its attempts in minutes makes it just due.
 */
export const triedMinutesAgo = (minutes: number) =>
  sql`now() - make_interval(secs => ${minutes * 60 + 1})`;

/** The request's email_log without the two its authorization queued (07 D34): each outcome email, as sent. */
export async function outcomeEmails(requestId: string) {
  const rows = await db
    .select({
      template: emailLog.template,
      status: emailLog.status,
      attempts: emailLog.attempts,
    })
    .from(emailLog)
    .where(
      and(
        eq(emailLog.entityType, "license_request"),
        eq(emailLog.entityId, requestId),
      ),
    )
    .orderBy(asc(emailLog.template));
  return rows.filter(
    ({ template }) =>
      template !== "request-new" && template !== "request-received",
  );
}

/** The request's Stripe events as stored, oldest first. */
export const stripeEventsOf = (requestId: string) =>
  db
    .select({
      type: stripeEvent.type,
      processedAt: stripeEvent.processedAt,
      lastError: stripeEvent.lastError,
    })
    .from(stripeEvent)
    .where(eq(stripeEvent.licenseRequestId, requestId))
    .orderBy(asc(stripeEvent.receivedAt));

/** The request's money_movement rows, every kind (P19b; 07 D75): T5 leaves its creator_transfer, sending it ends it. */
export const movementsOf = (requestId: string): Promise<MoneyMovement[]> =>
  db
    .select()
    .from(moneyMovement)
    .where(eq(moneyMovement.licenseRequestId, requestId))
    .orderBy(asc(moneyMovement.kind));

/** The email_log keys that start with `prefix` (a renewal notice's `<template>/<id>`), sorted. */
export async function emailKeysStartingWith(prefix: string): Promise<string[]> {
  const rows = await db
    .select({ key: emailLog.idempotencyKey })
    .from(emailLog)
    .where(like(emailLog.idempotencyKey, `${prefix}%`));
  return rows.map((r) => r.key).sort();
}

/** The audit actions on `entityId`, in order. */
export async function auditActionsOn(entityId: string): Promise<string[]> {
  const rows = await db
    .select({ action: auditEvent.action })
    .from(auditEvent)
    .where(eq(auditEvent.entityId, entityId))
    .orderBy(auditEvent.createdAt, auditEvent.id);
  return rows.map((r) => r.action);
}

/** The renewal consents recorded for request `requestId`. */
export const consentsOf = (requestId: string) =>
  db
    .select()
    .from(renewalConsent)
    .where(eq(renewalConsent.licenseRequestId, requestId));

/** The one renewal plan request `requestId` started (T5). */
export async function planStartedBy(requestId: string) {
  const plans = await db
    .select()
    .from(renewalPlan)
    .where(eq(renewalPlan.firstLicenseRequestId, requestId));
  expect(plans).toHaveLength(1);
  return plans[0] as (typeof plans)[number];
}
