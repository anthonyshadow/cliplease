import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { expect } from "vitest";
import { db } from "../../src/db/client";
import { emailLog, licenseRequest, renewalPlan } from "../../src/db/schema";
import type {
  License,
  LicenseRequest,
  NewCreatorProfile,
  RenewalPlan,
} from "../../src/db/schema/types";
import { renewalChargeSlot } from "../../src/lib/renewals/schedule";
import { DAY_MS, HOUR_MS, MINUTE_MS } from "../../src/lib/time";
import { toBuyerActor } from "../../src/server/auth/actor";
import { openDueRenewals } from "../../src/server/renewals/lock";
import { approvingCreatorWithVideo } from "./approval-fixtures";
import {
  insertRenewalChain,
  insertRenewalConsent,
  planRow,
  saveFakeCard,
} from "./factories";
import { emailKeysStartingWith } from "./request-outcomes";

// A renewal chain whose charge is due (P22e, P25c): its first term, plan, saved card, consent and open auto_renewal row,
// for the renewal charge suites on the scripted fake and on the Stripe driver.

type TermKey = "d30" | "y1";
export const TERM_MS: Record<TermKey, number> = {
  y1: 365 * DAY_MS,
  d30: 30 * DAY_MS,
};

export type Due = {
  request: LicenseRequest;
  license: License;
  plan: RenewalPlan;
  /** The open auto_renewal row, as P22d's lock wrote it. */
  row: LicenseRequest;
};

/** The saved-card columns a plan stores (stripe-account.ts's FIXTURE_CARD on the Stripe driver). */
type PlanCard = Pick<
  RenewalPlan,
  | "stripeCustomerId"
  | "stripePaymentMethodId"
  | "cardBrand"
  | "cardLast4"
  | "cardExpMonth"
  | "cardExpYear"
>;

/**
 * A chain whose current term ends `endsIn` from now (3 h: the charge is due and the cutoff 2.5 h away), with
 * auto-renewal on, a saved card (`card`, the fake's by default) and its consent; its open auto_renewal row from
 * P22d's real lock (a real buyer key, the locked price); and, unless `reminder` is false, a sent d7 reminder 8 days
 * before the charge slot so the notice guard passes (07 D135). `creator` overrides the creator's profile.
 */
export async function dueChain(
  o: {
    endsIn?: number;
    termKey?: TermKey;
    reminder?: boolean;
    creator?: Partial<NewCreatorProfile>;
    card?: PlanCard;
  } = {},
): Promise<Due> {
  const termKey = o.termKey ?? "y1";
  const endsAt = new Date(Date.now() + (o.endsIn ?? 3 * HOUR_MS));
  const startsAt = new Date(endsAt.getTime() - TERM_MS[termKey]);
  const { live } = await approvingCreatorWithVideo(o.creator);
  const c = await insertRenewalChain(
    live,
    { termKey, startsAt, endsAt },
    { autoRenew: true },
  );
  const card = o.card;
  await Promise.all([
    card
      ? db.update(renewalPlan).set(card).where(eq(renewalPlan.id, c.plan.id))
      : saveFakeCard(c),
    insertRenewalConsent({
      renewalPlanId: c.plan.id,
      licenseRequestId: c.request.id,
    }),
  ]);
  await openDueRenewals({ limit: 1, planId: c.plan.id });
  const slot = renewalChargeSlot(endsAt);
  const [row, plan] = await Promise.all([
    renewalRowOf(c.license.id),
    planRow(c.plan.id),
    (o.reminder ?? true) &&
      sentReminder(c.license.id, new Date(slot.getTime() - 8 * DAY_MS)),
  ]);
  return { ...c, plan, row };
}

/** Sets a renewal row's columns directly (a state a test starts from). */
export const setRow = (
  id: string,
  patch: Partial<typeof licenseRequest.$inferInsert>,
) => db.update(licenseRequest).set(patch).where(eq(licenseRequest.id, id));

/**
 * The row's next off-session attempt is due now (the hour a retry waits has passed). A minute back, since the due batch
 * compares it with the database's `now()`, whose clock can trail this host's by a few milliseconds.
 */
export const dueNow = (id: string) =>
  setRow(id, { renewalNextAttemptAt: new Date(Date.now() - MINUTE_MS) });

/** The chain's buyer: its email as a signed-in buyer. */
export const buyerOf = (d: Due) =>
  toBuyerActor({ id: `user-${d.request.id}`, email: d.request.buyerEmail });

/** The keys of the row's Pay now emails (`renewal-payment-failed/<id>/<attempt>`). */
export const payNowEmailKeys = (id: string) =>
  emailKeysStartingWith(`renewal-payment-failed/${id}/`);

/** Term `licenseId`'s one renewal row. */
export async function renewalRowOf(licenseId: string): Promise<LicenseRequest> {
  const rows = await db
    .select()
    .from(licenseRequest)
    .where(eq(licenseRequest.renewsLicenseId, licenseId));
  expect(rows).toHaveLength(1);
  const [row] = rows;
  if (!row) throw new Error("no renewal row");
  return row;
}

/** A sent renewal-reminder for term `licenseId` at `sentAt` (what the notice guard reads). */
export async function sentReminder(
  licenseId: string,
  sentAt: Date,
): Promise<void> {
  await db.insert(emailLog).values({
    template: "renewal-reminder",
    recipientHash: randomBytes(32).toString("hex"),
    subject: "Renewal reminder",
    entityType: "license",
    entityId: licenseId,
    idempotencyKey: `renewal-reminder/${licenseId}/test-${randomUUID()}`,
    provider: "console",
    status: "sent",
    sentAt,
    createdAt: sentAt,
  });
}
