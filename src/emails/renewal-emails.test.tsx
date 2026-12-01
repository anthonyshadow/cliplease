import { describe, expect, it } from "vitest";
import { formatEmailDateTime } from "@/lib/format";
import type { PaymentFailureVariant } from "@/lib/renewals/charge-rules";
import {
  RENEWAL_REMINDER_MODES,
  type RenewalReminderMode,
} from "@/lib/renewals/reminders";
import {
  renewalLockedSubject,
  renewalPaymentFailedSubject,
  renewalReminderSubject,
  renewalSucceededSubject,
} from "@/server/email/subjects";
import { BARE_DOLLAR } from "../../tests/helpers/money";
import { AGREED_PRICE } from "../../tests/helpers/renewal-view-fixtures";
import type { RenewalFactsData } from "./components/renewal-facts";
import { renderEmail } from "./render";
import { cardEnding, cardLabel, type RenewalEmailData } from "./renewal-copy";
import { RenewalLocked } from "./renewal-locked";
import { RenewalPaymentFailed } from "./renewal-payment-failed";
import { RenewalReminder } from "./renewal-reminder";
import { type RenewalReceipt, RenewalSucceeded } from "./renewal-succeeded";

// renewal-locked and renewal-reminder with RenewalFacts (07 D123, D133–D135; 04 §9.37; 05 §8, owner answer Q-226): the
// worked example, a 1-year term ending (and renewing) Sat 20 Nov 2027 15:00 UTC, charged at 06:30 UTC that day. The
// Verify step also runs this file under TZ=America/Los_Angeles and TZ=Pacific/Auckland: the process zone moves nothing.

const ENDS = new Date("2027-11-20T15:00:00Z");
const LICENSE_ID = "5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e2f";
const MANAGE_URL = `http://localhost:3100/licenses/${LICENSE_ID}`;
const BREAKDOWN = "CA$5,197.50 (license CA$4,725.00 + service fee CA$472.50)";
const CHARGE_LINE =
  "We charge your card on the renewal date, before your current term ends (at most about a day before).";

const facts = (over: Partial<RenewalFactsData> = {}): RenewalFactsData => ({
  licenseCode: "CL-7K3M-9QXA",
  videoTitle: "Caught a wave",
  autoRenew: true,
  date: formatEmailDateTime(ENDS, "America/Toronto"),
  renewalPrice: AGREED_PRICE,
  pendingChange: null,
  manageUrl: MANAGE_URL,
  ...over,
});

const data = (over: Partial<RenewalFactsData> = {}): RenewalEmailData => ({
  renewalDay: "20 Nov 2027",
  card: { brand: "visa", last4: "4242" },
  facts: facts(over),
});

const locked = (d: RenewalEmailData = data()) =>
  renderEmail(<RenewalLocked data={d} />);
const reminder = (mode: RenewalReminderMode, d: RenewalEmailData = data()) =>
  renderEmail(<RenewalReminder data={d} mode={mode} />);

