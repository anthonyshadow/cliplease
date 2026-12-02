import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startCheckout } from "../../src/app/(public)/u/[handle]/[slug]/actions";
import { db } from "../../src/db/client";
import {
  licenseRequest,
  renewalConsent,
  renewalPlan,
} from "../../src/db/schema";
import type { LicenseRequest, Video } from "../../src/db/schema/types";
import { REQUEST_EMAIL_COPY } from "../../src/emails/request-copy";
import { computeEndsAt } from "../../src/lib/licensing/ends-at";
import { RENEWAL_TERMS_VERSION } from "../../src/lib/renewals/constants";
import { buildRenewalConsentLine } from "../../src/lib/renewals/opt-in";
import { estimateRenewalDate } from "../../src/lib/renewals/reservation";
import { MINUTE_MS } from "../../src/lib/time";
import { LAZY, WEBHOOK } from "../../src/server/auth/actor";
import type { SessionUser } from "../../src/server/auth/session";
import { appHost, env } from "../../src/server/env";
import { approveLicenseRequest } from "../../src/server/licensing/approve";
import {
  type CheckoutContext,
  createLicenseRequest,
  declineLicenseRequest,
  expireLicenseRequest,
  markAuthorized,
} from "../../src/server/licensing/requests";
import {
  claimPaymentAction,
  reconcileFromStripe,
} from "../../src/server/licensing/state-machine";
import { saveRateCard } from "../../src/server/pricing/rate-card";
import { adminSetVideoDisabled } from "../../src/server/videos/admin";
import { formOf } from "../helpers/actions";
import { flushAfter, queueAfter, runQueuedAfter } from "../helpers/after";
import {
  approvingCreatorWithVideo,
  overdue,
} from "../helpers/approval-fixtures";
import { mockNextHeaders, signInWithOtp, userByEmail } from "../helpers/auth";
import { DEMO_REQUEST } from "../helpers/checkout-fixtures";
import { auditsOf } from "../helpers/connect-flow";
import { expectDbError, PG_ERROR } from "../helpers/db";
import {
  insertLicense,
  insertLicenseRequest,
  insertUser,
  newAdmin,
  randomHex,
  requestRow,
} from "../helpers/factories";
import { AFTER_FAILED, recordStderr } from "../helpers/logs";
import { BARE_DOLLAR } from "../helpers/money";
import { cardWith } from "../helpers/rate-card-fixtures";
import { readLatestEmail } from "../helpers/read-latest-email";
import {
  authorize,
  checkoutInput,
  EXCLUSIVE,
  offeringVideo,
  REQUEST_CTX,
  requested,
} from "../helpers/request-flow";
import { onlyLicense } from "../helpers/request-outcomes";
import type { ScriptedPayments } from "../helpers/scripted-payments";
import {
  finishScriptedTest,
  installScriptedPayments,
} from "../helpers/scripted-suite";

// P22c (07 D114, D115, D133, D134, D142; 03 T1, T2, T5; I36, I41): the auto-renewal opt-in from T1's session check and
// consent row, through T2's saved-card asserts and T5's plan with auto-renewal on, to the card detached after every
// ending without a license. The payments driver is the scripted double over the fake (its saved card:
// `cus_fake_<id>`, `pm_fake_<id>`, Visa 4242 12/2030); after() runs at once. Each case has its own creator and video.

vi.mock("@/server/payments/registry", async (importOriginal) =>
  (await import("../helpers/scripted-suite")).scriptedRegistry(
    await importOriginal<typeof import("@/server/payments/registry")>(),
  ),
);
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (await import("../helpers/after")).runAfter,
}));
// The startCheckout action's session, and the admin Disable's refresh().
vi.mock("next/headers", () => import("../helpers/next-headers"));
vi.mock("next/cache", () => ({ refresh: vi.fn() }));

let scripted: ScriptedPayments;
beforeEach(() => {
  scripted = installScriptedPayments();
  mockNextHeaders(null);
  recordStderr(AFTER_FAILED);
});
afterEach(finishScriptedTest);

type Owner = Awaited<ReturnType<typeof offeringVideo>>;

