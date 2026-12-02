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

/** renewal-price-proposed: "New renewal price for “First snow” from 20 Nov 2027", or with auto-renewal off "… is now …". */
export const renewalPriceProposedSubject = (
  i:
    | { variant: "notice"; title: string; renewalDay: string }
    | { variant: "informational"; title: string; total: string },
): string =>
  i.variant === "notice"
    ? RENEWAL_EMAIL_COPY.priceProposed.subject.notice(i.title, i.renewalDay)
    : RENEWAL_EMAIL_COPY.priceProposed.subject.informational(i.title, i.total);

/** renewal-price-decreased: "Your renewal price went down to CA$4,400.00" (05 §8). */
export const renewalPriceDecreasedSubject =
  RENEWAL_EMAIL_COPY.priceDecreased.subject;

/** renewal-price-response: "You declined the new renewal price" (05 §8; 07 D137). */
export const renewalPriceResponseSubject = (): string =>
  RENEWAL_EMAIL_COPY.priceResponse.declinedSubject;

/** auto-renew-changed: "Auto-renewal is off" · "Auto-renewal is on" · "Auto-renewal was turned off" (05 §8). */
export const autoRenewChangedSubject = (
  variant: keyof typeof RENEWAL_EMAIL_COPY.autoRenewChanged.subject,
): string => RENEWAL_EMAIL_COPY.autoRenewChanged.subject[variant];

/** renewal-reservation-started: "We're holding “First snow” for you until 20 Dec 2027" (05 §8). */
export const reservationStartedSubject =
  RENEWAL_EMAIL_COPY.reservation.startedSubject;

/** renewal-reservation-reminder: "Your hold on “First snow” ends on 20 Dec 2027" (05 §8). */
export const reservationReminderSubject =
  RENEWAL_EMAIL_COPY.reservation.reminderSubject;
