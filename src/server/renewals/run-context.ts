import "server-only";

// What one renewals run collects across its steps (P22d): the email_log rows its steps queued, so the cron and the lazy
// per-plan run send them before they return (the cron's JSON and the e2e read them as sent), not after the response.

export type RenewalRunContext = { emailIds: string[] };

export const newRenewalRunContext = (): RenewalRunContext => ({
  emailIds: [],
});

/** Records a queued email_log id (null: the key was already queued, so nothing new to send). */
export function collectEmail(
  ctx: RenewalRunContext | undefined,
  emailLogId: string | null,
): void {
  if (ctx && emailLogId) ctx.emailIds.push(emailLogId);
}
