import "server-only";
import { and, asc, eq, gt, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "@/db/client";
import {
  auditEvent,
  emailLog,
  license,
  licenseRequest,
  renewalPlan,
  renewalReservation,
  video,
} from "@/db/schema";
import { isOneOf, RENEWABLE_TERM_KEYS } from "@/lib/domain/values";
import { formatPostDate } from "@/lib/format";
import {
  RENEWAL_REMINDER_OFFSETS,
  RESERVATION_REMINDER_OFFSETS,
  type RenewalReminderSlot,
} from "@/lib/renewals/constants";
import {
  dueRenewalReminder,
  type RenewalReminderMode,
  renewalReminderMode,
} from "@/lib/renewals/reminders";
import { HOUR_MS } from "@/lib/time";
import { queueEmail } from "../email/send";
import {
  renewalReminderSubject,
  reservationReminderSubject,
} from "../email/subjects";
import { errorName, logEvent } from "../log";
import { collectEmail, type RenewalRunContext } from "./run-context";

// The renewal reminders (07 D123, D135; docs/08 §6): every chain's current term gets its slots (30 days → d7, h48; 6
// months and 1 year → d30, d7, h48), counted back from one anchor in every mode: the open row's renewal_due_at, else
// renewalChargeSlot(ends_at). Only the latest due slot is queued (owner answer Q-228). Keyed per license and slot, so a
// rerun or a race queues nothing twice; after a free extension (Q-240) the keys gain `/x<n>`, one set per renewal date.
// sendReservationReminders queues renewal-reservation-reminder (P22g); a new price has no reminder of its own (Q-239).

/** The d30 slot's offset and 3 days more: renewal_due_at is 3–27 h before ends_at (33 days in all). */
const NOTICE_WINDOW_HOURS = RENEWAL_REMINDER_OFFSETS.d30 + 3 * 24;

const openRow = alias(licenseRequest, "open_row");
const termRequest = alias(licenseRequest, "term_request");

/**
 * How many times the term was extended for free (owner answer Q-240): each extension moves the renewal date, so the
 * reminders go out again for the new one under keys of their own.
 */
export const TERM_EXTENSIONS = sql<number>`(select count(*)::int from ${auditEvent} e where e.entity_type = 'license' and e.entity_id = ${license.id}::text and e.action = 'license.extended')`;

/** No paid renewal of the term yet (a renewed term's notices are obsolete). */
const NOT_RENEWED = sql`not exists (select 1 from ${licenseRequest} a where a.renews_license_id = ${license.id} and a.status = 'approved')`;

/**
 * Terms that may owe a reminder: an active plan's current term, not revoked, not renewed, ending within NOTICE_WINDOW_HOURS, with the database's clock, after
 * `after` (a page's last term) in (ends_at, id) order.
 */
async function noticeCandidates(
  opts: { limit: number; planId?: string },
  after: { endsAt: Date; licenseId: string } | null,
) {
  return db
    .select({
      licenseId: license.id,
      startsAt: license.startsAt,
      endsAt: license.endsAt,
      termKey: termRequest.termKey,
      autoRenew: renewalPlan.autoRenew,
      cardReconfirmRequiredAt: renewalPlan.cardReconfirmRequiredAt,
      buyerEmail: renewalPlan.buyerEmail,
      renewalDueAt: openRow.renewalDueAt,
      extensions: TERM_EXTENSIONS,
      now: sql<Date>`now()`.mapWith(license.startsAt),
    })
    .from(renewalPlan)
    .innerJoin(license, eq(license.id, renewalPlan.currentLicenseId))
    .innerJoin(termRequest, eq(termRequest.id, license.licenseRequestId))
    .leftJoin(
      openRow,
      and(
        eq(openRow.renewsLicenseId, license.id),
        eq(openRow.status, "renewal_pending"),
      ),
    )
    .where(
      and(
        eq(renewalPlan.status, "active"),
        isNull(license.revokedAt),
        sql`${license.endsAt} > now()`,
        sql`${license.endsAt} <= now() + make_interval(hours => ${NOTICE_WINDOW_HOURS}::int)`,
        NOT_RENEWED,
        opts.planId ? eq(renewalPlan.id, opts.planId) : undefined,
        after
          ? or(
              gt(license.endsAt, after.endsAt),
              and(
                eq(license.endsAt, after.endsAt),
                gt(license.id, after.licenseId),
              ),
            )
          : undefined,
      ),
    )
    .orderBy(asc(license.endsAt), asc(license.id))
    .limit(opts.limit);
}

/**
 * Queues each due renewal-reminder (`renewal-reminder/<licenseId>/<slot>`, entity `license`, to the plan's buyer_email),
 * reading candidates `limit` at a time until none are left or `stopAt` (epoch ms) passes. One term's failure is logged
 * by its id and the rest go on. Returns how many it queued.
 */
export async function sendRenewalNotices(
  opts: { limit: number; planId?: string; stopAt?: number },
  ctx?: RenewalRunContext,
): Promise<number> {
  let queued = 0;
  let after: { endsAt: Date; licenseId: string } | null = null;
  for (;;) {
    const page = await noticeCandidates(opts, after);
    for (const term of page) {
      if (!term.endsAt || !isOneOf(RENEWABLE_TERM_KEYS, term.termKey)) {
        continue;
      }
      const due = dueRenewalReminder(
        {
          startsAt: term.startsAt,
          endsAt: term.endsAt,
          termKey: term.termKey,
          renewalDueAt: term.renewalDueAt,
        },
        term.now,
      );
      if (!due) continue;
      const mode = renewalReminderMode({
        autoRenew: term.autoRenew,
        cardReconfirmRequired: term.cardReconfirmRequiredAt !== null,
      });
      const endsAt = term.endsAt;
      try {
        const queuedNow = await queueRenewalReminder(
          {
            licenseId: term.licenseId,
            slot: due.slot,
            to: term.buyerEmail,
            mode,
            endsAt,
            extensions: term.extensions,
          },
          ctx,
        );
        if (queuedNow) queued += 1;
      } catch (error) {
        logEvent("error", "renewals.notice_failed", {
          licenseId: term.licenseId,
          error: errorName(error),
        });
      }
    }
    const last = page.at(-1);
    if (page.length < opts.limit || !last?.endsAt) return queued;
    if (opts.stopAt !== undefined && Date.now() >= opts.stopAt) return queued;
    after = { endsAt: last.endsAt, licenseId: last.licenseId };
  }
}

/**
 * Queues term `licenseId`'s renewal-reminder for `slot` (`renewal-reminder/<licenseId>/<slot>`: one per slot and term,
 * 07 D123; after `extensions` free extensions `…/<slot>/x<n>`, one per slot and renewal date, Q-240), in `mode`, its
 * subject naming the term's end; one statement, so its own transaction (a reminder changes nothing else). The charge's
 * notice guard queues its d7 here too (07 D135). Returns whether it was new.
 */
export async function queueRenewalReminder(
  i: {
    licenseId: string;
    slot: RenewalReminderSlot;
    to: string;
    mode: RenewalReminderMode;
    endsAt: Date;
    extensions: number;
  },
  ctx?: RenewalRunContext,
): Promise<boolean> {
  const id = await queueEmail(db, {
    template: "renewal-reminder",
    entityType: "license",
    entityId: i.licenseId,
    idempotencyKey: `renewal-reminder/${i.licenseId}/${i.slot}${i.extensions > 0 ? `/x${i.extensions}` : ""}`,
    to: i.to,
    subject: renewalReminderSubject(i.mode, formatPostDate(i.endsAt)),
  });
  collectEmail(ctx, id);
  return id !== null;
}

/**
 * The reservation reminders (05 §8; 07 D122): `renewal-reservation-reminder/<reservationId>/<d7|h48>` at the
 * reservation's end minus RESERVATION_REMINDER_OFFSETS, for active reservations only; the latest due slot only, as the
 * renewal reminders (owner answer Q-228), skipping a slot already queued. One plan with `planId`. Returns how many it
 * queued.
 */
export async function sendReservationReminders(
  opts: { limit: number; planId?: string },
  ctx?: RenewalRunContext,
): Promise<number> {
  const due = await db
    .select({
      id: renewalReservation.id,
      endsAt: renewalReservation.endsAt,
      to: renewalPlan.buyerEmail,
      title: video.title,
      now: sql<Date>`now()`.mapWith(renewalReservation.endsAt),
    })
    .from(renewalReservation)
    .innerJoin(
      renewalPlan,
      eq(renewalPlan.id, renewalReservation.renewalPlanId),
    )
    .innerJoin(video, eq(video.id, renewalReservation.videoId))
    .where(
      and(
        eq(renewalReservation.status, "active"),
        sql`${renewalReservation.endsAt} > now()`,
        sql`${renewalReservation.endsAt} - make_interval(hours => ${RESERVATION_REMINDER_OFFSETS.d7}::int) <= now()`,
        // The latest due slot not queued yet, so a batch reaches past the reservations already reminded.
        sql`not exists (select 1 from ${emailLog} e where e.idempotency_key = 'renewal-reservation-reminder/' || ${renewalReservation.id} || '/' || case when ${renewalReservation.endsAt} - make_interval(hours => ${RESERVATION_REMINDER_OFFSETS.h48}::int) <= now() then 'h48' else 'd7' end)`,
        opts.planId
          ? eq(renewalReservation.renewalPlanId, opts.planId)
          : undefined,
      ),
    )
    .orderBy(asc(renewalReservation.endsAt))
    .limit(opts.limit);
  let queued = 0;
  for (const r of due) {
    const slot =
      r.endsAt.getTime() - RESERVATION_REMINDER_OFFSETS.h48 * HOUR_MS <=
      r.now.getTime()
        ? "h48"
        : "d7";
    const id = await queueEmail(db, {
      template: "renewal-reservation-reminder",
      entityType: "renewal_reservation",
      entityId: r.id,
      idempotencyKey: `renewal-reservation-reminder/${r.id}/${slot}`,
      to: r.to,
      subject: reservationReminderSubject(r.title, formatPostDate(r.endsAt)),
    });
    collectEmail(ctx, id);
    if (id) queued += 1;
  }
  return queued;
}
