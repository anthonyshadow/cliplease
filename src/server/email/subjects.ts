import "server-only";
import { RENEWAL_EMAIL_COPY } from "@/emails/renewal-copy";
import { REQUEST_EMAIL_COPY } from "@/emails/request-copy";
import { APP_NAME } from "@/lib/app-name";
import type { RenewalReminderMode } from "@/lib/renewals/reminders";

// Email subjects (05 §8), built from APP_NAME. A subject never contains a sign-in code, token or link (07 D34).
export const signInCodeSubject = (): string => `Your ${APP_NAME} sign-in code`;

/** request-new: "New request: Daily Laughs Media LLC wants to license “First snow”" (curly quotes, 04 §11.1). */
export const requestNewSubject = REQUEST_EMAIL_COPY.newSubject;

/** request-received: "Request sent to @maya". */
export const requestReceivedSubject = REQUEST_EMAIL_COPY.receivedSubject;

/** license-approved: "Approved: your license CL-7K3M-9QXA is ready". */
export const licenseApprovedSubject = REQUEST_EMAIL_COPY.approvedSubject;

/** request-declined: "Not approved: you weren't charged", whatever the reason. */
export const requestDeclinedSubject = (): string =>
  REQUEST_EMAIL_COPY.declinedSubject;

/** renewal-locked: "Your renewal price is locked: CA$5,197.50 on 20 Nov 2027" (07 D123). */
export const renewalLockedSubject = RENEWAL_EMAIL_COPY.locked.subject;

/** renewal-reminder, by mode: "Your license renews on 20 Nov 2027" (05 §8, owner answer Q-226). */
export const renewalReminderSubject = (
  mode: RenewalReminderMode,
  date: string,
): string => RENEWAL_EMAIL_COPY.reminder.subject[mode](date);

/** renewal-succeeded: "Renewed: your license CL-… runs until 20 Nov 2028" (05 §8, owner answer Q-230). */
export const renewalSucceededSubject = RENEWAL_EMAIL_COPY.succeeded.subject;

/** renewal-payment-failed: "Your renewal payment didn't go through" (07 D136; 05 §8). */
export const renewalPaymentFailedSubject = (): string =>
  RENEWAL_EMAIL_COPY.paymentFailed.subject;