/** The exclusive totals at ×3.00 on the CA$150 rate card (P22b's worked plans). */
const EXCLUSIVE_TOTAL = { d30: 259875, m6: 389813, y1: 519750 } as const;
const SHOWN = {
  shownLicensePriceCents: 472_500,
  shownPlatformFeeCents: 47_250,
  shownAmountTotalCents: 519_750,
} as const;
const APP_HOST = appHost();
const DOESNT_RENEW = REQUEST_EMAIL_COPY.doesntRenewAutomatically;

/** A buyer's account and the checkout context of their signed-in browser (the action reads it, 04 §9.36). */
async function signedInBuyer(email = `buyer-${randomHex(4)}@example.com`) {
  const row = await insertUser({ email: email.toLowerCase() });
  const sessionUser: SessionUser = {
    id: row.id,
    email: row.email,
    name: row.name,
    role: "creator",
  };
  const ctx: CheckoutContext = { ...REQUEST_CTX, sessionUser };
  return { email, userId: row.id, ctx };
}

/** T1 with the box ticked and the email confirmed: Exclusive at `termKey` (1 year by default). */
async function optedIn(
  owner: Owner,
  { termKey = "y1" }: { termKey?: keyof typeof EXCLUSIVE_TOTAL } = {},
) {
  const buyer = await signedInBuyer();
  const row = await requested(
    owner.live.id,
    {
      ...EXCLUSIVE,
      termKey,
      expectedTotalCents: EXCLUSIVE_TOTAL[termKey],
      autoRenew: true,
      buyerEmail: buyer.email,
    },
    buyer.ctx,
  );
  return { row, buyer };
}

/** optedIn, then T2 as the webhook brings it: the request waits with its card saved. */
async function waitingOptedIn(owner: Owner) {
  const { row, buyer } = await optedIn(owner);
  return { row: await authorize(row.id), buyer };
}

const consentsOf = (requestId: string) =>
  db
    .select()
    .from(renewalConsent)
    .where(eq(renewalConsent.licenseRequestId, requestId));

const consentsBy = (userId: string) =>
  db.select().from(renewalConsent).where(eq(renewalConsent.userId, userId));

const requestsOn = (videoId: string) =>
  db.select().from(licenseRequest).where(eq(licenseRequest.videoId, videoId));

const planStartedBy = async (requestId: string) => {
  const plans = await db
    .select()
    .from(renewalPlan)
    .where(eq(renewalPlan.firstLicenseRequestId, requestId));
  expect(plans).toHaveLength(1);
  return plans[0] as (typeof plans)[number];
};

/** The detach the card's request gets: once, under its own key, after its ending committed. */
const detachOf = (requestId: string, status: LicenseRequest["status"]) => ({
  paymentMethodId: `pm_fake_${requestId}`,
  key: `pm-detach:pm_fake_${requestId}`,
  status,
});

