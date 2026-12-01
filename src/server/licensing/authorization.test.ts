import { describe, expect, it } from "vitest";
import type { Authorization } from "../payments/driver";
import { transferGroupFor } from "../payments/keys";
import {
  authorizationMismatches,
  renewalPaymentMismatches,
} from "./authorization";

const row = {
  id: "7f6b5a3e-2d1c-4b0a-9e8f-1a2b3c4d5e6f",
  amountTotalCents: 173250,
  currency: "cad",
  autoRenewOptIn: false,
} as const;

const held: Authorization = {
  paymentIntentId: `pi_fake_${row.id}`,
  status: "requires_capture",
  amountCents: 173250,
  currency: "cad",
  applicationFeeCents: null,
  destination: null,
  transferGroup: transferGroupFor(row.id),
  onBehalfOf: null,
  chargeId: `ch_fake_${row.id}`,
  riskLevel: "normal",
  amountRefundedCents: 0,
  refundId: null,
  captureMethod: "manual",
  metadataRequestId: row.id,
  authorizedAt: new Date("2026-10-27T10:00:00Z"),
  captureBefore: new Date("2026-11-03T10:00:00Z"),
  requestId: row.id,
  customerId: null,
  paymentMethodId: null,
  setupFutureUsage: null,
  card: null,
};

describe("authorizationMismatches (07 D32, D74, D95)", () => {
  it("passes the request's own hold", () => {
    expect(authorizationMismatches(row, held, "cad")).toEqual([]);
  });

  it.each([
    ["amountCents", { amountCents: 173251 }],
    ["currency", { currency: "usd" }],
    ["captureMethod", { captureMethod: "automatic" as const }],
    ["metadataRequestId", { metadataRequestId: null }],
    ["applicationFeeCents", { applicationFeeCents: 0 }],
    ["destination", { destination: "acct_123" }],
    ["onBehalfOf", { onBehalfOf: "acct_123" }],
    ["transferGroup", { transferGroup: "license-request:other" }],
  ])("names %s alone when only it is wrong", (field, change) => {
    expect(authorizationMismatches(row, { ...held, ...change }, "cad")).toEqual(
      [field],
    );
  });

  it.each(["usd", null])("names a session in %s", (sessionCurrency) => {
    expect(authorizationMismatches(row, held, sessionCurrency)).toEqual([
      "sessionCurrency",
    ]);
  });

  it("names every wrong field", () => {
    expect(
      authorizationMismatches(
        row,
        { ...held, amountCents: 1, destination: "acct_123" },
        "usd",
      ),
    ).toEqual(["amountCents", "sessionCurrency", "destination"]);
  });

  it("needs an opt-in's card saved off-session with its Customer, and no card saved for any other row (07 D115, D125)", () => {
    const optedIn = { ...row, autoRenewOptIn: true };
    const saved = {
      ...held,
      customerId: `cus_fake_${row.id}`,
      paymentMethodId: `pm_fake_${row.id}`,
      setupFutureUsage: "off_session" as const,
      card: { brand: "visa", last4: "4242", expMonth: 12, expYear: 2030 },
    };
    expect(authorizationMismatches(optedIn, saved, "cad")).toEqual([]);
    expect(
      authorizationMismatches(
        optedIn,
        {
          ...saved,
          setupFutureUsage: null,
          customerId: null,
          paymentMethodId: null,
        },
        "cad",
      ),
    ).toEqual(["setupFutureUsage", "customerId", "paymentMethodId"]);
    expect(authorizationMismatches(row, saved, "cad")).toEqual([
      "setupFutureUsage",
    ]);
    expect(authorizationMismatches(row, held, "cad")).toEqual([]);
  });
});

describe("renewalPaymentMismatches (07 D120; owner answer Q-232)", () => {
  const renewal = {
    id: row.id,
    amountTotalCents: 519_750,
    currency: "cad",
    customerId: "cus_fake_x",
  } as const;
  const paid: Authorization = {
    ...held,
    status: "succeeded",
    amountCents: 519_750,
    captureMethod: "automatic",
    captureBefore: null,
    customerId: "cus_fake_x",
  };

  it("passes the renewal's own payment", () => {
    expect(renewalPaymentMismatches(renewal, paid)).toEqual([]);
  });

  it.each<[string, Partial<Authorization>]>([
    ["status", { status: "requires_capture" }],
    ["amountCents", { amountCents: 577_500 }],
    ["currency", { currency: "usd" }],
    ["captureMethod", { captureMethod: "manual" }],
    ["metadataRequestId", { metadataRequestId: "other" }],
    ["transferGroup", { transferGroup: "license-request:other" }],
    ["destination", { destination: "acct_x" }],
    ["applicationFeeCents", { applicationFeeCents: 100 }],
    ["onBehalfOf", { onBehalfOf: "acct_x" }],
    ["customerId", { customerId: "cus_other" }],
  ])("names %s when it is wrong", (field, over) => {
    expect(renewalPaymentMismatches(renewal, { ...paid, ...over })).toEqual([
      field,
    ]);
  });
});
