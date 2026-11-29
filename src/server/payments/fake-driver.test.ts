import { describe, expect, it } from "vitest";
import { createFakeDriver } from "./fake-driver";

// The fake's creator transfer (07 D35, D75): stateless, `tr_fake_` + the request id whatever the key, and nothing read or
// written (the caller records it on the money_movement row; findTransfers reads it back, in [int]). Its refund and
// reversal (07 D76, D86) check the request's account first (07 D95), so only what they refuse before any query is unit
// tested here; revoke-refund's [int] covers their answers and what getAuthorization and findTransfers derive from rows.

const REQUEST = "6f4c8d7e-1a2b-4c3d-8e9f-0a1b2c3d4e5f";
const fake = createFakeDriver({
  currency: "cad",
  appUrl: "http://localhost:3000",
});

const transferTo = (requestId: string, idempotencyKey: string) =>
  fake.createTransfer({
    requestId,
    chargeId: `ch_fake_${requestId}`,
    destinationAccountId: "acct_fake_x",
    amountCents: 157500,
    idempotencyKey,
  });

describe("fake createTransfer (07 D35, D75)", () => {
  it("answers tr_fake_<requestId> under any key", async () => {
    for (const key of [`transfer:${REQUEST}:1`, `transfer:${REQUEST}:2`]) {
      await expect(transferTo(REQUEST, key)).resolves.toEqual({
        ok: true,
        transferId: `tr_fake_${REQUEST}`,
      });
    }
  });

  it("refuses an id that isn't a request's, before anything else", async () => {
    await expect(transferTo("r1", "transfer:r1:1")).rejects.toThrow(
      "not a request id",
    );
  });
});

describe("fake refund and reverseTransfer (07 D76, D86, D95)", () => {
  const OTHER = "0b8f4c1e-6a2d-4e8b-9f3a-5c7d1e2f3a4b";

  it("refuses a PaymentIntent that isn't the request's, before reading anything", async () => {
    for (const paymentIntentId of [
      `pi_fake_${OTHER}`,
      "pi_1",
      `cs_fake_${REQUEST}`,
    ]) {
      await expect(
        fake.refund({
          requestId: REQUEST,
          paymentIntentId,
          idempotencyKey: `refund:${REQUEST}:1`,
        }),
      ).rejects.toThrow(/not the request's PaymentIntent|unknown pi_fake id/);
    }
  });

  it("refuses a reversal for an id that isn't a request's, before reading anything", async () => {
    await expect(
      fake.reverseTransfer({
        requestId: "r1",
        transferId: "tr_fake_r1",
        idempotencyKey: "transfer-reversal:r1:1",
      }),
    ).rejects.toThrow("not a request id");
  });
});

describe("the fake's saved card (07 D115; P22c)", () => {
  it("is the opt-in's: cus_fake_ and pm_fake_ + the request, off-session, a Visa ending 4242 that expires 12/2030", async () => {
    const { savedCardOf } = await import("./fake-card");
    expect(
      savedCardOf({ id: REQUEST, origin: "checkout", autoRenewOptIn: true }),
    ).toEqual({
      customerId: `cus_fake_${REQUEST}`,
      paymentMethodId: `pm_fake_${REQUEST}`,
      setupFutureUsage: "off_session",
      card: { brand: "visa", last4: "4242", expMonth: 12, expYear: 2030 },
    });
  });

  it.each([
    { origin: "checkout", autoRenewOptIn: false },
    { origin: "auto_renewal", autoRenewOptIn: true },
  ] as const)(
    "is none for $origin with opt-in $autoRenewOptIn",
    async (row) => {
      const { NO_SAVED_CARD, savedCardOf } = await import("./fake-card");
      expect(savedCardOf({ id: REQUEST, ...row })).toEqual(NO_SAVED_CARD);
    },
  );

  it("detaches a pm_fake_ card (twice is fine), and refuses any other id", async () => {
    const pm = `pm_fake_${REQUEST}`;
    await expect(
      fake.detachPaymentMethod(pm, `pm-detach:${pm}`),
    ).resolves.toEqual({
      ok: true,
    });
    await expect(
      fake.detachPaymentMethod(pm, `pm-detach:${pm}`),
    ).resolves.toEqual({
      ok: true,
    });
    await expect(fake.detachPaymentMethod("pm_real", "k")).rejects.toThrow(
      "unknown pm_fake id",
    );
  });

  it("refuses an opt-in without its consent line, and a line without the opt-in", async () => {
    const input = {
      currency: "cad" as const,
      requestId: REQUEST,
      buyerToken: "t".repeat(43),
      buyerEmail: "sam@dailylaughs.com",
      licensePriceCents: 472500,
      platformFeeCents: 47250,
      licenseLabel: "x",
      checkoutExpiresAt: new Date(),
    };
    await expect(
      fake.createCheckout({
        ...input,
        saveCardForRenewal: true,
        renewalConsentLine: null,
      }),
    ).rejects.toThrow("consent line");
    await expect(
      fake.createCheckout({
        ...input,
        saveCardForRenewal: false,
        renewalConsentLine: "x",
      }),
    ).rejects.toThrow("consent line");
  });
});
