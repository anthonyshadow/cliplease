import { eq, inArray } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../src/db/client";
import { emailLog, user } from "../../src/db/schema";
import { groupCode } from "../../src/emails/sign-in-code";
import {
  recipientHash,
  retryEmailOutbox,
  sendQueuedEmails,
  sendSignInCode,
} from "../../src/server/email/send";
import { ownerEmail } from "../../src/server/env";
import { approvableVideo, waitingRequest } from "../helpers/approval-fixtures";
import { insertCreator } from "../helpers/factories";
import {
  AFTER_FAILED,
  captureLogEvents,
  dropStderr,
  endStderr,
  recordStderr,
} from "../helpers/logs";
import { triedMinutesAgo } from "../helpers/request-outcomes";

// The Resend driver through the outbox (P26; 02 §5.10; owner answers Q-131, Q-286): RESEND_API_KEY is set for this file
// and Resend's client is stubbed (no network). EMAIL_FROM keeps its default, the test sender onboarding@resend.dev, so
// only ownerEmail() (.env.test's first ADMIN_EMAILS address) may get mail.

type ResendAnswer = { name: string; statusCode: number | null } | "ok";
const resend = vi.hoisted(() => ({
  /** Answers for the next sends, in order; a send past them succeeds. */
  answers: [] as ResendAnswer[],
  sends: [] as { to: string; subject: string; text: string; key?: string }[],
}));
vi.mock("resend", () => ({
  Resend: class {
    emails = {
      async send(
        payload: { to: string; subject: string; text: string },
        options?: { idempotencyKey?: string },
      ) {
        resend.sends.push({
          to: payload.to,
          subject: payload.subject,
          text: payload.text,
          key: options?.idempotencyKey,
        });
        const answer = resend.answers.shift() ?? "ok";
        return answer === "ok"
          ? {
              data: { id: `resend-msg-${resend.sends.length}` },
              error: null,
              headers: null,
            }
          : {
              data: null,
              error: { ...answer, message: `refused ${payload.to}` },
              headers: null,
            };
      },
    };
  },
}));
vi.mock("@/server/env", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/server/env")>();
  return { ...real, env: { ...real.env, RESEND_API_KEY: "re_int_test" } };
});

const OWNER = ownerEmail() ?? "";
/** A sign-in code, and as the email prints it: no log line or email_log row may hold either (07 D47). */
const CODE = "482913";
const CODE_SHOWN = groupCode(CODE);

beforeEach(() => {
  resend.answers = [];
  resend.sends = [];
  recordStderr(AFTER_FAILED);
});
afterEach(() => {
  try {
    endStderr();
  } finally {
    dropStderr();
  }
});

/** A request waiting on its creator (a fresh one, not the owner) whose buyer is the owner, with its queued email ids. */
async function waitingForOwner() {
  const creator = await insertCreator();
  const { row, result } = await waitingRequest(
    await approvableVideo(creator.id),
    { buyerEmail: OWNER },
  );
  const [creatorUser] = await db
    .select({ email: user.email })
    .from(user)
    .where(eq(user.id, creator.userId));
  return {
    row,
    creatorEmail: creatorUser?.email ?? "",
    ids: result.effects.map((e) => e.emailLogId),
  };
}

const rowsOf = (ids: string[]) =>
  db
    .select()
    .from(emailLog)
    .where(inArray(emailLog.id, ids))
    .orderBy(emailLog.template);

const outcomes = async (ids: string[]) =>
  (await rowsOf(ids)).map((r) => [r.template, r.status, r.attempts, r.error]);

/** The rows as last tried `minutes` (and a second) ago. */
const triedAgo = (ids: string[], minutes: number) =>
  db
    .update(emailLog)
    .set({ updatedAt: triedMinutesAgo(minutes) })
    .where(inArray(emailLog.id, ids));

/** `text` (what was logged, or the stored rows) holds none of `secrets`. */
function expectWithout(text: string, ...secrets: string[]) {
  for (const secret of secrets) expect(text).not.toContain(secret);
}

/** No log line or email_log row holds a buyer link, a license link or the sign-in code (07 D47; 02 §9.9). */
async function expectNothingSecret(written: string, ids: string[]) {
  const stored = JSON.stringify(await rowsOf(ids));
  for (const text of [written, stored]) {
    expectWithout(text, "?t=", "/l/", CODE, CODE_SHOWN);
  }
}

