import { describe, expect, it } from "vitest";
import {
  buyerDeclineCode,
  isPaymentNeeded,
  nextRenewalAttemptAt,
  noticeGuard,
  type PaymentFailureVariant,
  paymentFailureVariant,
  renewalCheckoutExpiresAt,
  renewalFailedReason,
} from "./charge-rules";

// 07 D134–D136, 03 T17–T18, on the worked example: the 1-year term ends 2027-11-20T15:00Z, its charge slot is 06:30Z
// that day and the run about 07:30Z. The Verify step also runs this file under TZ=America/Los_Angeles and
// TZ=Pacific/Auckland: nothing here depends on the process's zone.

const at = (iso: string) => new Date(iso);
const ENDS = at("2027-11-20T15:00:00Z");
const RUN = at("2027-11-20T07:30:00Z");

describe("nextRenewalAttemptAt (07 D136)", () => {
  const next = (now: string, attempts = 1) =>
    nextRenewalAttemptAt({
      endsAt: ENDS,
      now: at(now),
      attempts,
    })?.toISOString() ?? null;

  it("is an hour later while that is before the cutoff (ends_at − 30 min) and an attempt is left", () => {
    expect(next("2027-11-20T07:30:00Z")).toBe("2027-11-20T08:30:00.000Z");
    expect(next("2027-11-20T12:00:00Z")).toBe("2027-11-20T13:00:00.000Z");
  });

  it("is none past the cutoff, inside it, or after two attempts", () => {
    expect(next("2027-11-20T13:50:00Z")).toBeNull();
    expect(next("2027-11-20T14:20:00Z")).toBeNull();
    expect(next("2027-11-20T07:30:00Z", 2)).toBeNull();
    expect(next("2027-11-20T07:30:00Z", 3)).toBeNull();
  });
});

describe("noticeGuard (07 D135)", () => {
  const guard = (sent: string[], acceptedThisAmount = false, attemptAt = RUN) =>
    noticeGuard({
      attemptAt,
      reminderSentAts: sent.map(at),
      acceptedThisAmount,
    }).ok;

  it("passes on a reminder between 30 and 7 days before (inclusive)", () => {
    expect(guard(["2027-10-21T07:30:00Z"])).toBe(true); // d30's run, exactly 30 d
    expect(guard(["2027-11-12T07:30:00Z"])).toBe(true); // d7's run, 8 d
  });

  it("fails under 7 days or over 30, and with no reminder", () => {
    expect(guard(["2027-11-13T07:31:00Z"])).toBe(false);
    expect(guard(["2027-10-21T07:29:00Z"])).toBe(false);
    expect(guard([])).toBe(false);
  });

  it("passes on the buyer's acceptance of this amount", () => {
    expect(guard([], true)).toBe(true);
  });

  it("passes a 30-day term on its d7 reminder (it has no d30)", () => {
    expect(
      guard(["2026-12-12T07:30:00Z"], false, at("2026-12-20T07:30:00Z")),
    ).toBe(true);
  });
});

describe("renewalFailedReason (03 T18, §5.6)", () => {
  const reason = (
    lastDeclineCode: string | null,
    buyerActionAt: Date | null = null,
    stripeAttempt = 1,
  ) => renewalFailedReason({ lastDeclineCode, buyerActionAt, stripeAttempt });

  it("is creator_unavailable when the payouts guard blocked every attempt", () => {
    expect(reason("payouts_not_active", null, 0)).toBe("creator_unavailable");
    expect(reason("payouts_not_active", null, 1)).toBe("payment_failed");
  });

  it("is needs_authentication or needs_new_card when it waited on the buyer for that", () => {
    expect(reason("authentication_required", RUN)).toBe("needs_authentication");
    expect(reason("card_reconfirm_required", RUN)).toBe("needs_authentication");
    expect(reason("expired_card", RUN)).toBe("needs_new_card");
    expect(reason("no_saved_card", RUN)).toBe("needs_new_card");
  });

  it("is payment_failed otherwise: a missed run, a soft decline, the notice guard, a late acceptance, a transient error", () => {
    expect(reason("not_attempted", null, 0)).toBe("payment_failed");
    expect(reason("insufficient_funds")).toBe("payment_failed");
    expect(reason("notice_guard", RUN, 0)).toBe("payment_failed");
    expect(reason("accepted_after_charge_slot", RUN)).toBe("payment_failed");
    expect(reason("transient_error")).toBe("payment_failed");
    expect(reason("price_change_pending", null, 0)).toBe("payment_failed");
    expect(reason(null)).toBe("payment_failed");
  });
});

