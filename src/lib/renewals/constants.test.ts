import { describe, expect, it } from "vitest";
import { RENEWABLE_TERM_KEYS } from "@/lib/domain/values";
import * as C from "./constants";

// 07 §10.2 (D134, D135, D137), which supersedes §9.2's table.
describe("renewal constants (07 §10.2)", () => {
  it("has the owner's lengths: a 45-day lock, 45 days' notice of a higher price (Q-239, Q-240) and a 30-day reservation", () => {
    expect(C.RENEWAL_PRICE_LOCK_DAYS).toBe(45);
    expect(C.RENEWAL_PRICE_NOTICE_DAYS).toBe(45);
    expect(C.RENEWAL_RESERVATION_DAYS).toBe(30);
  });

  it("charges in the 07:30 UTC run, at most twice, never in the last 30 minutes", () => {
    expect(C.RENEWALS_CRON_UTC).toEqual({ hour: 7, minute: 30 });
    expect(C.RENEWALS_CRON_JITTER_MINUTES).toBe(60);
    expect(C.RENEWAL_CHARGE_MARGIN_MINUTES).toBe(60);
    expect(C.RENEWAL_CHARGE_CUTOFF_MINUTES).toBe(30);
    expect(C.RENEWAL_MAX_OFF_SESSION_ATTEMPTS).toBe(2);
    expect(
      C.RENEWAL_CHARGE_MARGIN_MINUTES + C.RENEWALS_CRON_JITTER_MINUTES,
    ).toBe(120);
    // Pay now and Renew now close at the off-session cutoff.
    expect(C.RENEWAL_CHARGE_CUTOFF_MINUTES).toBe(
      C.RENEWAL_CHECKOUT_MIN_MINUTES,
    );
  });

  it("has no charge lead time and no retry offsets (removed by 07 D134)", () => {
    expect(
      Object.keys(C).filter((k) => /LEAD_HOURS|RETRY_OFFSETS/.test(k)),
    ).toEqual([]);
  });

  it("reminds 30 days, 8 days and 48 hours before the charge, by term length", () => {
    expect(C.RENEWAL_REMINDER_OFFSETS).toEqual({
      d30: 720,
      d7: 192,
      h48: 48,
    });
    expect(Object.keys(C.RENEWAL_REMINDER_SLOTS_BY_TERM).sort()).toEqual(
      [...RENEWABLE_TERM_KEYS].sort(),
    );
    for (const slots of Object.values(C.RENEWAL_REMINDER_SLOTS_BY_TERM)) {
      for (const slot of slots) {
        expect(Object.keys(C.RENEWAL_REMINDER_OFFSETS)).toContain(slot);
      }
    }
    expect(C.RENEWAL_REMINDER_SLOTS_BY_TERM.d30).toEqual(["d7", "h48"]);
    expect(C.RENEWAL_REMINDER_SLOTS_BY_TERM.m6).toEqual(["d30", "d7", "h48"]);
    expect(C.RENEWAL_REMINDER_SLOTS_BY_TERM.y1).toEqual(["d30", "d7", "h48"]);
    expect(C.PRICE_PROPOSAL_REMINDER_OFFSETS).toEqual({ d15: 360, h72: 72 });
    expect(C.RESERVATION_REMINDER_OFFSETS).toEqual({ d7: 168, h48: 48 });
  });

  it("keeps the notice and checkout windows", () => {
    expect(C.RENEWAL_NOTICE_MIN_DAYS).toBe(7);
    expect(C.RENEWAL_NOTICE_MAX_DAYS).toBe(30);
    expect(C.RENEWAL_CHECKOUT_TTL_HOURS).toBe(24);
    expect(C.RENEWAL_CHECKOUT_MIN_MINUTES).toBe(30);
  });

  it("names the four consent texts so CHECK renewal_consent_text_version accepts them", () => {
    const versions = [
      C.RENEWAL_TERMS_VERSION,
      C.AUTO_RENEW_OFF_WARNING_VERSION,
      C.RENEWAL_PRICE_TEXT_VERSION,
      C.PRICE_DECLINE_NOTICE_VERSION,
    ];
    expect(versions).toEqual([
      "renewal-v1",
      "auto-renew-off-v1",
      "renewal-price-v1",
      "price-decline-v1",
    ]);
    for (const v of versions) expect(v).toMatch(/^[a-z-]+-v[0-9]+$/);
  });
});
