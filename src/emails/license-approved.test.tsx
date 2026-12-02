import { describe, expect, it } from "vitest";
import { licenseApprovedSubject } from "@/server/email/subjects";
import { BARE_DOLLAR } from "../../tests/helpers/money";
import { AGREED_PRICE } from "../../tests/helpers/renewal-view-fixtures";
import {
  type EnrolledRenewal,
  LicenseApproved,
  type LicenseApprovedProps,
} from "./license-approved";
import { renderEmail } from "./render";

const TOKEN = "A".repeat(43);
const LICENSE_URL = `http://localhost:3100/l/${TOKEN}`;
const LICENSES_URL = "http://localhost:3100/licenses";
const VERIFY_URL = "http://localhost:3100/verify/CL-7K3M-9QXA";
const SCOPE = "Paid social ads · 1 year · Worldwide";

const approved: LicenseApprovedProps = {
  handle: "maya",
  title: "First snow",
  scope: SCOPE,
  code: "CL-7K3M-9QXA",
  amountTotalCents: 173250,
  currency: "cad",
  url: LICENSE_URL,
  licensesUrl: LICENSES_URL,
  verifyUrl: VERIFY_URL,
  exclusiveEndsAt: null,
  renewal: null,
};

const MANAGE_URL =
  "http://localhost:3100/licenses/5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e2f";
const TERMS_URL = "http://localhost:3100/legal/terms#auto-renewal";

/** A 1-year exclusive license approved Fri 20 Nov 2026 at 15:00 UTC, auto-renewal on, its buyer in New York. */
const ENROLLED: EnrolledRenewal = {
  autoRenew: true,
  price: AGREED_PRICE,
  termKey: "y1",
  endsAt: new Date("2027-11-20T15:00:00Z"),
  timeZone: "America/New_York",
  lockedFromStart: false,
  manageUrl: MANAGE_URL,
  termsUrl: TERMS_URL,
};
const RENEWAL_DATE = "Sat 20 Nov 2027, 10:00 AM EST (15:00 UTC)";

const EXCLUSIVE_LINE =
  "This license is exclusive: no one else can license this video until 20 Nov 2027, 15:00 UTC.";
const DOESNT_RENEW =
  "This license doesn't renew automatically. You can renew it from My licenses.";

const BODY =
  "@maya approved. You were charged CA$1,732.50. Your file and license are ready.";
const LICENSES = `See all your licenses: ${LICENSES_URL}`;
const VERIFY = `Anyone can check this license at ${VERIFY_URL}.`;

