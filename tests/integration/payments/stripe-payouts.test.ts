import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as setUpPayouts } from "../../../src/app/api/stripe/onboarding/route";
import { db } from "../../../src/db/client";
import { creatorProfile } from "../../../src/db/schema";
import { payoutsStatusForPage } from "../../../src/server/creators/profile";
import { env } from "../../../src/server/env";
import {
  FAKE_ACCOUNT_PREFIX,
  type PaymentsDriver,
} from "../../../src/server/payments/driver";
import { mockNextHeaders, signedInCreator } from "../../helpers/auth";
import { auditsOf } from "../../helpers/connect-flow";
import { insertCreator, randomHex } from "../../helpers/factories";
import { captureLogEvents } from "../../helpers/logs";
import { onboardingRequest } from "../../helpers/payouts";
import {
  offlineStripeDriver,
  type SeenStripeRequest,
  type StripeAnswer,
  stripeError,
  stripeFixture,
} from "../../helpers/stripe-offline";

// Payout setup on the Stripe driver (P24; 02 §5.8, 07 D29, D93, D95, D139; J11.2, J11.3) against the test database,
// with the driver's HTTP answered in process: the requests are what stripe@23 would send to the CAD platform account.
// The fake driver's behavior of the same route is fake-payouts.test.ts's.

const offline = vi.hoisted(() => ({ driver: null as PaymentsDriver | null }));
vi.mock("@/server/payments/registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/payments/registry")>()),
  paymentsDriver: () => {
    if (!offline.driver) throw new Error("no offline Stripe driver installed");
    return offline.driver;
  },
}));
vi.mock("next/headers", () => import("../../helpers/next-headers"));

/** The spike's account (`account-new`, or `account-active-ca` once onboarded) under another id. */
const account = (id: string, fixture = "account-new"): StripeAnswer => ({
  json: { ...stripeFixture(fixture), id },
});

/** Stripe's side of the test: every account create gets a new id, every link a new URL. */
function installStripe(
  overrides: { balanceSettings?: StripeAnswer; onboarded?: boolean } = {},
) {
  // stripe_account_id is unique: each install names its accounts apart from earlier tests'.
  const prefix = `acct_int${randomHex(4)}_`;
  let accounts = 0;
  let links = 0;
  const { driver, seen } = offlineStripeDriver((r) => {
    if (r.method === "POST" && r.path === "/v2/core/accounts") {
      accounts += 1;
      return account(`${prefix}${accounts}`);
    }
    if (r.path === "/v1/balance_settings") {
      return (
        overrides.balanceSettings ?? {
          json: {
            object: "balance_settings",
            payments: { debit_negative_balances: true },
          },
        }
      );
    }
    if (r.path === "/v2/core/account_links") {
      links += 1;
      return {
        json: {
          object: "v2.core.account_link",
          url: `https://connect.stripe.com/setup/e/link${links}`,
        },
      };
    }
    const id = r.path.split("/").at(-1) ?? "";
    return account(id, overrides.onboarded ? "account-active-ca" : undefined);
  }, env.APP_URL);
  offline.driver = driver;
  return { seen, prefix };
}

const posts = (seen: SeenStripeRequest[], path: string) =>
  seen.filter((r) => r.method === "POST" && r.path === path);

async function stored(creatorId: string) {
  const [row] = await db
    .select({
      stripeAccountId: creatorProfile.stripeAccountId,
      debitsEnabledAt: creatorProfile.negativeBalanceDebitsEnabledAt,
    })
    .from(creatorProfile)
    .where(eq(creatorProfile.id, creatorId));
  return row;
}

beforeEach(() => mockNextHeaders(null));
afterEach(() => {
  offline.driver = null;
  vi.restoreAllMocks();
});

