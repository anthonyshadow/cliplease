import { describe, expect, it, vi } from "vitest";
import { EmailSendError } from "../errors";
import { RECIPIENT_NOT_ALLOWED } from "../recipients";
import {
  classifyResendError,
  createResendDriver,
  RESEND_SEND_TIMEOUT_MS,
  type ResendEmails,
} from "./resend";

const message = {
  template: "license-approved" as const,
  from: "ClipLease <onboarding@resend.dev>",
  to: "owner@example.com",
  subject: "Approved: your license CL-7K3M-9QXA is ready",
  html: '<a href="https://cliplease.com/l/tok">Get file and license</a>',
  text: "Get file and license: https://cliplease.com/l/tok",
};
const KEY = "license-approved/0b6f3c1e";

/** A stand-in for Resend's `emails.send`, answering `answer`. */
function emailsAnswering(answer: Awaited<ReturnType<ResendEmails["send"]>>) {
  const send = vi.fn<ResendEmails["send"]>(async () => answer);
  return { send };
}

const failed = (name: string, statusCode: number | null, text = "") => ({
  data: null,
  error: {
    name: name as "validation_error",
    statusCode,
    message: text,
  },
  headers: null,
});

describe("the Resend driver (P26; research §7)", () => {
  it("sends the rendered html and text with the row's idempotency key, and returns Resend's id", async () => {
    const emails = emailsAnswering({
      data: { id: "4ef9a417-02e9-4d39-ad75-9611e0fcc33c" },
      error: null,
      headers: null,
    });
    const driver = createResendDriver({ apiKey: "re_unit", emails });
    expect(driver.provider).toBe("resend");
    expect(await driver.send(message, { idempotencyKey: KEY })).toEqual({
      providerMessageId: "4ef9a417-02e9-4d39-ad75-9611e0fcc33c",
    });
    expect(emails.send).toHaveBeenCalledWith(
      {
        from: message.from,
        to: message.to,
        subject: message.subject,
        html: message.html,
        text: message.text,
      },
      { idempotencyKey: KEY },
    );
  });

  it("throws Resend's answer as an EmailSendError carrying its kind and name, never its message", async () => {
    const driver = createResendDriver({
      apiKey: "re_unit",
      emails: emailsAnswering(
        failed(
          "validation_error",
          403,
          "You can only send testing emails to your own email address (owner@example.com).",
        ),
      ),
    });
    const error = await driver
      .send(message, { idempotencyKey: KEY })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EmailSendError);
    expect(error).toMatchObject({
      code: "not_allowed:validation_error",
      final: true,
    });
    expect(String((error as Error).message)).not.toContain("@");
  });

  it("gives up on a send that takes longer than its limit: transient, so the retry sends it on the same key", async () => {
    vi.useFakeTimers();
    try {
      const emails = { send: vi.fn(() => new Promise<never>(() => {})) };
      const driver = createResendDriver({ apiKey: "re_unit", emails });
      const sent = driver.send(message, { idempotencyKey: KEY });
      const outcome = expect(sent).rejects.toMatchObject({
        code: "transient:timeout",
        final: false,
      });
      await vi.advanceTimersByTimeAsync(RESEND_SEND_TIMEOUT_MS);
      await outcome;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the Resend driver's recipients (owner answer Q-286)", () => {
  const driver = (sender: string) =>
    createResendDriver({
      apiKey: "re_unit",
      sender,
      owner: "owner@example.com",
      emails: { send: vi.fn<ResendEmails["send"]>() },
    });

  it("refuses all but the owner from the test sender, and no one from a verified domain", () => {
    const testSender = driver("ClipLease <onboarding@resend.dev>");
    expect(testSender.refuses?.("Owner@Example.com")).toBeNull();
    expect(testSender.refuses?.("buyer@example.com")).toBe(
      RECIPIENT_NOT_ALLOWED,
    );
    expect(
      driver("ClipLease <hello@cliplease.com>").refuses?.("buyer@example.com"),
    ).toBeNull();
  });
});

describe("classifyResendError", () => {
  it.each([
    ["validation_error", 403, "not_allowed"],
    ["rate_limit_exceeded", 429, "rate_limited"],
    ["daily_quota_exceeded", 429, "rate_limited"],
    ["monthly_quota_exceeded", 429, "rate_limited"],
    ["application_error", null, "transient"],
    ["application_error", 502, "transient"],
    ["internal_server_error", 500, "transient"],
    ["concurrent_idempotent_requests", 409, "transient"],
    ["invalid_idempotent_request", 409, "permanent"],
    ["validation_error", 422, "permanent"],
    ["invalid_api_key", 403, "permanent"],
    ["restricted_api_key", 401, "permanent"],
    ["invalid_from_address", 422, "permanent"],
  ] as const)("%s (%s) is %s", (name, statusCode, kind) => {
    expect(classifyResendError({ name, statusCode })).toEqual({
      kind,
      providerCode: name,
    });
  });

  it("records a name that isn't a Resend code as unknown", () => {
    expect(
      classifyResendError({ name: "Bad <owner@example.com>", statusCode: 400 }),
    ).toEqual({ kind: "permanent", providerCode: "unknown" });
  });
});
