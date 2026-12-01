// `bun run email:dev` (02 §11.1): renewal-reminder in its three modes (05 §8) for the worked example; pick the mode in
// the preview's props. The link is a placeholder. Preview only; nothing in the app imports it.
import type { RenewalReminderMode } from "@/lib/renewals/reminders";
import { RenewalReminder } from "../renewal-reminder";

export default function RenewalReminderPreview({
  mode = "renews_automatically",
}: {
  mode?: RenewalReminderMode;
}) {
  return (
    <RenewalReminder
      mode={mode}
      data={{
        renewalDay: "20 Nov 2027",
        card: { brand: "visa", last4: "4242" },
        facts: {
          licenseCode: "CL-7K3M-9QXA",
          videoTitle: "Caught a wave",
          autoRenew: mode !== "renew_manually",
          date: "Sat 20 Nov 2027, 10:00 AM EST (15:00 UTC)",
          renewalPrice: {
            currency: "cad",
            licensePriceCents: 472500,
            platformFeeCents: 47250,
            totalCents: 519750,
          },
          pendingChange: null,
          manageUrl: "http://localhost:3000/licenses/preview",
        },
      }}
    />
  );
}

RenewalReminderPreview.PreviewProps = { mode: "renews_automatically" };