describe("GET /api/stripe/onboarding on the Stripe driver", () => {
  it("creates one Canadian individual account for two concurrent presses, allows debits on it only, and gives each a fresh link", async () => {
    const { seen, prefix } = installStripe();
    const { email, creatorId } = await signedInCreator();

    const [first, second] = await Promise.all([
      setUpPayouts(onboardingRequest("same-origin")),
      setUpPayouts(onboardingRequest("same-origin")),
    ]);
    const locations = [first, second].map((r) => {
      expect(r.status).toBe(303);
      return r.headers.get("location");
    });
    expect(
      locations.every((l) =>
        l?.startsWith("https://connect.stripe.com/setup/e/"),
      ),
    ).toBe(true);
    expect(new Set(locations).size).toBe(2);

    const kept = (await stored(creatorId)).stripeAccountId;
    expect([`${prefix}1`, `${prefix}2`]).toContain(kept);
    for (const create of posts(seen, "/v2/core/accounts")) {
      expect(create.headers.get("idempotency-key")).toBe(
        `connect-account:${creatorId}`,
      );
      expect(JSON.parse(create.body)).toMatchObject({
        contact_email: email,
        dashboard: "express",
        identity: { country: "CA", entity_type: "individual" },
        defaults: { currency: "cad" },
        metadata: { creator_profile_id: creatorId },
      });
    }
    // Only the kept account gets the setting. A press that reads the creator after the id is stored but before the
    // debits are stamped retries it as a stored account (07 D139): once or twice, each try under its own key.
    const debits = posts(seen, "/v1/balance_settings");
    expect(debits.length).toBeGreaterThanOrEqual(1);
    expect(debits.length).toBeLessThanOrEqual(2);
    for (const debit of debits) {
      expect(debit.headers.get("stripe-account")).toBe(kept);
      expect(debit.headers.get("idempotency-key")).toMatch(
        new RegExp(`^connect-balance-settings:${kept}:[0-9a-f-]{36}$`),
      );
    }
    expect((await stored(creatorId)).debitsEnabledAt).not.toBeNull();

    // A later press keeps the account and gets yet another link (J11.3).
    const third = await setUpPayouts(onboardingRequest("same-origin"));
    expect(third.headers.get("location")).not.toBe(locations[0]);
    expect(third.headers.get("location")).not.toBe(locations[1]);
    expect((await stored(creatorId)).stripeAccountId).toBe(kept);
  });

  it("still sends the creator to Stripe when Stripe refuses the debit setting, with one flagged audit row (07 D139)", async () => {
    installStripe({
      balanceSettings: stripeError(
        400,
        "invalid_request_error",
        "setting_unavailable",
      ),
    });
    const { creatorId } = await signedInCreator();

    const response = await setUpPayouts(onboardingRequest("same-origin"));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toMatch(
      /^https:\/\/connect\.stripe\.com\//,
    );
    const accountId = (await stored(creatorId)).stripeAccountId;
    expect(
      await auditsOf(creatorId, "connect.negative_balance_debits_failed"),
    ).toEqual([
      {
        data: { accountId, kind: "permanent", code: "setting_unavailable" },
        actorType: "creator",
      },
    ]);
    expect((await stored(creatorId)).debitsEnabledAt).toBeNull();
  });

  it("sends Stripe's return to Settings when returnTo leaves ClipLease", async () => {
    const { seen } = installStripe();
    await signedInCreator();

    await setUpPayouts(
      onboardingRequest("same-origin", "https://evil.example/x"),
    );
    const link = JSON.parse(
      posts(seen, "/v2/core/account_links")[0]?.body ?? "",
    );
    expect(link.use_case.account_onboarding).toEqual({
      refresh_url: `${env.APP_URL}/api/stripe/onboarding`,
      return_url: `${env.APP_URL}/dashboard/settings?payouts=returned`,
    });
  });

  it("answers a creator set up with test payouts with the test-account message, and Stripe hears nothing (P24 Ask 4)", async () => {
    const { seen } = installStripe();
    const { creatorId } = await signedInCreator();
    const fakeAccount = `${FAKE_ACCOUNT_PREFIX}${creatorId}`;
    await db
      .update(creatorProfile)
      .set({ stripeAccountId: fakeAccount })
      .where(eq(creatorProfile.id, creatorId));
    const logged = captureLogEvents("payments.fake_account_on_stripe");

    const response = await setUpPayouts(onboardingRequest("same-origin"));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      `${env.APP_URL}/dashboard/settings?payouts=test_account#payouts`,
    );
    expect(seen).toEqual([]);
    expect(logged().events).toEqual([
      expect.objectContaining({
        event: "payments.fake_account_on_stripe",
        creatorId,
      }),
    ]);
    expect((await stored(creatorId)).stripeAccountId).toBe(fakeAccount);
  });
});

describe("payout status reads on the Stripe driver", () => {
  it("reads Stripe again on the return from setup although the stored status is under 10 minutes old", async () => {
    const { seen } = installStripe({ onboarded: true });
    const creator = await insertCreator({
      stripeAccountId: `acct_returning${randomHex(4)}`,
      payoutsStatus: "restricted",
      payoutsStatusSyncedAt: new Date(Date.now() - 60_000),
      // Debits already on, so the read is the only call (a read retries the setting while it is off).
      negativeBalanceDebitsEnabledAt: new Date(),
    });

    // Without the return, the minute-old status is fresh enough: no Stripe call.
    await expect(payoutsStatusForPage(creator.id)).resolves.toBe("restricted");
    expect(seen).toEqual([]);
    await expect(
      payoutsStatusForPage(creator.id, { returned: true }),
    ).resolves.toBe("active");
    expect(seen.map((r) => `${r.method} ${r.path}`)).toEqual([
      `GET /v2/core/accounts/${creator.stripeAccountId}`,
    ]);
  });

  it("reads a fake-driver account as unavailable without asking Stripe, and flags nothing (P24 Ask 4)", async () => {
    const { seen } = installStripe();
    // Unstamped, as a fresh seed's Maya: the read's debits step runs too.
    const creator = await insertCreator({
      stripeAccountId: `${FAKE_ACCOUNT_PREFIX}${randomHex(8)}`,
      payoutsStatus: "active",
      payoutsStatusSyncedAt: new Date(Date.now() - 60 * 60_000),
    });

    await expect(payoutsStatusForPage(creator.id)).resolves.toBe("unsupported");
    expect(seen).toEqual([]);
    expect(
      await auditsOf(creator.id, "connect.negative_balance_debits_failed"),
    ).toEqual([]);
  });
});
