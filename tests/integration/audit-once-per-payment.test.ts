import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { writeAuditOncePerPayment } from "../../src/server/audit";
import { WEBHOOK } from "../../src/server/auth/actor";
import { auditsOf } from "../helpers/connect-flow";

// A money flag on Events (07 D25; owner answers Q-232, Q-266) is written once per PaymentIntent, also when two paths
// (a webhook and the buyer's return, or two deliveries) flag the same payment at the same moment.

describe("writeAuditOncePerPayment", () => {
  it("writes one flag for paths that flag one payment at once, and one more for another payment", async () => {
    const entityId = randomUUID();
    const flag = (paymentIntentId: string) =>
      writeAuditOncePerPayment(
        WEBHOOK,
        {
          action: "license_request.money_moved_late",
          entityType: "license_request",
          entityId,
          data: { status: "awaiting_approval" },
        },
        { paymentIntentId, amountCents: 519_750, currency: "cad" },
      );

    await Promise.all(Array.from({ length: 5 }, () => flag("pi_test_once")));
    await flag("pi_test_other");
    const flags = await auditsOf(entityId, "license_request.money_moved_late");
    expect(flags.map((f) => f.data.paymentIntentId).sort()).toEqual([
      "pi_test_once",
      "pi_test_other",
    ]);
    expect(flags[0]?.data).toMatchObject({
      status: "awaiting_approval",
      amountCents: 519_750,
      currency: "cad",
    });
  });
});
