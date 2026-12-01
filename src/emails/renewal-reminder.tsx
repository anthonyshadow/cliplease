import type { RenewalReminderMode } from "@/lib/renewals/reminders";
import { EmailLayout } from "./components/email-layout";
import { RenewalFacts } from "./components/renewal-facts";
import {
  RENEWAL_EMAIL_COPY as COPY,
  cardLabel,
  type RenewalEmailData,
  reminderButtonLabel,
} from "./renewal-copy";

/**
 * renewal-reminder (07 D123, D135; 05 §8; owner answer Q-226), one per slot (d30, d7, h48) in one of three modes:
 * renews automatically (the saved card and 07 D134's charge line), renew manually (Renew now), confirm your card. The
 * subject is also the headline; RenewalFacts and one button follow. DRAFT (OQ-28).
 */
export function RenewalReminder({
  data,
  mode,
}: {
  data: RenewalEmailData;
  mode: RenewalReminderMode;
}) {
  const { facts } = data;
  const body = COPY.reminder.body;
  const paragraph =
    mode === "renews_automatically"
      ? body.renews_automatically(
          facts.videoTitle,
          facts.date,
          cardLabel(data.card),
        )
      : body[mode](facts.videoTitle, facts.date);
  return (
    <EmailLayout
      headline={COPY.reminder.subject[mode](data.renewalDay)}
      paragraphs={[paragraph]}
      block={<RenewalFacts facts={facts} />}
      context={[]}
      button={{ label: reminderButtonLabel(mode), url: facts.manageUrl }}
      audience="buyer"
    />
  );
}
