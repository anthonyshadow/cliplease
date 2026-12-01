import "server-only";
import { eq } from "drizzle-orm";
import { createElement, type ReactElement } from "react";
import type { db } from "@/db/client";
import { licenseRequest } from "@/db/schema";
import { RenewalLocked } from "@/emails/renewal-locked";
import { RenewalReminder } from "@/emails/renewal-reminder";
import { loadRenewalFacts } from "../renewals/facts";

// The renewal emails P22d sends (07 D123): composed by the outbox when they are sent, from the chain as it is then. A
// notice whose term is no longer current composes nothing (the sender records it as entity_missing).

/** renewal-locked: its entity is the renewal row; the facts are those of the term it renews. */
export async function composeRenewalLockedEmail(
  executor: typeof db,
  renewalRequestId: string,
): Promise<{ to: string; element: ReactElement } | null> {
  const [row] = await executor
    .select({ renewsLicenseId: licenseRequest.renewsLicenseId })
    .from(licenseRequest)
    .where(eq(licenseRequest.id, renewalRequestId));
  if (!row?.renewsLicenseId) return null;
  const facts = await loadRenewalFacts(executor, row.renewsLicenseId);
  return (
    facts && {
      to: facts.recipientEmail,
      element: createElement(RenewalLocked, { data: facts.data }),
    }
  );
}

/** renewal-reminder: its entity is the term; the mode is the chain's at send time. */
export async function composeRenewalReminderEmail(
  executor: typeof db,
  licenseId: string,
): Promise<{ to: string; element: ReactElement } | null> {
  const facts = await loadRenewalFacts(executor, licenseId);
  return (
    facts && {
      to: facts.recipientEmail,
      element: createElement(RenewalReminder, {
        data: facts.data,
        mode: facts.mode,
      }),
    }
  );
}
