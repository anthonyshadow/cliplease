import { formatMoney } from "@/lib/format";
import { EmailLayout } from "./components/email-layout";
import { RenewalFacts } from "./components/renewal-facts";
import {
  RENEWAL_EMAIL_COPY as COPY,
  type RenewalEmailData,
} from "./renewal-copy";

/** Which reservation email: its start, or a reminder before its end (d7, h48). */
export type ReservationEmailKind =
  | { kind: "started" }
  | { kind: "reminder"; handle: string; term: string };

/**
 * renewal-reservation-started and renewal-reservation-reminder (05 §8; 07 D122; P22g): the subject is the headline
 * (its day, `endDay`, is the reservation's end's UTC day); one paragraph, RenewalFacts with "Reserved until", and **Renew
 * for {total}** to the license in My licenses. DRAFT (OQ-28).
 */
export function RenewalReservation({
  data,
  endDay,
  email,
}: {
  data: RenewalEmailData;
  endDay: string;
  email: ReservationEmailKind;
}) {
  const { facts } = data;
  const r = COPY.reservation;
  const total = formatMoney(
    facts.renewalPrice.totalCents,
    facts.renewalPrice.currency,
  );
  const until = facts.reservedUntil ?? "";
  return (
    <EmailLayout
      headline={
        email.kind === "started"
          ? r.startedSubject(facts.videoTitle, endDay)
          : r.reminderSubject(facts.videoTitle, endDay)
      }
      paragraphs={[
        email.kind === "started"
          ? r.started(facts.date, until, total)
          : r.reminder(
              facts.videoTitle,
              until,
              email.handle,
              total,
              email.term,
            ),
      ]}
      block={<RenewalFacts facts={facts} />}
      context={[]}
      button={{ label: r.button(total), url: facts.manageUrl }}
      audience="buyer"
    />
  );
}
