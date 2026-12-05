import "server-only";
import { normalizeEmail } from "@/lib/validation/email";

// Resend's test sender (07 D88, D102; research §7): mail from `@resend.dev` reaches only the Resend account's owner, so
// until a domain is verified only ownerEmail() (the first ADMIN_EMAILS address) gets mail. A verified domain in
// EMAIL_FROM lifts the rule with no code change. The Resend driver applies it (`refuses`); the console driver sends
// anywhere.

/** email_log.error, and the skip's reason, for an address the test sender can't reach (owner answer Q-286). */
export const RECIPIENT_NOT_ALLOWED = "recipient_not_allowed";

/** The address of EMAIL_FROM ("Name <a@b>" or a bare address), lowercased. */
function senderAddress(from: string): string {
  const named = /<([^<>]+)>\s*$/.exec(from);
  return normalizeEmail(named?.[1] ?? from);
}

/** Pure. Whether `to` may get mail sent from `from`: anyone from a verified domain, only `owner` from `@resend.dev`. */
export function isRecipientAllowed(
  to: string,
  from: string,
  owner: string | null,
): boolean {
  if (!senderAddress(from).endsWith("@resend.dev")) return true;
  return owner !== null && normalizeEmail(to) === normalizeEmail(owner);
}
