import "server-only";
import { retryEmailOutbox, sendQueuedEmails } from "../email/send";
import { errorName, logEvent } from "../log";
import { attemptDueRenewalCharges, failOverdueRenewals } from "./charge";
import { openDueRenewals } from "./lock";
import { sendRenewalNotices } from "./notices";
import { closeEndedTerms } from "./reservation";
import { newRenewalRunContext } from "./run-context";

// The renewals engine's runs (02 §8.7; 07 D124). The daily cron runs every step in 02 §8.7's order; a page of a chain's
// license runs that chain's steps after its response. Each step is a fenced write or a keyed outbox insert, so a second
// run changes nothing. The steps so far: openDueRenewals → sendRenewalNotices → attemptDueRenewalCharges (the cron only:
// a lazy run never charges) → failOverdueRenewals → closeEndedTerms. P22f puts expireRenewalPriceProposals first; P22g
// adds expireRenewalReservations and detachEndedPaymentMethods after closeEndedTerms.

/** The cron's JSON: each step's total (07 D124: each prompt adds the keys of the steps it builds). */
export type RenewalCronResult = {
  renewalsOpened: number;
  noticesQueued: number;
  /** Renewals paid off-session, and the attempts that failed or now need the buyer (P22e). */
  charged: number;
  chargeFailures: number;
  /** Rows unpaid at their deadline (T18). */
  renewalsFailed: number;
  plansEnded: number;
  emailsSent: number;
};

/** A step's batch. */
const LIMIT = 100;
/** The charge step's batch: each row is up to three payments calls (07 D124). */
const CHARGE_LIMIT = 25;
/** No step starts once this much of the route's 60 s is spent: the rest is for the step running and the answer. */
const CRON_BUDGET_MS = 45_000;

/**
 * Runs `step` while it fills its batch and the budget lasts (expire-requests' rule: a batch that fell short, through a
 * failure or because nothing more was due, isn't run again in this run). Returns its total.
 */
async function repeat(
  stopAt: number,
  step: (limit: number) => Promise<number>,
  limit = LIMIT,
): Promise<number> {
  let total = 0;
  for (;;) {
    const done = await step(limit);
    total += done;
    if (done < limit || Date.now() >= stopAt) return total;
  }
}

/**
 * The daily renewals run (`GET /api/cron/renewals`): the steps in order, then the outbox's retries and the emails the
 * steps queued (sent before the answer, so the JSON counts them).
 */
export async function runRenewalCron(): Promise<RenewalCronResult> {
  const stopAt = Date.now() + CRON_BUDGET_MS;
  const ctx = newRenewalRunContext();
  const renewalsOpened = await repeat(stopAt, (limit) =>
    openDueRenewals({ limit, stopAt }, ctx),
  );
  // It reads its candidates page by page itself: most terms in its window owe nothing today.
  const noticesQueued = await sendRenewalNotices({ limit: LIMIT, stopAt }, ctx);
  let charged = 0;
  let chargeFailures = 0;
  // A row a guard skipped is still due, so it counts nothing: a batch with one falls short and isn't repeated.
  await repeat(
    stopAt,
    async (limit) => {
      const run = await attemptDueRenewalCharges({ limit, stopAt }, ctx);
      charged += run.charged;
      chargeFailures += run.chargeFailures;
      return run.charged + run.chargeFailures;
    },
    CHARGE_LIMIT,
  );
  const renewalsFailed = await repeat(stopAt, (limit) =>
    failOverdueRenewals({ limit, stopAt }, ctx),
  );
  const plansEnded = await repeat(
    stopAt,
    async (limit) => (await closeEndedTerms({ limit, stopAt })).plansEnded,
  );
  // The outbox's retries before this run's own emails, so one that fails now isn't tried again in this run (as the
  // expire-requests cron: a failed email waits for the next run).
  const retried = await retryEmailOutbox({ limit: 50, stopAt });
  const sent = await sendQueuedEmails(ctx.emailIds);
  return {
    renewalsOpened,
    noticesQueued,
    charged,
    chargeFailures,
    renewalsFailed,
    plansEnded,
    emailsSent: sent + retried,
  };
}

/**
 * Plan `planId`'s steps, for a page of its license (07 D124): the lock, its reminders, its deadline (T18) and its ending,
 * then the emails they queued. Never a charge. Never throws: a failure is logged with the plan id only.
 */
export async function runRenewalStepsForPlan(planId: string): Promise<void> {
  try {
    const ctx = newRenewalRunContext();
    await openDueRenewals({ limit: 1, planId }, ctx);
    await sendRenewalNotices({ limit: 10, planId }, ctx);
    await failOverdueRenewals({ limit: 1, planId }, ctx);
    await closeEndedTerms({ limit: 1, planId });
    await sendQueuedEmails(ctx.emailIds);
  } catch (error) {
    logEvent("error", "renewals.plan_run_failed", {
      planId,
      error: errorName(error),
    });
  }
}
