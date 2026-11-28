// The renewal dev clock's logic (02 §8.7 "Dev clock"; 07 D124, D134; 01 §7's Run C notes): moves a license's term so it
// ends a given time from now, and everything that hangs off its chain by the same offset, in one transaction with the
// rows locked. Development and test only. It imports only src/db/** and src/lib/** (nothing server-only), and the
// database client by type only: the CLI (scripts/dev-shift-license.ts) imports it after its APP_ENV check.
import { and, eq, inArray, or, sql } from "drizzle-orm";
import type { db as appDb } from "../../src/db/client";
import {
  emailLog,
  license,
  licenseRequest,
  renewalPlan,
  renewalPriceProposal,
  renewalReservation,
} from "../../src/db/schema";
import { OPEN_PROPOSAL_STATUSES } from "../../src/lib/renewals/price";
import { renewalChargeSlot } from "../../src/lib/renewals/schedule";
import { DAY_MS, HOUR_MS } from "../../src/lib/time";
import { devOnlyRefusal } from "./dev-only";

/** The shift's form: whole days or hours, possibly negative ("44d", "3h", "-1d"). */
const ENDS_IN = /^-?\d+[dh]$/;

/** "44d" → 44 days in ms, "3h" → 3 hours (Run C's charge step, 07 D134), "-1d" → a day ago; anything else null. */
export function parseEndsIn(s: string): number | null {
  if (!ENDS_IN.test(s)) return null;
  const n = Number.parseInt(s.slice(0, -1), 10);
  return n * (s.endsWith("d") ? DAY_MS : HOUR_MS);
}

/** Why it must not run with `appEnv`, or null (07 D51, D124). Checked before anything touches the database. */
export const shiftRefusal = (appEnv: string | undefined) =>
  devOnlyRefusal(appEnv, "07 D124");

export type ShiftResult = {
  licenseId: string;
  shiftedMs: number;
  licenses: number;
  renewalRows: number;
  proposals: number;
  reservations: number;
  emails: number;
};

type Db = Pick<typeof appDb, "transaction">;

/** `col` moved by `ms` milliseconds, in SQL. */
const plus = (col: Parameters<typeof sql>[1], ms: number) =>
  sql`${col} + ${`${ms} milliseconds`}::interval`;

const moved = (d: Date, ms: number) => new Date(d.getTime() + ms);

/**
 * Moves license `licenseId` so it ends `endsInMs` from now (02 §8.7; 07 D124), with every term of its chain by the
 * same delta, so terms stay contiguous (I39) whichever term is named, and the snapshot's startsAt/endsAt with the
 * columns (the owner's Q-217). Then, by the same delta: the open renewal rows of those terms (an auto row's
 * renewal_due_at = renewalChargeSlot(its term's new end), and its renewal_next_attempt_at too while no attempt was made,
 * 07 D134; expires_at, checkout_expires_at and checkout_hold_until), the plan's open proposals, the active reservation
 * that follows a moved term, and the renewal notices (`renewal-*`, `auto-renew-changed`) sent about any of them. Never
 * renewal_consent, checkout rows, money movements or another chain. Refuses outside development and test, an unknown
 * id and a perpetual license (all before any write).
 */