describe("license-approved (05 §8, to the buyer; 01 J9.3; 07 D98)", () => {
  it("reads in 05 §8's order: headline, body, amounts, context, button, link, My licenses, the public record, footer", async () => {
    const { text } = await renderEmail(<LicenseApproved {...approved} />);
    const order = [
      "Approved: your license CL-7K3M-9QXA is ready",
      BODY,
      "Amounts in Canadian dollars (CAD).",
      "First snow",
      SCOPE,
      "License CL-7K3M-9QXA",
      "Get file and license",
      `Or open: ${LICENSE_URL}`,
      LICENSES,
      VERIFY,
      "You got this email because you requested a license on ClipLease.",
      "Questions? Reply to this email.",
      "Test mode. No real money moved.",
    ];
    const at = order.map((part) => text.indexOf(part));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it("prints every amount with its currency and no date", async () => {
    const { html, text } = await renderEmail(<LicenseApproved {...approved} />);
    expect(text).not.toMatch(BARE_DOLLAR);
    expect(html).not.toMatch(BARE_DOLLAR);
    expect(text).not.toContain("UTC");
  });

  it("has one button and links only to the license, My licenses and its public record (Q-194)", async () => {
    const { html, text } = await renderEmail(<LicenseApproved {...approved} />);
    expect(html).not.toMatch(/<img/i);
    const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
    expect(new Set(hrefs)).toEqual(
      new Set([LICENSE_URL, LICENSES_URL, VERIFY_URL]),
    );
    // The button and its "Or open:" line, then My licenses' link and the record's.
    expect(hrefs.filter((href) => href === LICENSE_URL)).toHaveLength(2);
    expect(hrefs.filter((href) => href === LICENSES_URL)).toHaveLength(1);
    expect(hrefs.filter((href) => href === VERIFY_URL)).toHaveLength(1);
    expect(text.split(LICENSES_URL)).toHaveLength(2);
    expect(html.match(/Get file and license/g)).toHaveLength(1);
    // The period stays outside the record's link, so a copied URL normalizes.
    expect(html).not.toContain(`href="${VERIFY_URL}."`);
  });

  it("gives an exclusive license its line after the amounts, with the end in UTC (05 §8 callout 11; 07 D84, D113)", async () => {
    const { text, html } = await renderEmail(
      <LicenseApproved
        {...approved}
        amountTotalCents={519750}
        exclusiveEndsAt={new Date("2027-11-20T15:00:00Z")}
      />,
    );
    const order = [
      "@maya approved. You were charged CA$5,197.50.",
      "Amounts in Canadian dollars (CAD).",
      EXCLUSIVE_LINE,
      "First snow",
    ];
    const at = order.map((part) => text.indexOf(part));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(text).not.toMatch(BARE_DOLLAR);
    expect(html).not.toMatch(BARE_DOLLAR);
  });

  it("gives an exclusive chain with auto-renewal off the doesn't-renew line under the exclusive one (07 D123, D133)", async () => {
    const { text } = await renderEmail(
      <LicenseApproved
        {...approved}
        amountTotalCents={519750}
        exclusiveEndsAt={new Date("2027-11-20T15:00:00Z")}
        renewal={{ autoRenew: false }}
      />,
    );
    const order = [
      "Amounts in Canadian dollars (CAD).",
      EXCLUSIVE_LINE,
      DOESNT_RENEW,
      "First snow",
    ];
    const at = order.map((part) => text.indexOf(part));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it("confirms the enrollment under the exclusive line: the terms as agreed, then its two links (owner answer Q-223)", async () => {
    const { html, text } = await renderEmail(
      <LicenseApproved
        {...approved}
        amountTotalCents={519750}
        exclusiveEndsAt={new Date("2027-11-20T15:00:00Z")}
        renewal={ENROLLED}
      />,
    );
    const order = [
      EXCLUSIVE_LINE,
      "Auto-renewal is on.",
      `Renews on ${RENEWAL_DATE} · Auto-renewal on`,
      `We'll charge your card CA$5,197.50 (license CA$4,725.00 + service fee CA$472.50) on ${RENEWAL_DATE}, the day this term ends, and every year after that, until you turn auto-renewal off.`,
      "We charge your card on the renewal date, before your current term ends (at most about a day before).",
      "We email you 30 days, 7 days and 48 hours before each renewal.",
      "If the price goes up, we email you at least 45 days before the renewal it applies to, and you can turn auto-renewal off before then.",
      "Turn it off any time in My licenses; your license stays valid until 20 Nov 2027, 15:00 UTC.",
      "Manage or turn off auto-renewal in My licenses",
      `Renewal terms: ${TERMS_URL}`,
      "First snow",
    ];
    const at = order.map((part) => text.indexOf(part));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
    expect(hrefs).toContain(MANAGE_URL);
    expect(hrefs).toContain(TERMS_URL);
    expect(text).not.toContain("is locked at");
    expect(text).not.toContain(DOESNT_RENEW);
    // The amounts only: never the card (04 §9.37).
    expect(text).not.toMatch(/4242|Visa|•/);
    expect(text).not.toMatch(BARE_DOLLAR);
  });

  it("a 30-day term: every 30 days, two reminders, and its price locked for the renewal date", async () => {
    const { text } = await renderEmail(
      <LicenseApproved
        {...approved}
        amountTotalCents={519750}
        exclusiveEndsAt={new Date("2026-12-20T15:00:00Z")}
        renewal={{
          ...ENROLLED,
          termKey: "d30",
          endsAt: new Date("2026-12-20T15:00:00Z"),
          lockedFromStart: true,
        }}
      />,
    );
    const date = "Sun 20 Dec 2026, 10:00 AM EST (15:00 UTC)";
    expect(text).toContain(
      `on ${date}, the day this term ends, and every 30 days after that`,
    );
    expect(text).toContain(
      "We email you 7 days and 48 hours before each renewal.",
    );
    expect(text).toContain(
      `Your renewal price for ${date} is locked at CA$5,197.50.`,
    );
  });

  it("leaves the line out when auto-renewal is on, and for a license without a chain", async () => {
    const on = await renderEmail(
      <LicenseApproved
        {...approved}
        exclusiveEndsAt={new Date("2027-11-20T15:00:00Z")}
        renewal={ENROLLED}
      />,
    );
    expect(on.text).not.toContain(DOESNT_RENEW);
    const chainless = await renderEmail(
      <LicenseApproved
        {...approved}
        exclusiveEndsAt={new Date("2027-11-20T15:00:00Z")}
      />,
    );
    expect(chainless.text).not.toContain(DOESNT_RENEW);
  });

  it("gives a standard license no exclusive line and no renewal line", async () => {
    const { text } = await renderEmail(<LicenseApproved {...approved} />);
    expect(text).not.toContain("exclusive");
    expect(text).not.toContain("renew");
  });

  it("names a USD license's currency (07 D98)", async () => {
    const { text } = await renderEmail(
      <LicenseApproved {...approved} currency="usd" />,
    );
    expect(text).toContain("You were charged US$1,732.50.");
    expect(text).toContain("Amounts in US dollars (USD).");
    expect(text).not.toMatch(BARE_DOLLAR);
  });

  it("has a subject naming the code, with no link and no key (07 D34)", () => {
    const subject = licenseApprovedSubject("CL-7K3M-9QXA");
    expect(subject).toBe("Approved: your license CL-7K3M-9QXA is ready");
    expect(subject).not.toMatch(/http|t=|\/l\//);
    expect(subject).not.toContain(TOKEN);
  });
});