describe("T1: only an exclusive request opts in, and only with its buyer's session (07 D114, D133)", () => {
  it.each([
    ["d30", 86625],
    ["y1", 173250],
    ["perpetual", 259875],
  ] as const)(
    "a standard %s request with the box is refused auto_renew_not_allowed, writing nothing",
    async (termKey, total) => {
      const owner = await offeringVideo();
      const buyer = await signedInBuyer();
      const result = await createLicenseRequest(
        checkoutInput(owner.live.id, {
          termKey,
          expectedTotalCents: total,
          autoRenew: true,
          buyerEmail: buyer.email,
        }),
        buyer.ctx,
      );
      expect(result).toEqual({ ok: false, reason: "auto_renew_not_allowed" });
      expect(await requestsOn(owner.live.id)).toEqual([]);
      expect(await consentsBy(buyer.userId)).toEqual([]);
      expect(scripted.log).toEqual([]);
    },
  );

  it.each(["d30", "m6"] as const)(
    "an exclusive %s request with a matching session opts in like 1 year",
    async (termKey) => {
      const owner = await offeringVideo();
      const { row } = await optedIn(owner, { termKey });
      expect(row).toMatchObject({ autoRenewOptIn: true, termKey });
      expect(await consentsOf(row.id)).toHaveLength(1);
    },
  );

  it("no session, or another email's: auth_required, writing nothing", async () => {
    const owner = await offeringVideo();
    const other = await signedInBuyer();
    for (const ctx of [REQUEST_CTX, other.ctx]) {
      const result = await createLicenseRequest(
        checkoutInput(owner.live.id, {
          ...EXCLUSIVE,
          autoRenew: true,
          buyerEmail: `sam-${randomHex(4)}@example.com`,
        }),
        ctx,
      );
      expect(result).toEqual({ ok: false, reason: "auth_required" });
    }
    expect(await requestsOn(owner.live.id)).toEqual([]);
    expect(await consentsBy(other.userId)).toEqual([]);
    expect(scripted.log).toEqual([]);
  });

  it("the typed email matches its session in the stored form: SAM.Lee@Example.com against sam.lee@example.com", async () => {
    const owner = await offeringVideo();
    const local = `sam.lee+${randomHex(4)}`;
    const buyer = await signedInBuyer(`${local}@example.com`);
    const row = await requested(
      owner.live.id,
      {
        ...EXCLUSIVE,
        autoRenew: true,
        buyerEmail: `${local.toUpperCase()}@Example.com`,
      },
      buyer.ctx,
    );
    expect(row).toMatchObject({
      autoRenewOptIn: true,
      buyerEmail: `${local}@example.com`,
    });
  });

  it("a standard row can't be set opted in afterwards (J13.2; license_request_auto_renew_opt_in)", async () => {
    const owner = await offeringVideo();
    const row = await requested(owner.live.id);
    await expectDbError(
      db
        .update(licenseRequest)
        .set({ autoRenewOptIn: true })
        .where(eq(licenseRequest.id, row.id)),
      { code: PG_ERROR.check, constraint: "license_request_auto_renew_opt_in" },
    );
  });
});