export async function shiftLicense(
  db: Db,
  i: { licenseId: string; endsInMs: number; appEnv: string | undefined },
): Promise<ShiftResult> {
  const refusal = shiftRefusal(i.appEnv);
  if (refusal) throw new Error(refusal);
  return db.transaction(async (tx) => {
    const [target] = await tx
      .select({
        endsAt: license.endsAt,
        renewalPlanId: license.renewalPlanId,
      })
      .from(license)
      .where(eq(license.id, i.licenseId))
      .for("update");
    if (!target) throw new Error(`no license ${i.licenseId}`);
    if (target.endsAt === null) {
      throw new Error("a perpetual license has no end to move");
    }
    const delta = Date.now() + i.endsInMs - target.endsAt.getTime();
    const { renewalPlanId: planId } = target;
    if (planId) {
      await tx
        .select({ id: renewalPlan.id })
        .from(renewalPlan)
        .where(eq(renewalPlan.id, planId))
        .for("update");
    }
    const terms = await tx
      .select({
        id: license.id,
        startsAt: license.startsAt,
        endsAt: license.endsAt,
      })
      .from(license)
      .where(
        planId
          ? eq(license.renewalPlanId, planId)
          : eq(license.id, i.licenseId),
      )
      .for("update");
    const newEnds = new Map<string, Date>();
    for (const t of terms) {
      const startsAt = moved(t.startsAt, delta);
      const endsAt = t.endsAt && moved(t.endsAt, delta);
      if (endsAt) newEnds.set(t.id, endsAt);
      await tx
        .update(license)
        .set({
          startsAt,
          endsAt,
          // The ISO form the snapshot's schema reads (a `Z`), never Postgres's `+00:00`.
          snapshot: sql`jsonb_set(jsonb_set(${license.snapshot}, '{startsAt}', to_jsonb(${startsAt.toISOString()}::text)), '{endsAt}', ${
            endsAt
              ? sql`to_jsonb(${endsAt.toISOString()}::text)`
              : sql`'null'::jsonb`
          })`,
        })
        .where(eq(license.id, t.id));
    }
    const termIds = terms.map((t) => t.id);
    const rows = await tx
      .select({
        id: licenseRequest.id,
        origin: licenseRequest.origin,
        renewsLicenseId: licenseRequest.renewsLicenseId,
        stripeAttempt: licenseRequest.stripeAttempt,
      })
      .from(licenseRequest)
      .where(
        and(
          eq(licenseRequest.status, "renewal_pending"),
          inArray(licenseRequest.renewsLicenseId, termIds),
        ),
      )
      .for("update");
    for (const r of rows) {
      const termEnds = r.renewsLicenseId
        ? newEnds.get(r.renewsLicenseId)
        : undefined;
      const slot =
        r.origin === "auto_renewal" && termEnds
          ? renewalChargeSlot(termEnds)
          : null;
      await tx
        .update(licenseRequest)
        .set({
          expiresAt: plus(licenseRequest.expiresAt, delta),
          checkoutExpiresAt: plus(licenseRequest.checkoutExpiresAt, delta),
          checkoutHoldUntil: plus(licenseRequest.checkoutHoldUntil, delta),
          renewalDueAt: slot ?? plus(licenseRequest.renewalDueAt, delta),
          renewalNextAttemptAt:
            slot && r.stripeAttempt === 0
              ? slot
              : plus(licenseRequest.renewalNextAttemptAt, delta),
        })
        .where(eq(licenseRequest.id, r.id));
    }
    const proposals = planId
      ? await tx
          .update(renewalPriceProposal)
          .set({
            proposedAt: plus(renewalPriceProposal.proposedAt, delta),
            windowStartsAt: plus(renewalPriceProposal.windowStartsAt, delta),
            respondBy: plus(renewalPriceProposal.respondBy, delta),
          })
          .where(
            and(
              eq(renewalPriceProposal.renewalPlanId, planId),
              inArray(renewalPriceProposal.status, [...OPEN_PROPOSAL_STATUSES]),
            ),
          )
          .returning({ id: renewalPriceProposal.id })
      : [];
    const reservations = await tx
      .update(renewalReservation)
      .set({
        startsAt: plus(renewalReservation.startsAt, delta),
        endsAt: plus(renewalReservation.endsAt, delta),
      })
      .where(
        and(
          eq(renewalReservation.status, "active"),
          inArray(renewalReservation.endedLicenseId, termIds),
        ),
      )
      .returning({ id: renewalReservation.id });
    const entities = [
      ...termIds,
      ...rows.map((r) => r.id),
      ...(planId ? [planId] : []),
      ...proposals.map((p) => p.id),
      ...reservations.map((r) => r.id),
    ];
    const emails = await tx
      .update(emailLog)
      .set({
        createdAt: plus(emailLog.createdAt, delta),
        sentAt: plus(emailLog.sentAt, delta),
      })
      .where(
        and(
          inArray(emailLog.entityId, entities),
          or(
            eq(emailLog.template, "auto-renew-changed"),
            sql`${emailLog.template} like 'renewal-%'`,
          ),
        ),
      )
      .returning({ id: emailLog.id });
    return {
      licenseId: i.licenseId,
      shiftedMs: delta,
      licenses: terms.length,
      renewalRows: rows.length,
      proposals: proposals.length,
      reservations: reservations.length,
      emails: emails.length,
    };
  });
}
