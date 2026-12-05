import { describe, expect, it } from "vitest";
import { isRecipientAllowed } from "./recipients";

const TEST_SENDER = "ClipLease <onboarding@resend.dev>";
const OWNER = "owner@example.com";

describe("the Resend test sender's recipients (07 D88; owner answer Q-286)", () => {
  it("lets only the owner, the first admin, get mail from @resend.dev", () => {
    expect(isRecipientAllowed(OWNER, TEST_SENDER, OWNER)).toBe(true);
    expect(isRecipientAllowed(" Owner@Example.com ", TEST_SENDER, OWNER)).toBe(
      true,
    );
    expect(isRecipientAllowed("helper@example.com", TEST_SENDER, OWNER)).toBe(
      false,
    );
    expect(isRecipientAllowed("buyer@example.com", TEST_SENDER, OWNER)).toBe(
      false,
    );
    expect(isRecipientAllowed(OWNER, "onboarding@resend.dev", OWNER)).toBe(
      true,
    );
    expect(
      isRecipientAllowed(
        "buyer@example.com",
        "ClipLease <Onboarding@Resend.dev>",
        OWNER,
      ),
    ).toBe(false);
    expect(isRecipientAllowed(OWNER, TEST_SENDER, null)).toBe(false);
  });

  it("lets everyone get mail from a verified domain, with no code change", () => {
    for (const from of [
      "ClipLease <hello@cliplease.com>",
      "hello@cliplease.com",
      "ClipLease <Hello@ClipLease.com>",
    ]) {
      expect(isRecipientAllowed("buyer@example.com", from, OWNER)).toBe(true);
      expect(isRecipientAllowed("helper@example.com", from, null)).toBe(true);
    }
  });
});