describe("T1's consent and Checkout (J13.2; 07 D114, D134, D142)", () => {
  it("writes exactly one auto_renew_on consent with the shown amounts and date, and asks Checkout to save the card", async () => {
    const owner = await offeringVideo();
    const t1 = new Date();
    const { row, buyer } = await optedIn(owner);
    const consents = await consentsOf(row.id);
    expect(consents).toEqual([
      expect.objectContaining({
        kind: "auto_renew_on",
        textVersion: RENEWAL_TERMS_VERSION,
        currency: "cad",
        ...SHOWN,
        userId: buyer.userId,
        ip: REQUEST_CTX.ip,
        userAgent: REQUEST_CTX.userAgent,
        licenseRequestId: row.id,
        renewalPlanId: null,
        renewalPriceProposalId: null,
        stripeCheckoutSessionId: null,
        cardLast4: null,
      }),
    ]);
    const [consent] = consents;
    const estimate = estimateRenewalDate(t1, "y1").getTime();
    const shown = consent?.shownRenewalDate?.getTime() ?? 0;
    expect(Math.abs(shown - estimate)).toBeLessThan(MINUTE_MS);
    const [call] = scripted.callsOf("createCheckout");
    expect(call?.args[0]).toMatchObject({
      saveCardForRenewal: true,
      renewalConsentLine: buildRenewalConsentLine({
        totalCents: 519_750,
        currency: "cad",
        renewalDate: consent?.shownRenewalDate ?? new Date(0),
        termKey: "y1",
        appHost: APP_HOST,
      }),
    });
    expect(
      (call?.args[0] as { renewalConsentLine?: string } | undefined)
        ?.renewalConsentLine,
    ).toMatch(
      new RegExp(
        `^Auto-renewal is on: CA\\$5,197\\.50 every year from \\d{1,2} [A-Z][a-z]{2} \\d{4}\\. Turn it off any time at ${APP_HOST.replace(/\./g, "\\.")}/licenses\\.$`,
      ),
    );
  });

  it("a request that didn't opt in sends false and null, and writes no consent", async () => {
    const owner = await offeringVideo();
    const row = await requested(owner.live.id, EXCLUSIVE);
    expect(row.autoRenewOptIn).toBe(false);
    expect(await consentsOf(row.id)).toEqual([]);
    expect(scripted.callsOf("createCheckout")[0]?.args[0]).toMatchObject({
      saveCardForRenewal: false,
      renewalConsentLine: null,
    });
  });

  it("the same submission twice is one request and one consent; the same submission without the box is already_submitted (07 D31)", async () => {
    const owner = await offeringVideo();
    const buyer = await signedInBuyer();
    const input = checkoutInput(owner.live.id, {
      ...EXCLUSIVE,
      autoRenew: true,
      buyerEmail: buyer.email,
    });
    const first = await createLicenseRequest(input, buyer.ctx);
    const again = await createLicenseRequest(input, buyer.ctx);
    expect(first.ok && again.ok).toBe(true);
    if (!first.ok || !again.ok) throw new Error("refused");
    expect(again.checkoutUrl).toBe(first.checkoutUrl);
    const [row] = await requestsOn(owner.live.id);
    expect(await consentsOf(row?.id ?? "")).toHaveLength(1);
    expect(
      await createLicenseRequest({ ...input, autoRenew: false }, buyer.ctx),
    ).toEqual({ ok: false, reason: "already_submitted" });
  });

  it("the action reads the session only for an opt-in: a signed-in buyer goes to Checkout, a cookieless one is asked to confirm", async () => {
    const owner = await offeringVideo();
    const email = `buyer-${randomHex(4)}@example.com`;
    const form = (autoRenew: boolean) =>
      formOf({
        ...DEMO_REQUEST,
        videoId: owner.live.id,
        territoryCode: "",
        exclusive: "true",
        autoRenew: String(autoRenew),
        buyerEmail: email,
        acceptTerms: "on",
        submissionId: randomUUID(),
        expectedTotalCents: String(EXCLUSIVE.expectedTotalCents),
      });
    expect(await startCheckout(form(true))).toMatchObject({
      ok: false,
      error: { code: "auth_required" },
    });
    mockNextHeaders(await signInWithOtp(email));
    await expect(startCheckout(form(true))).rejects.toMatchObject({
      digest: expect.stringMatching(/^NEXT_REDIRECT;.*\/dev\/fake-checkout\//),
    });
    const account = await userByEmail(email);
    expect(await consentsBy(account?.id ?? "")).toHaveLength(1);
  });
});

describe("T2: the saved card's asserts (J13.2; 07 D32, D115)", () => {
  it("Pay on an opted-in row waits with its Customer stored; a row that didn't opt in stores none", async () => {
    const owner = await offeringVideo();
    const { row } = await waitingOptedIn(owner);
    expect(row.stripeCustomerId).toBe(`cus_fake_${row.id}`);
    const other = await offeringVideo();
    const plain = await authorize(
      (await requested(other.live.id, EXCLUSIVE)).id,
    );
    expect(plain.stripeCustomerId).toBeNull();
  });

  it.each([
    ["setupFutureUsage", { setupFutureUsage: null }, true],
    ["customerId", { customerId: null }, true],
    ["paymentMethodId", { paymentMethodId: null }, false],
  ] as const)(
    "an opted-in authorization without %s is abandoned as amount_mismatch: one cancel, then the card detached when there is one",
    async (field, answer, detached) => {
      const owner = await offeringVideo();
      const { row } = await optedIn(owner);
      scripted.script({ getAuthorization: answer });
      await markAuthorized(row.id, WEBHOOK);
      await flushAfter();
      expect(await requestRow(row.id)).toMatchObject({
        status: "abandoned",
        statusReason: "amount_mismatch",
        stripeCustomerId: null,
      });
      expect(await auditsOf(row.id, "license_request.amount_mismatch")).toEqual(
        [{ data: { fields: [field] }, actorType: "stripe" }],
      );
      expect(scripted.cancels()).toEqual([
        [`pi-cancel:${row.id}:amount_mismatch:1`, "abandoned"],
      ]);
      expect(scripted.detaches()).toEqual(
        detached ? [detachOf(row.id, "abandoned")] : [],
      );
    },
  );

  it("a row that didn't opt in but shows a saved card is abandoned and not detached (Q-224: P25c's open question)", async () => {
    const owner = await offeringVideo();
    const row = await requested(owner.live.id, EXCLUSIVE);
    scripted.script({
      getAuthorization: {
        setupFutureUsage: "off_session",
        customerId: `cus_fake_${row.id}`,
        paymentMethodId: `pm_fake_${row.id}`,
      },
    });
    await markAuthorized(row.id, WEBHOOK);
    await flushAfter();
    expect(await requestRow(row.id)).toMatchObject({
      status: "abandoned",
      statusReason: "amount_mismatch",
    });
    expect(scripted.detaches()).toEqual([]);
  });
});

describe("T5: approval turns auto-renewal on with the saved card (J13.3; 07 D114, D115, D133; I36)", () => {
  /** What the plan holds once an opted-in 1-year request is approved. */
  async function expectEnrolled(row: LicenseRequest, since: number) {
    const plan = await planStartedBy(row.id);
    expect(plan).toMatchObject({
      status: "active",
      autoRenew: true,
      autoRenewOffReason: null,
      autoRenewChangedAt: expect.any(Date),
      stripeCustomerId: `cus_fake_${row.id}`,
      stripePaymentMethodId: `pm_fake_${row.id}`,
      cardBrand: "visa",
      cardLast4: "4242",
      cardExpMonth: 12,
      cardExpYear: 2030,
      renewalLicensePriceCents: 472_500,
      renewalPlatformFeeCents: 47_250,
      renewalAmountTotalCents: 519_750,
    });
    expect(await consentsOf(row.id)).toEqual([
      expect.objectContaining({
        renewalPlanId: plan.id,
        stripeCheckoutSessionId: `cs_fake_${row.id}`,
        cardLast4: "4242",
        ...SHOWN,
      }),
    ]);
    const [consent] = await consentsOf(row.id);
    expect(await auditsOf(plan.id, "renewal_plan.created")).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({ autoRenew: true }),
      }),
    ]);
    expect(await auditsOf(plan.id, "renewal_plan.auto_renew_on")).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({ consentId: consent?.id }),
      }),
    ]);
    await flushAfter();
    const sent = await readLatestEmail({
      to: row.buyerEmail,
      template: "license-approved",
      since,
    });
    expect(sent.text).toContain("Auto-renewal is on.");
    expect(sent.text).toContain(
      "We'll charge your card CA$5,197.50 (license CA$4,725.00 + service fee CA$472.50) on",
    );
    expect(sent.text).toContain("and every year after that");
    expect(sent.text).toContain(
      "We email you 30 days, 7 days and 48 hours before each renewal.",
    );
    expect(sent.text).toContain(
      `${env.APP_URL}/licenses/${(await onlyLicense(row.id)).id}`,
    );
    expect(sent.text).toContain(
      `Renewal terms: ${env.APP_URL}/legal/terms#auto-renewal`,
    );
    expect(sent.text).not.toContain(DOESNT_RENEW);
    expect(sent.text).not.toContain("is locked at");
    expect(sent.text).not.toContain("4242");
    expect(sent.text).not.toMatch(BARE_DOLLAR);
  }

  it("the creator's Approve: the plan on, the card, the consent completed, the audits in order and the enrollment email", async () => {
    const owner = await offeringVideo();
    const { row } = await waitingOptedIn(owner);
    const since = Date.now();
    expect((await approveLicenseRequest(row.id, owner.actor)).ok).toBe(true);
    await expectEnrolled(row, since);
    const plan = await planStartedBy(row.id);
    const [created] = await auditsOf(plan.id, "renewal_plan.created");
    const [on] = await auditsOf(plan.id, "renewal_plan.auto_renew_on");
    expect(created && on).toBeTruthy();
    expect(scripted.detaches()).toEqual([]);
  });

  it("the same through auto-approve (P19c)", async () => {
    const owner = await approvingCreatorWithVideo({ autoApprove: true });
    await saveRateCard(owner.actor, cardWith(true, 30000));
    const since = Date.now();
    const { row } = await optedIn(owner);
    await markAuthorized(row.id, WEBHOOK);
    await flushAfter();
    expect((await requestRow(row.id)).status).toBe("approved");
    await expectEnrolled(row, since);
  });

  it("the same through reconcileFromStripe: a capture claim whose PaymentIntent succeeded", async () => {
    const owner = await offeringVideo();
    const { row } = await waitingOptedIn(owner);
    const since = Date.now();
    const claim = await claimPaymentAction(row.id, "capture");
    if (!claim || "conflict" in claim) throw new Error("not claimed");
    await scripted.movePi(`pi_fake_${row.id}`, "succeeded");
    expect(await reconcileFromStripe(row.id)).toBe("finished");
    await expectEnrolled(row, since);
  });

  it("a saved-card read that fails after the capture leaves the finish to reconcile, which ends with the same plan", async () => {
    const owner = await offeringVideo();
    const { row } = await waitingOptedIn(owner);
    const since = Date.now();
    scripted.authorizations(new Error("connection lost"));
    await approveLicenseRequest(row.id, owner.actor);
    expect((await requestRow(row.id)).status).toBe("approved");
    await expectEnrolled(row, since);
  });

  it("an opted-in 30-day exclusive: auto-renewal on, every 30 days and the lock line in its email", async () => {
    const owner = await offeringVideo();
    const { row } = await optedIn(owner, { termKey: "d30" });
    await authorize(row.id);
    const since = Date.now();
    expect((await approveLicenseRequest(row.id, owner.actor)).ok).toBe(true);
    expect(await planStartedBy(row.id)).toMatchObject({
      autoRenew: true,
      renewalAmountTotalCents: 259_875,
    });
    await flushAfter();
    const sent = await readLatestEmail({
      to: row.buyerEmail,
      template: "license-approved",
      since,
    });
    expect(sent.text).toContain("and every 30 days after that");
    expect(sent.text).toContain(
      "We email you 7 days and 48 hours before each renewal.",
    );
    expect(sent.text).toMatch(
      // The UTC date joins the time when the buyer's local day differs (formatEmailDateTime): evenings in the Americas.
      /Your renewal price for .+ \((?:[A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2}, )?\d{2}:\d{2} UTC\) is locked at CA\$2,598\.75\./,
    );
  });

  it("an exclusive that didn't opt in: auto-renewal off, no card, and the doesn't-renew line", async () => {
    const owner = await offeringVideo();
    const row = await authorize(
      (
        await requested(owner.live.id, {
          ...EXCLUSIVE,
          buyerEmail: `buyer-${randomHex(4)}@example.com`,
        })
      ).id,
    );
    const since = Date.now();
    await approveLicenseRequest(row.id, owner.actor);
    expect(await planStartedBy(row.id)).toMatchObject({
      autoRenew: false,
      stripePaymentMethodId: null,
      cardLast4: null,
    });
    await flushAfter();
    const sent = await readLatestEmail({
      to: row.buyerEmail,
      template: "license-approved",
      since,
    });
    expect(sent.text).toContain(DOESNT_RENEW);
    expect(sent.text).not.toContain("Auto-renewal is on.");
  });
});