/** The HTML's visible text, tags stripped. */
const visible = (html: string) =>
  html
    .replace(/<style[\s\S]*?<\/style>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ");

describe("renewal-locked (07 D123, D133)", () => {
  it("states the locked price and the renewal date in its subject, its paragraph and RenewalFacts", async () => {
    expect(renewalLockedSubject("CA$5,197.50", "20 Nov 2027")).toBe(
      "Your renewal price is locked: CA$5,197.50 on 20 Nov 2027",
    );
    const { html, text } = await locked();
    expect(text).toContain(
      "Your renewal price is locked: CA$5,197.50 on 20 Nov 2027",
    );
    expect(text).toContain(
      "Your exclusive license for “Caught a wave” renews automatically on Sat 20 Nov 2027, 10:00 AM EST (15:00 UTC). This renewal can't cost more unless you accept a new price.",
    );
    expect(text).toContain(BREAKDOWN);
    expect(text).toContain("Manage auto-renewal");
    expect(text).toContain(`/licenses/${LICENSE_ID}`);
    expect(html).toContain(">License<");
    expect(html).toContain("CL-7K3M-9QXA · Caught a wave");
    expect(html).not.toContain("4242");
  });
});

describe("renewal-reminder: the three modes (05 §8; 07 D133, D135)", () => {
  it("renews automatically: the subject, the card, the charge line, Renews on and Auto-renewal On", async () => {
    expect(renewalReminderSubject("renews_automatically", "20 Nov 2027")).toBe(
      "Your license renews on 20 Nov 2027",
    );
    const { html, text } = await reminder("renews_automatically");
    expect(text).toContain(
      `Your exclusive license for “Caught a wave” renews automatically on Sat 20 Nov 2027, 10:00 AM EST (15:00 UTC). We'll charge your Visa •••• 4242. ${CHARGE_LINE} You can turn off auto-renewal any time before then.`,
    );
    expect(html).toMatch(/>Renews on<\/td><td[^>]*>Sat 20 Nov 2027/);
    expect(html).toMatch(/>Auto-renewal<\/td><td[^>]*>On</);
    expect(text).toContain("Manage auto-renewal");
  });

  it("renew manually: Ends and Auto-renewal Off, Renew now", async () => {
    expect(renewalReminderSubject("renew_manually", "20 Nov 2027")).toBe(
      "Your license ends on 20 Nov 2027",
    );
    const { html, text } = await reminder(
      "renew_manually",
      data({ autoRenew: false }),
    );
    expect(text).toContain(
      "Auto-renewal is off for “Caught a wave”. Your license ends on Sat 20 Nov 2027, 10:00 AM EST (15:00 UTC). Renew it from My licenses until 30 minutes before it ends.",
    );
    expect(html).toMatch(/>Ends<\/td><td[^>]*>Sat 20 Nov 2027/);
    expect(html).toMatch(/>Auto-renewal<\/td><td[^>]*>Off</);
    expect(text).toContain("Renew now");
    expect(text).not.toContain(CHARGE_LINE);
    expect(text).not.toContain("4242");
  });

  it("confirm your card: its subject and sentence, Manage auto-renewal", async () => {
    expect(renewalReminderSubject("confirm_card", "20 Nov 2027")).toBe(
      "Confirm your card for your renewal",
    );
    const { text } = await reminder("confirm_card");
    expect(text).toContain(
      "Your bank updated your card. You'll confirm the renewal payment yourself on Sat 20 Nov 2027, 10:00 AM EST (15:00 UTC).",
    );
    expect(text).toContain("Manage auto-renewal");
    expect(text).not.toContain("4242");
  });

  it("names the card by brand and last 4, else just the card", () => {
    expect(cardLabel({ brand: "visa", last4: "4242" })).toBe("Visa •••• 4242");
    expect(cardLabel({ brand: "mastercard", last4: "4444" })).toBe(
      "Mastercard •••• 4444",
    );
    expect(cardLabel({ brand: "wat", last4: "1111" })).toBe("card •••• 1111");
    expect(cardLabel(null)).toBe("card");
    expect(cardEnding({ brand: "visa", last4: "4242" })).toBe(
      "Visa ending 4242",
    );
    expect(cardEnding({ brand: "wat", last4: "1111" })).toBe(
      "card ending 1111",
    );
    expect(cardEnding(null)).toBe("card");
  });
});

describe("renewal-succeeded (07 D123, D133; 05 §8; owner answer Q-230)", () => {
  const receipt = (over: Partial<RenewalReceipt> = {}): RenewalReceipt => ({
    code: "CL-H2QW-8MZT",
    paid: AGREED_PRICE,
    startsAt: "20 Nov 2027, 15:00 UTC",
    endsAt: "20 Nov 2028, 15:00 UTC",
    endDay: "20 Nov 2028",
    lockLine: null,
    url: "http://localhost:3100/l/BUYER-KEY",
    ...over,
  });
  const succeeded = (r: RenewalReceipt = receipt()) =>
    renderEmail(<RenewalSucceeded receipt={r} next={data()} />);

  it("names the new term in its subject; the charge, its card, the new term, the currency, the next renewal and Get file and license", async () => {
    expect(renewalSucceededSubject("CL-H2QW-8MZT", "20 Nov 2028")).toBe(
      "Renewed: your license CL-H2QW-8MZT runs until 20 Nov 2028",
    );
    const { html, text } = await succeeded();
    expect(text).toContain(
      `We charged ${BREAKDOWN} to your Visa •••• 4242. Your new term runs from 20 Nov 2027, 15:00 UTC to 20 Nov 2028, 15:00 UTC.`,
    );
    expect(text).toContain("Amounts in Canadian dollars (CAD).");
    expect(text).toContain("Get file and license");
    expect(html).toContain("http://localhost:3100/l/BUYER-KEY");
    expect(html).toContain("CL-7K3M-9QXA · Caught a wave");
    expect(text).not.toContain("is locked at");
    expect(visible(html)).not.toMatch(BARE_DOLLAR);
  });

  it("a 30-day term's receipt carries its lock line (07 D133)", async () => {
    const line =
      "Your renewal price for Sat 20 Nov 2027, 10:00 AM EST (15:00 UTC) is locked at CA$5,197.50.";
    const { text } = await succeeded(receipt({ lockLine: line }));
    expect(text).toContain(line);
  });
});

describe("renewal-payment-failed: its four variants (07 D136; 05 §8; owner answer Q-230)", () => {
  const failed = (variant: PaymentFailureVariant) =>
    renderEmail(<RenewalPaymentFailed data={data()} variant={variant} />);
  const DATE = "Sat 20 Nov 2027, 10:00 AM EST (15:00 UTC)";

  it.each<[PaymentFailureVariant, string]>([
    ["soft", "We couldn't charge CA$5,197.50 to your Visa ending 4242."],
    [
      "needs_authentication",
      "We couldn't charge CA$5,197.50 for your renewal of “Caught a wave”. Your bank asked you to confirm this payment.",
    ],
    ["new_card", "This card can't be charged. Pay with another card."],
    [
      "confirm",
      `Your renewal wasn't charged automatically. Pay CA$5,197.50 by ${DATE} to keep your license.`,
    ],
  ])(
    "%s: its first line, Pay now to the license in My licenses, RenewalFacts, never a retry promise",
    async (variant, first) => {
      expect(renewalPaymentFailedSubject()).toBe(
        "Your renewal payment didn't go through",
      );
      const { html, text } = await failed(variant);
      expect(text).toContain(first);
      const payBy = `Pay by ${DATE} to keep your license without a break.`;
      if (variant === "confirm") expect(text).not.toContain(payBy);
      else expect(text).toContain(payBy);
      expect(text).toContain("Pay now");
      expect(html).toContain(MANAGE_URL);
      expect(html).toContain("CL-7K3M-9QXA · Caught a wave");
      expect(text).not.toMatch(/try (again|your card)/i);
      expect(visible(html)).not.toMatch(BARE_DOLLAR);
    },
  );
});

describe("RenewalFacts (04 §9.37)", () => {
  it.each([
    ["America/Toronto", "Sat 20 Nov 2027, 10:00 AM EST (15:00 UTC)"],
    ["America/Los_Angeles", "Sat 20 Nov 2027, 7:00 AM PST (15:00 UTC)"],
    [
      "Pacific/Auckland",
      "Sun 21 Nov 2027, 4:00 AM GMT+13 (Sat 20 Nov, 15:00 UTC)",
    ],
  ])("prints the term's end in %s: %s", async (zone, printed) => {
    const { html } = await locked(
      data({ date: formatEmailDateTime(ENDS, zone) }),
    );
    expect(html).toContain(printed);
  });

  it("puts Auto-renewal right under the date, then the price, and Price change only when one waits", async () => {
    const order = (html: string) =>
      [...html.matchAll(/<td style="[^"]*width:34%[^"]*">([^<]+)</g)].map(
        (m) => m[1],
      );
    expect(order((await locked()).html)).toEqual([
      "License",
      "Renews on",
      "Auto-renewal",
      "Renewal price",
    ]);
    const pending = await locked(
      data({
        pendingChange: {
          newPrice: {
            currency: "cad",
            licensePriceCents: 525_000,
            platformFeeCents: 52_500,
            totalCents: 577_500,
          },
          respondBy: "Mon 20 Dec 2027, 10:00 AM EST (15:00 UTC)",
        },
      }),
    );
    expect(order(pending.html).at(-1)).toBe("Price change");
    expect(pending.html).toContain(
      "CA$5,775.00 waiting for your OK. Answer by Mon 20 Dec 2027, 10:00 AM EST (15:00 UTC).",
    );
  });

  it("links Q-223's label to the license in My licenses, as a 44 px link in the light tokens", async () => {
    const { html, text } = await locked();
    expect(html).toContain("Manage or turn off auto-renewal in My licenses");
    expect(html).toContain(`href="${MANAGE_URL}"`);
    expect(text).toContain(MANAGE_URL);
    // 04 §2.1's light ink-2, ink, hairline and link (src/emails is outside the token lint).
    expect(html).toMatch(/font-size:13px;line-height:18px;color:#616161/);
    expect(html).toMatch(/color:#111111;font-size:15px/);
    expect(html).toContain("1px solid #E5E5E5");
    expect(html).toMatch(
      /color:#0060DF;text-decoration-line:underline;text-decoration:underline/,
    );
    expect(html).toMatch(/line-height:20px;padding:12px 0/);
  });
});

describe("hygiene (07 D34, D98)", () => {
  it("no subject holds a link, a key or six digits in a row; no bare dollar; the manage URL in the text", async () => {
    const subjects = [
      renewalLockedSubject("CA$5,197.50", "20 Nov 2027"),
      ...RENEWAL_REMINDER_MODES.map((m) =>
        renewalReminderSubject(m, "20 Nov 2027"),
      ),
    ];
    for (const subject of subjects) {
      expect(subject).not.toMatch(/http|cliplease\.com|\/l\/|\?t=|\d{6}/);
    }
    const emails = [
      await locked(),
      ...(await Promise.all(RENEWAL_REMINDER_MODES.map((m) => reminder(m)))),
    ];
    for (const { html, text } of emails) {
      expect(visible(html)).not.toMatch(BARE_DOLLAR);
      expect(text).not.toMatch(BARE_DOLLAR);
      expect(text).toContain(`/licenses/${LICENSE_ID}`);
    }
  });
});
