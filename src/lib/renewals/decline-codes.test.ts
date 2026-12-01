import { describe, expect, it } from "vitest";
import {
  AUTHENTICATION_DECLINE_CODES,
  classifyRenewalDecline,
  NEW_CARD_DECLINE_CODES,
  SOFT_DECLINE_CODES,
} from "./decline-codes";

// 07 D120, D136; research/stripe-renewals.md §2.3.

const of = (
  declineCode: string | null,
  code: string | null = "card_declined",
  adviceCode: string | null = null,
) => classifyRenewalDecline({ code, declineCode, adviceCode });

describe("classifyRenewalDecline", () => {
  it.each([...SOFT_DECLINE_CODES])("%s retries later", (code) => {
    expect(of(code)).toBe("retry_later");
  });

  it.each([...AUTHENTICATION_DECLINE_CODES])(
    "%s needs the buyer to confirm",
    (code) => {
      expect(of(code)).toBe("needs_authentication");
      expect(of(null, code)).toBe("needs_authentication");
    },
  );

  it.each([...NEW_CARD_DECLINE_CODES])("%s needs a new card", (code) => {
    expect(of(code)).toBe("needs_new_card");
  });

  it("covers the revocation and stop-payment codes, and an expired card by its error code", () => {
    expect(of("revocation_of_authorization")).toBe("needs_new_card");
    expect(of("stop_payment_order")).toBe("needs_new_card");
    expect(of(null, "expired_card")).toBe("needs_new_card");
  });

  it("puts authentication first, then the issuer's do_not_try_again advice", () => {
    expect(
      of("authentication_required", "card_declined", "do_not_try_again"),
    ).toBe("needs_authentication");
    expect(of("generic_decline", "card_declined", "do_not_try_again")).toBe(
      "needs_new_card",
    );
  });

  it("retries an unknown code later", () => {
    expect(of("some_new_code")).toBe("retry_later");
    expect(of(null, null)).toBe("retry_later");
  });
});
