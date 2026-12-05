import { describe, expect, it } from "vitest";
import { activeEmailProvider, emailDriver } from "./index";

describe("which driver sends (P26; 07 D51)", () => {
  it("is Resend once RESEND_API_KEY is set, else the console driver", () => {
    expect(activeEmailProvider({ RESEND_API_KEY: "re_dev_key" })).toBe(
      "resend",
    );
    expect(activeEmailProvider({ RESEND_API_KEY: undefined })).toBe("console");
    expect(
      emailDriver({ RESEND_API_KEY: "re_dev_key", APP_ENV: "development" })
        .provider,
    ).toBe("resend");
    expect(
      emailDriver({ RESEND_API_KEY: undefined, APP_ENV: "test" }).provider,
    ).toBe("console");
  });

  it("never falls back to the console driver outside development and test", () => {
    for (const appEnv of ["preview", "production"] as const) {
      expect(() =>
        emailDriver({ RESEND_API_KEY: undefined, APP_ENV: appEnv }),
      ).toThrow("development or test");
      expect(
        emailDriver({ RESEND_API_KEY: "re_live_key", APP_ENV: appEnv })
          .provider,
      ).toBe("resend");
    }
  });
});