describe("isPaymentNeeded (05 §4.10 callout 12; 07 D136)", () => {
  const needed = (
    renewalLastDeclineCode: string | null,
    renewalBuyerActionAt: Date | null = null,
    origin: "auto_renewal" | "manual_renewal" = "auto_renewal",
  ) =>
    isPaymentNeeded({ origin, renewalBuyerActionAt, renewalLastDeclineCode });

  it("is an automatic row waiting on the buyer, or with a decline Pay now fixes", () => {
    expect(needed("authentication_required", RUN)).toBe(true);
    expect(needed("notice_guard", RUN)).toBe(true);
    expect(needed("insufficient_funds")).toBe(true);
    expect(needed("some_new_code")).toBe(true);
    expect(needed("transient_error")).toBe(true);
  });

  it("is never a silent guard, a mismatch, a payment still processing, an untouched row or a manual row", () => {
    for (const code of [
      "auto_renew_off",
      "license_revoked",
      "video_disabled",
      "payouts_not_active",
      "price_change_pending",
      "payment_mismatch",
      "payment_processing",
    ]) {
      expect(needed(code)).toBe(false);
    }
    expect(needed(null)).toBe(false);
    expect(needed("insufficient_funds", RUN, "manual_renewal")).toBe(false);
  });
});

describe("renewalCheckoutExpiresAt (07 D136)", () => {
  const DEADLINE = ENDS;
  const exp = (now: string) =>
    renewalCheckoutExpiresAt(at(now), DEADLINE)?.toISOString() ?? null;

  it("is now + 24 h, or the deadline when sooner", () => {
    expect(exp("2027-11-18T15:00:00Z")).toBe("2027-11-19T15:00:00.000Z");
    expect(exp("2027-11-20T07:30:00Z")).toBe("2027-11-20T15:00:00.000Z");
  });

  it("is none under 30 minutes before the deadline", () => {
    expect(exp("2027-11-20T14:31:00Z")).toBeNull();
    expect(exp("2027-11-20T14:30:00Z")).toBe("2027-11-20T15:00:00.000Z");
  });
});

describe("paymentFailureVariant (05 §8; 07 D136)", () => {
  it.each<[string | null, PaymentFailureVariant]>([
    ["notice_guard", "confirm"],
    ["accepted_after_charge_slot", "confirm"],
    ["card_reconfirm_required", "needs_authentication"],
    ["authentication_required", "needs_authentication"],
    ["needs_authentication", "needs_authentication"],
    ["no_saved_card", "new_card"],
    ["expired_card", "new_card"],
    ["needs_new_card", "new_card"],
    ["insufficient_funds", "soft"],
    ["transient_error", "soft"],
    [null, "soft"],
    ["something_new", "soft"],
  ])("%s → %s", (code, variant) => {
    expect(paymentFailureVariant(code)).toBe(variant);
  });
});

describe("buyerDeclineCode (07 D136)", () => {
  it.each<[Parameters<typeof buyerDeclineCode>[0], string | null, string]>([
    [
      "needs_authentication",
      "authentication_required",
      "authentication_required",
    ],
    ["needs_new_card", "expired_card", "expired_card"],
    ["needs_new_card", "no_saved_card", "no_saved_card"],
    // A soft decline code the issuer advised not to retry, an invalid request's code, none: the class itself.
    ["needs_new_card", "generic_decline", "needs_new_card"],
    ["needs_new_card", "resource_missing", "needs_new_card"],
    ["needs_new_card", "customer_missing", "needs_new_card"],
    ["needs_authentication", "card_declined", "needs_authentication"],
    ["needs_new_card", null, "needs_new_card"],
  ])(
    "%s with %s records %s, which asks what the class does",
    (kind, code, stored) => {
      expect(buyerDeclineCode(kind, code)).toBe(stored);
      expect(paymentFailureVariant(stored)).toBe(paymentFailureVariant(kind));
    },
  );
});