describe("the outbox through Resend (P26)", () => {
  it("retries a transient failure on the same key once its minute is up, and records Resend's id", async () => {
    const { row, ids } = await waitingForOwner();
    expect((await rowsOf(ids)).map((r) => r.provider)).toEqual([
      "resend",
      "resend",
    ]);
    resend.answers = [{ name: "application_error", statusCode: null }];
    const read = captureLogEvents("email.send_failed");
    await sendQueuedEmails(ids);
    expect(await outcomes(ids)).toEqual([
      ["request-new", "failed", 3, "recipient_not_allowed"],
      ["request-received", "failed", 1, "transient:application_error"],
    ]);
    await retryEmailOutbox({ limit: 100 });
    expect(resend.sends).toHaveLength(1);
    await triedAgo(ids, 1);
    await retryEmailOutbox({ limit: 100 });
    const { written } = read();
    expect(await outcomes(ids)).toEqual([
      ["request-new", "failed", 3, "recipient_not_allowed"],
      ["request-received", "sent", 2, null],
    ]);
    const received = (await rowsOf(ids))[1];
    expect(received).toMatchObject({
      provider: "resend",
      providerMessageId: "resend-msg-2",
      sentAt: expect.any(Date),
    });
    expect(resend.sends.map((s) => [s.to, s.key])).toEqual([
      [OWNER, `request-received/${row.id}`],
      [OWNER, `request-received/${row.id}`],
    ]);
    await expectNothingSecret(written, ids);
  });

  it("never sends to an address the test sender can't reach: failed recipient_not_allowed, never retried, logged without it", async () => {
    const { creatorEmail, ids } = await waitingForOwner();
    const read = captureLogEvents("email.skipped");
    await sendQueuedEmails(ids);
    await triedAgo(ids, 10);
    await retryEmailOutbox({ limit: 100 });
    const { written, events } = read();
    expect(await outcomes(ids)).toEqual([
      ["request-new", "failed", 3, "recipient_not_allowed"],
      ["request-received", "sent", 1, null],
    ]);
    expect(resend.sends.map((s) => s.to)).toEqual([OWNER]);
    expect(events).toEqual([
      expect.objectContaining({
        template: "request-new",
        recipientHash: recipientHash(creatorEmail),
        reason: "recipient_not_allowed",
      }),
    ]);
    expectWithout(written, creatorEmail);
    await expectNothingSecret(written, ids);
  });

  it("takes Resend's own refusal as final: not_allowed, never retried", async () => {
    const { ids } = await waitingForOwner();
    resend.answers = [{ name: "validation_error", statusCode: 403 }];
    const read = captureLogEvents("email.send_failed");
    await sendQueuedEmails(ids);
    await triedAgo(ids, 10);
    await retryEmailOutbox({ limit: 100 });
    const { written } = read();
    expect(await outcomes(ids)).toEqual([
      ["request-new", "failed", 3, "recipient_not_allowed"],
      ["request-received", "failed", 3, "not_allowed:validation_error"],
    ]);
    expect(resend.sends).toHaveLength(1);
    expectWithout(written, OWNER, "refused");
  });
});

describe("sign-in codes through Resend (P26; 07 D47)", () => {
  it("sends the owner's code with a subject that holds no code", async () => {
    await sendSignInCode(OWNER, CODE);
    expect(resend.sends).toEqual([
      expect.objectContaining({
        to: OWNER,
        subject: "Your ClipLease sign-in code",
        key: undefined,
      }),
    ]);
    expect(resend.sends[0]?.text).toContain(CODE_SHOWN);
  });

  it("skips an address the test sender can't reach, logging neither it nor the code", async () => {
    const buyer = "buyer+test@example.com";
    const read = captureLogEvents("email.skipped");
    await sendSignInCode(buyer, CODE);
    const { written, events } = read();
    expect(resend.sends).toEqual([]);
    expect(events).toEqual([
      expect.objectContaining({
        template: "sign-in-code",
        recipientHash: recipientHash(buyer),
        reason: "recipient_not_allowed",
      }),
    ]);
    expectWithout(written, buyer, CODE, CODE_SHOWN);
  });

  it("logs a failed send by its code, never the address or the code, and still fails", async () => {
    resend.answers = [{ name: "rate_limit_exceeded", statusCode: 429 }];
    const read = captureLogEvents("email.send_failed");
    await expect(sendSignInCode(OWNER, CODE)).rejects.toMatchObject({
      code: "rate_limited:rate_limit_exceeded",
    });
    const { written, events } = read();
    expect(events).toEqual([
      expect.objectContaining({
        template: "sign-in-code",
        error: "rate_limited:rate_limit_exceeded",
      }),
    ]);
    expectWithout(written, OWNER, CODE, CODE_SHOWN);
  });
});