/** A standard license running on `live` from now, inserted directly: it takes the video from any exclusive request. */
async function runningStandardLicense(live: Pick<Video, "id" | "creatorId">) {
  const startsAt = new Date();
  const request = await insertLicenseRequest(live, { status: "approved" });
  return insertLicense(request, {
    exclusive: false,
    startsAt,
    endsAt: computeEndsAt(startsAt, "y1"),
  });
}

/** Each ending with no license (03 T3, T7–T10, T14) of an opted-in request waiting on `owner`'s video. */
const ENDINGS: readonly [
  string,
  LicenseRequest["status"],
  (owner: Owner, row: LicenseRequest) => Promise<unknown>,
][] = [
  [
    "the creator's decline",
    "declined",
    (owner, row) => declineLicenseRequest(row.id, owner.actor),
  ],
  [
    "an exclusive conflict at Approve",
    "declined",
    async (owner, row) => {
      await runningStandardLicense(owner.live);
      return approveLicenseRequest(row.id, owner.actor);
    },
  ],
  [
    "the admin's Disable (video_disabled)",
    "declined",
    async (owner) =>
      adminSetVideoDisabled(await newAdmin(), {
        disabled: true,
        videoId: owner.live.id,
        reason: "rights_claim",
        note: "ticket-1",
      }),
  ],
  [
    "the expiry past the deadline",
    "expired",
    async (_owner, row) => {
      await overdue(row.id);
      return expireLicenseRequest(row.id, LAZY);
    },
  ],
  [
    "T7's permanent capture error",
    "capture_failed",
    (owner, row) => {
      scripted.next("capture", { kind: "permanent", code: "amount_too_large" });
      return approveLicenseRequest(row.id, owner.actor);
    },
  ],
  [
    "reconcileFromStripe finding the PaymentIntent canceled during the capture",
    "capture_failed",
    async (_owner, row) => {
      const claim = await claimPaymentAction(row.id, "capture");
      if (!claim || "conflict" in claim) throw new Error("not claimed");
      await scripted.movePi(`pi_fake_${row.id}`, "canceled");
      return reconcileFromStripe(row.id);
    },
  ],
];

