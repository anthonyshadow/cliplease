// `bun run email:dev` (02 §11.1): renewal-locked for the worked example, a 1-year term renewing Sat 20 Nov 2027 15:00
// UTC, its buyer in Toronto. The link is a placeholder. Preview only; nothing in the app imports it.
import { RenewalLocked } from "../renewal-locked";

export default function RenewalLockedPreview() {
  return (
    <RenewalLocked
      data={{
        renewalDay: "20 Nov 2027",
        card: { brand: "visa", last4: "4242" },
        facts: {
          licenseCode: "CL-7K3M-9QXA",
          videoTitle: "Caught a wave",
          autoRenew: true,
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
