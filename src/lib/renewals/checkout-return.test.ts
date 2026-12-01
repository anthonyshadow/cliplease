import { describe, expect, it } from "vitest";
import { renewalCheckoutReturn } from "./checkout-return";

describe("renewalCheckoutReturn", () => {
  it("reads Stripe's session id and the cancel marker", () => {
    const fake = "cs_fake_5f0c1d2e-3a4b-4c5d-8e6f-7a8b9c0d1e2f_r2";
    expect(renewalCheckoutReturn({ session_id: fake })).toEqual({
      sessionId: fake,
      canceled: false,
    });
    expect(
      renewalCheckoutReturn({ session_id: "cs_test_a1B2c3D4e5" }).sessionId,
    ).toBe("cs_test_a1B2c3D4e5");
    expect(renewalCheckoutReturn({ checkout: "canceled" })).toEqual({
      sessionId: null,
      canceled: true,
    });
  });

  it("ignores a repeated, malformed or unexpected value", () => {
    expect(
      renewalCheckoutReturn({
        session_id: ["cs_a", "cs_b"],
        checkout: "done",
      }),
    ).toEqual({ sessionId: null, canceled: false });
    expect(
      renewalCheckoutReturn({ session_id: "pi_123" }).sessionId,
    ).toBeNull();
    expect(
      renewalCheckoutReturn({ session_id: "cs_x'><script>" }).sessionId,
    ).toBeNull();
    expect(renewalCheckoutReturn({})).toEqual({
      sessionId: null,
      canceled: false,
    });
  });
});