describe("every ending without a license detaches the saved card, after commit (J13.4; 07 D115; I41)", () => {
  it.each(ENDINGS)(
    "%s: one detach under its key after the cancel, with the row already %s; the consent and the status stay (J13.23)",
    async (_name, status, end) => {
      const owner = await offeringVideo();
      const { row } = await waitingOptedIn(owner);
      const consent = await consentsOf(row.id);
      await end(owner, row);
      await flushAfter();
      const ended = await requestRow(row.id);
      expect(ended.status).toBe(status);
      expect(scripted.detaches()).toEqual([detachOf(row.id, status)]);
      const methods = scripted.log.map((call) => call.method);
      expect(methods.lastIndexOf("cancel")).toBeLessThan(
        methods.indexOf("detachPaymentMethod"),
      );
      expect(await consentsOf(row.id)).toEqual(consent);
      expect(await requestRow(row.id)).toEqual(ended);
    },
  );

  it("T3's abandon detaches too (an assert that fails after the card was saved)", async () => {
    const owner = await offeringVideo();
    const { row } = await optedIn(owner);
    scripted.script({ getAuthorization: { amountCents: 1 } });
    await markAuthorized(row.id, WEBHOOK);
    await flushAfter();
    expect(scripted.detaches()).toEqual([detachOf(row.id, "abandoned")]);
  });

  it("an approved request detaches nothing, nor does any ending of a request that didn't opt in", async () => {
    const owner = await offeringVideo();
    const { row } = await waitingOptedIn(owner);
    await approveLicenseRequest(row.id, owner.actor);
    const other = await offeringVideo();
    const plain = await authorize(
      (await requested(other.live.id, EXCLUSIVE)).id,
    );
    await declineLicenseRequest(plain.id, other.actor);
    await flushAfter();
    expect(scripted.detaches()).toEqual([]);
  });

  it("a failed detach is audited for the admin, changes no status and throws nothing", async () => {
    const owner = await offeringVideo();
    const { row } = await waitingOptedIn(owner);
    scripted.script({
      detachPaymentMethod: {
        ok: false,
        kind: "permanent",
        code: "resource_missing",
      },
    });
    await declineLicenseRequest(row.id, owner.actor);
    await flushAfter();
    expect(await requestRow(row.id)).toMatchObject({ status: "declined" });
    expect(await auditsOf(row.id, "renewal_plan.pm_detach_failed")).toEqual([
      {
        data: {
          paymentMethodId: `pm_fake_${row.id}`,
          code: "resource_missing",
          source: "renewals",
        },
        actorType: "system",
      },
    ]);
  });

  it("an authorization read that throws is audited the same way, with no card to name", async () => {
    const owner = await offeringVideo();
    const { row } = await waitingOptedIn(owner);
    queueAfter();
    await declineLicenseRequest(row.id, owner.actor);
    scripted.script({ getAuthorization: new Error("connection lost") });
    await runQueuedAfter();
    expect(await requestRow(row.id)).toMatchObject({ status: "declined" });
    expect(scripted.detaches()).toEqual([]);
    expect(await auditsOf(row.id, "renewal_plan.pm_detach_failed")).toEqual([
      {
        data: {
          paymentMethodId: null,
          code: "authorization_read_failed",
          source: "renewals",
        },
        actorType: "system",
      },
    ]);
  });
});
