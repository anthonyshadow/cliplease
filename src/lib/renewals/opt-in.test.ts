import { describe, expect, it } from "vitest";
import type { RenewableTermKey } from "@/lib/domain/values";
import { AGREED_PRICE } from "../../../tests/helpers/renewal-view-fixtures";
import {
  buildRenewalConsentLine,
  INLINE_EMAIL_CODE_ERRORS,
  inlineEmailCodeErrorKey,
  RENEWAL_OPT_IN_COPY,
  renewalRemindersLabel,
  renewalTermsText,
} from "./opt-in";
import { estimateRenewalDate } from "./reservation";

// 07 D114, D133, D134, D142 and §10's worked examples. The Verify step also runs this file under TZ=America/Los_Angeles
// and TZ=Pacific/Auckland: nothing here depends on the process's zone.

const NOW = new Date("2026-11-20T15:00:00Z");

describe("estimateRenewalDate (07 D134)", () => {
  it.each<[RenewableTermKey, string]>([
    ["y1", "2027-11-20T15:00:00.000Z"],
    ["m6", "2027-05-20T15:00:00.000Z"],
    ["d30", "2026-12-20T15:00:00.000Z"],
  ])("%s: the renewal date is the term's end, %s", (termKey, end) => {
    expect(estimateRenewalDate(NOW, termKey).toISOString()).toBe(end);
    expect(NOW.toISOString()).toBe("2026-11-20T15:00:00.000Z");
  });
});

describe("buildRenewalConsentLine (07 D142)", () => {
  const line = (termKey: RenewableTermKey, appHost: string) =>
    buildRenewalConsentLine({
      totalCents: 519_750,
      currency: "cad",
      renewalDate: estimateRenewalDate(NOW, termKey),
      termKey,
      appHost,
    });

  it("reads the worked example with the app's host", () => {
    expect(line("y1", "cliplease.com")).toBe(
      "Auto-renewal is on: CA$5,197.50 every year from 20 Nov 2027. Turn it off any time at cliplease.com/licenses.",
    );
    expect(line("y1", "localhost:3000")).toBe(
      "Auto-renewal is on: CA$5,197.50 every year from 20 Nov 2027. Turn it off any time at localhost:3000/licenses.",
    );
  });

  it("names a 30-day chain's interval and date", () => {
    expect(line("d30", "cliplease.com")).toBe(
      "Auto-renewal is on: CA$5,197.50 every 30 days from 20 Dec 2026. Turn it off any time at cliplease.com/licenses.",
    );
  });

  it("fits Stripe's custom_text limit", () => {
    for (const termKey of ["d30", "m6", "y1"] as const) {
      expect(line(termKey, "cliplease.com").length).toBeLessThanOrEqual(1200);
    }
  });
});

describe("renewalRemindersLabel (07 D135)", () => {
  it.each<[RenewableTermKey, string]>([
    ["y1", "30 days, 7 days and 48 hours"],
    ["m6", "30 days, 7 days and 48 hours"],
    ["d30", "7 days and 48 hours"],
  ])("%s → %s", (termKey, label) => {
    expect(renewalRemindersLabel(termKey)).toBe(label);
  });
});

describe("renewalTermsText (07 D142, D134; DRAFT)", () => {
  it("states the charge, the interval, the reminders, the higher-price rule and how to turn it off", () => {
    expect(
      renewalTermsText({
        price: AGREED_PRICE,
        renewalDate: "20 Nov 2027",
        endDate: "20 Nov 2027",
        termKey: "y1",
        card: "this card",
      }),
    ).toBe(
      "We'll charge this card CA$5,197.50 (license CA$4,725.00 + service fee CA$472.50) on 20 Nov 2027, the day this term ends, and every year after that, until you turn auto-renewal off. We charge your card on the renewal date, before your current term ends (at most about a day before). We email you 30 days, 7 days and 48 hours before each renewal. If the price goes up, we email you at least 45 days before the renewal it applies to, and you can turn auto-renewal off before then. Turn it off any time in My licenses; your license stays valid until 20 Nov 2027.",
    );
  });

  it("follows a 30-day term", () => {
    const text = renewalTermsText({
      price: AGREED_PRICE,
      renewalDate: "20 Dec 2026",
      endDate: "20 Dec 2026",
      termKey: "d30",
      card: "your card",
    });
    expect(text).toContain("We'll charge your card");
    expect(text).toContain("and every 30 days after that");
    expect(text).toContain(
      "We email you 7 days and 48 hours before each renewal.",
    );
  });

  it("labels the box per term", () => {
    expect(RENEWAL_OPT_IN_COPY.box("every 6 months")).toBe(
      "Renew automatically every 6 months",
    );
  });
});

describe("inlineEmailCodeErrorKey (04 §11.2; better-auth 1.7.7's codes)", () => {
  it.each([
    [{ status: 400, code: "INVALID_OTP" }, "verify", "badCode"],
    [{ status: 400, code: "OTP_EXPIRED" }, "verify", "expired"],
    [{ status: 403, code: "TOO_MANY_ATTEMPTS" }, "verify", "tooManyTries"],
    [{ status: 429 }, "verify", "rateLimited"],
    [{ status: 429 }, "send", "rateLimited"],
    [{ status: 400, code: "INVALID_EMAIL" }, "send", "invalidEmail"],
    [{ status: 400, code: "VALIDATION_ERROR" }, "send", "invalidEmail"],
    [{ status: 500 }, "send", "sendFailed"],
    [{ status: 403, code: "INVALID_ORIGIN" }, "send", "sendFailed"],
    [{ status: 500 }, "verify", "generic"],
    [{ status: 400, code: "VALIDATION_ERROR" }, "verify", "generic"],
  ] as const)("%o on %s → %s", (error, step, key) => {
    expect(inlineEmailCodeErrorKey(error, step)).toBe(key);
  });

  it("words each error as 04 §11.2 does", () => {
    expect(INLINE_EMAIL_CODE_ERRORS).toMatchObject({
      badCode: "That code didn't work. Check it or send a new one.",
      expired: "That code expired. Send a new one.",
      tooManyTries: "Too many tries. Send a new code.",
      rateLimited: "Too many tries. Wait a minute and try again.",
      sendFailed: "Couldn't send the code. Try again.",
    });
  });
});
