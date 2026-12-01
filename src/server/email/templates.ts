import "server-only";
import type { EmailTemplateId } from "./types";

/**
 * The notification records kept with no automatic purge (07 D129; 02 §5.10): the eleven renewal templates and
 * license-approved. The price notices are the evidence of the 45 days' notice (owner answers Q-239, Q-240). P33a's [H4]
 * "> 1 year email_log" cleanup skips these templates.
 */
export const RENEWAL_RECORD_TEMPLATES = [
  "license-approved",
  "renewal-locked",
  "renewal-reminder",
  "renewal-price-proposed",
  "renewal-price-reminder",
  "renewal-price-decreased",
  "renewal-price-response",
  "auto-renew-changed",
  "renewal-succeeded",
  "renewal-payment-failed",
  "renewal-reservation-started",
  "renewal-reservation-reminder",
] as const satisfies readonly EmailTemplateId[];
