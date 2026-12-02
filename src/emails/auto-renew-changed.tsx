import { formatMoney } from "@/lib/format";
import { EmailLayout } from "./components/email-layout";
import { RenewalFacts } from "./components/renewal-facts";
import {
  RENEWAL_EMAIL_COPY as COPY,
  type RenewalEmailData,
} from "./renewal-copy";

/** Which change the email tells: the buyer's turn-off, a turn-on with a renewal, or the system's turn-off and why. */
export type AutoRenewChange =
  | { kind: "off"; handle: string; changedOn: string }
  | { kind: "on"; interval: string }
  | { kind: "system"; reason: "video_unavailable" | "license_revoked" };

/**
 * auto-renew-changed (05 §8; 07 D121, D127; P22g): the subject is the headline; one paragraph for the change, then
 * RenewalFacts (Ends on or Renews on, Auto-renewal, the price) and Manage auto-renewal. DRAFT (OQ-28).
 */
export function AutoRenewChanged({
  data,
  change,
}: {
  data: RenewalEmailData;
  change: AutoRenewChange;
}) {
  const { facts } = data;
  const c = COPY.autoRenewChanged;
  const [headline, paragraph] = ((): [string, string] => {
    switch (change.kind) {
      case "off":
        return [
          c.subject.off,
          c.off(facts.videoTitle, change.changedOn, facts.date, change.handle),
        ];
      case "on":
        return [
          c.subject.on,
          c.on(
            formatMoney(
              facts.renewalPrice.totalCents,
              facts.renewalPrice.currency,
            ),
            facts.date,
            change.interval,
          ),
        ];
      case "system":
        return [
          c.subject.system,
          change.reason === "license_revoked"
            ? c.system.license_revoked
            : c.system.video_unavailable(facts.date),
        ];
    }
  })();
  return (
    <EmailLayout
      headline={headline}
      paragraphs={[paragraph]}
      block={<RenewalFacts facts={facts} />}
      context={[]}
      button={{ label: COPY.button.manage, url: facts.manageUrl }}
      audience="buyer"
    />
  );
}
