import { describe, expect, it } from "vitest";
import { formatEmailDateTime } from "@/lib/format";
import {
  autoRenewChangedSubject,
  reservationReminderSubject,
  reservationStartedSubject,
} from "@/server/email/subjects";
import { BARE_DOLLAR, visibleText } from "../../tests/helpers/money";
import { AGREED_PRICE } from "../../tests/helpers/renewal-view-fixtures";
import { type AutoRenewChange, AutoRenewChanged } from "./auto-renew-changed";
import { renderEmail } from "./render";
import type { RenewalEmailData } from "./renewal-copy";
import { RenewalReservation } from "./renewal-reservation";

// P22g's emails (05 §8; 07 D121, D122, D127): auto-renew-changed's four variants and the reservation's two, on the worked
// example (the term ends 20 Nov 2027 15:00 UTC, held until 20 Dec 2027 15:00 UTC; America/Toronto).

const END = formatEmailDateTime(
  new Date("2027-11-20T15:00:00Z"),
  "America/Toronto",
);
const HOLD = formatEmailDateTime(
  new Date("2027-12-20T15:00:00Z"),
  "America/Toronto",
);
const MANAGE_URL =
  "http://localhost:3100/licenses/22222222-2222-4222-8222-222222222222";

const data = (o: {
  autoRenew: boolean;
  reservedUntil?: string;
}): RenewalEmailData => ({
  renewalDay: "20 Nov 2027",
  card: null,
  facts: {
    licenseCode: "CL-7K3M-9QXA",
    videoTitle: "Caught a wave",
    autoRenew: o.autoRenew,
    date: END,
    renewalPrice: AGREED_PRICE,
    pendingChange: null,
    reservedUntil: o.reservedUntil ?? null,
    manageUrl: MANAGE_URL,
  },
});

const changed = (change: AutoRenewChange, autoRenew = false) =>
  renderEmail(<AutoRenewChanged data={data({ autoRenew })} change={change} />);

describe("auto-renew-changed (05 §8)", () => {
  it("the buyer's turn-off: the date, nothing more charged, valid to the end, the creator may license others", async () => {
    expect(autoRenewChangedSubject("off")).toBe("Auto-renewal is off");
    const { text } = await changed({
      kind: "off",
      handle: "maya.films",
      changedOn: "1 Dec 2026",
    });
    expect(text).toContain(
      `You turned off auto-renewal for “Caught a wave” on 1 Dec 2026. Nothing more will be charged. Your license stays valid until ${END}. After that, @maya.films can license this video to others.`,
    );
    expect(text).toContain("Manage auto-renewal");
  });

  it("turned on: the charge, its date and the interval", async () => {
    expect(autoRenewChangedSubject("on")).toBe("Auto-renewal is on");
    const { text } = await changed(
      { kind: "on", interval: "every year" },
      true,
    );
    expect(text).toContain(
      `Auto-renewal is on. We'll charge CA$5,197.50 on ${END} and every year after, until you turn it off.`,
    );
  });

  it("the system's: a video no longer available keeps its end; a revoked license names none", async () => {
    expect(autoRenewChangedSubject("system")).toBe(
      "Auto-renewal was turned off",
    );
    const video = await changed({
      kind: "system",
      reason: "video_unavailable",
    });
    expect(video.text).toContain(
      `Auto-renewal was turned off because this video is no longer available. Your license stays valid until ${END}.`,
    );
    const revoked = await changed({
      kind: "system",
      reason: "license_revoked",
    });
    expect(revoked.text).toContain(
      "Auto-renewal was turned off because this license was revoked.",
    );
    expect(revoked.text).not.toContain("stays valid until");
  });
});

describe("the reservation's emails (05 §8; 07 D122)", () => {
  it("started: rights ended, held until, the price, nothing charged; Reserved until in the facts; Renew for", async () => {
    expect(reservationStartedSubject("Caught a wave", "20 Dec 2027")).toBe(
      "We're holding “Caught a wave” for you until 20 Dec 2027",
    );
    const { html, text } = await renderEmail(
      <RenewalReservation
        data={data({ autoRenew: false, reservedUntil: HOLD })}
        endDay="20 Dec 2027"
        email={{ kind: "started" }}
      />,
    );
    expect(text).toContain(
      `Your exclusive license ended on ${END}. Until ${HOLD}, no one else can license this video, and you can renew it for CA$5,197.50. The reservation doesn't extend your license, and nothing is charged automatically.`,
    );
    expect(html).toContain(">Reserved until<");
    expect(text).toContain("Renew for CA$5,197.50");
    expect(visibleText(html)).not.toMatch(BARE_DOLLAR);
  });

  it("reminder: held until, the creator after it, a new term from the day you pay", async () => {
    expect(reservationReminderSubject("Caught a wave", "20 Dec 2027")).toBe(
      "Your hold on “Caught a wave” ends on 20 Dec 2027",
    );
    const { text } = await renderEmail(
      <RenewalReservation
        data={data({ autoRenew: false, reservedUntil: HOLD })}
        endDay="20 Dec 2027"
        email={{ kind: "reminder", handle: "maya.films", term: "1 year" }}
      />,
    );
    expect(text).toContain(
      `We're holding “Caught a wave” for you until ${HOLD}. After that, @maya.films can license it to others. Renew now for CA$5,197.50 to get a new term of 1 year from the day you pay.`,
    );
  });
});
