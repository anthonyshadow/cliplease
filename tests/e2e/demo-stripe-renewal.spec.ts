import { expect, type Page, test } from "@playwright/test";
import { LICENSE_PAGE_COPY } from "../../src/lib/licensing/license-page";
import { REQUEST_STATUS_COPY } from "../../src/lib/licensing/request-status";
import { RENEWAL_COPY } from "../../src/lib/renewals/display";
import { cad } from "../helpers/money";
import { readLatestEmail } from "../helpers/read-latest-email";
import {
  BUYER_PHONE,
  fillLicenseRequest,
  requestButton,
} from "./helpers/buyer";
import {
  approveInInbox,
  offerExclusive,
  publishFromLibrary,
} from "./helpers/flows";
import { expectNoBareDollar } from "./helpers/layout";
import { LIBRARY, TILE_HREF, tileLink, tiles } from "./helpers/library";
import { pressLocator } from "./helpers/press";
import { basePrice, exclusiveSwitch, PRICING } from "./helpers/pricing";
import { ONE_YEAR_EXCLUSIVE, runRenewalsCron } from "./helpers/renewals";
import { signInWithEmail } from "./helpers/sign-in";
import {
  completeThreeDSecure,
  payInStripeCheckout,
  TEST_CARDS,
} from "./helpers/stripe-checkout";
import {
  devClock,
  devRow,
  devRows,
  expectDevServer,
  STRIPE_CREATOR,
  stripe,
  transfersOf,
} from "./helpers/stripe-dev";

// A renewal that needs 3-D Secure, recovered on Stripe test mode (P25d Task 7; 01 J13.12, J13.13; 07 D120, D125,
// D136): local only, tagged @stripe, run by `bun run test:e2e:stripe tests/e2e/demo-stripe-renewal.spec.ts` against the
// dev server on the Stripe driver with the seven-event CAD listener, never by test:e2e or CI. p24creator1 publishes a
// fresh video (an exclusive term blocks its video for the year); a logged-out buyer at 390 × 844 opts in to
// auto-renewal and pays CA$5,197.50 with Stripe's 3184 card, which asks for 3-D Secure every time; the dev clock walks
// the term to its charge slot, the off-session charge needs authentication, and the buyer pays the recovery Checkout
// from the email's link. Stripe's own objects are read back; the dev database only in read-only sessions.

const RUN = Date.now().toString(36);
const BUYER_EMAIL = `p25d-buyer+${RUN}@example.com`;
const LICENSEE = `Stripe renewal e2e ${RUN}`;
const TOTAL_CENTS = 519_750;
const PRICE_CENTS = 472_500;

/** The first Library tile whose post has no video yet (it still links to its Source page): each run uses one. */
async function freshTileIndex(page: Page): Promise<number> {
  await page.goto(LIBRARY);
  await expect(tiles(page)).toHaveCount(24);
  const hrefs = await tileLink(tiles(page)).evaluateAll((links) =>
    links.map((link) => link.getAttribute("href") ?? ""),
  );
  const index = hrefs.findIndex((href) => TILE_HREF.test(href));
  if (index >= 0) return index;
  throw new Error(
    "@stripe: every Demo post has a video; reset the dev database",
  );
}

/** The creator offers exclusive licenses, if it doesn't yet. */
async function offeringExclusive(page: Page) {
  await page.goto(PRICING);
  await expect(basePrice(page)).toBeVisible();
  if ((await exclusiveSwitch(page).getAttribute("aria-checked")) !== "true") {
    await offerExclusive(page);
  }
}

type RenewalRow = {
  id: string;
  status: string;
  buyerActionAt: Date | null;
  declineCode: string | null;
  paymentIntentId: string | null;
};

const renewalRowOf = (licenseId: string) =>
  devRow<RenewalRow>(
    `select id, status, renewal_buyer_action_at as "buyerActionAt",
            renewal_last_decline_code as "declineCode", stripe_payment_intent_id as "paymentIntentId"
       from license_request where renews_license_id = $1`,
    [licenseId],
    "renewal row",
  );

const planOf = (licenseId: string) =>
  devRow<{ customerId: string; paymentMethodId: string }>(
    `select p.stripe_customer_id as "customerId", p.stripe_payment_method_id as "paymentMethodId"
       from renewal_plan p join license l on l.renewal_plan_id = p.id where l.id = $1`,
    [licenseId],
    "renewal plan",
  );

/** The renewal row's PaymentIntents on its plan's Customer: each off-session try and the recovery payment. */
const paymentsOf = async (customerId: string, requestId: string) =>
  (
    await stripe().paymentIntents.list({ customer: customerId, limit: 20 })
  ).data.filter((pi) => pi.metadata.license_request_id === requestId);

test("@stripe a renewal that needs 3-D Secure, paid with Pay now on Stripe test mode in CAD (J13.12, J13.13; 07 D120, D136)", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(6 * 60_000);
  if (!baseURL) throw new Error("@stripe: no baseURL");
  await expectDevServer(page);

  const path =
    await test.step("p24creator1 publishes a fresh video with Exclusive offered", async () => {
      await signInWithEmail(page, STRIPE_CREATOR.email, "/dashboard");
      await offeringExclusive(page);
      const { url } = await publishFromLibrary(
        page,
        await freshTileIndex(page),
      );
      return new URL(url).pathname;
    });

  const context = await browser.newContext({ viewport: BUYER_PHONE });
  const buyer = await context.newPage();

  const requestId =
    await test.step("the buyer opts in and pays CA$5,197.50 with 3184, through 3-D Secure; the creator approves", async () => {
      await fillLicenseRequest(buyer, path, {
        ...ONE_YEAR_EXCLUSIVE,
        email: BUYER_EMAIL,
        licensee: LICENSEE,
      });
      await expect(requestButton(buyer)).toHaveAccessibleName(
        LICENSE_PAGE_COPY.request(cad(TOTAL_CENTS)),
      );
      await pressLocator(requestButton(buyer));
      await payInStripeCheckout(buyer, { card: TEST_CARDS.threeDSecure });
      test.info().annotations.push({
        type: "3-D Secure frames",
        description: await completeThreeDSecure(buyer),
      });
      await buyer.waitForURL(
        /\/r\/[0-9a-f-]{36}\?t=[^&]+&session_id=cs_test_/,
        { timeout: 60_000 },
      );
      await expect(buyer.getByRole("heading", { level: 1 })).toHaveText(
        REQUEST_STATUS_COPY.waitingTitle(STRIPE_CREATOR.handle),
      );
      const id = new URL(buyer.url()).pathname.split("/").at(-1) ?? "";
      await approveInInbox(page, LICENSEE);
      return id;
    });

  const { id: licenseId } = await devRow<{ id: string }>(
    "select id from license where license_request_id = $1",
    [requestId],
    "license",
  );
  const shift = (endsIn: string) =>
    devClock("dev-shift-license.ts", [licenseId, "--ends-in", endsIn]);

  const firstCard =
    await test.step("the dev clock walks to the charge slot: the off-session charge needs authentication", async () => {
      shift("44d");
      expect(
        (await runRenewalsCron(baseURL)).renewalsOpened,
      ).toBeGreaterThanOrEqual(1);
      shift("20d");
      await runRenewalsCron(baseURL);
      shift("3h");
      const before = Date.now();
      expect(
        (await runRenewalsCron(baseURL)).chargeFailures,
      ).toBeGreaterThanOrEqual(1);

      const row = await renewalRowOf(licenseId);
      expect(row).toMatchObject({
        status: "renewal_pending",
        declineCode: "authentication_required",
      });
      expect(row.buyerActionAt).not.toBeNull();
      const plan = await planOf(licenseId);
      const tries = await paymentsOf(plan.customerId, row.id);
      expect(tries).toHaveLength(1);
      expect(tries[0]).toMatchObject({
        status: "requires_payment_method",
        capture_method: "automatic",
        metadata: { kind: "auto_renewal" },
      });
      const error = tries[0]?.last_payment_error;
      expect([error?.code, error?.decline_code]).toContain(
        "authentication_required",
      );

      const email = await readLatestEmail({
        to: BUYER_EMAIL,
        template: "renewal-payment-failed",
        since: before,
      });
      expect(email.text).toContain(cad(TOTAL_CENTS));
      expect(email.text).toContain(RENEWAL_COPY.reason.confirmPayment);
      expect(email.text).toContain(RENEWAL_COPY.facts.payBy);
      expect(email.text).toContain(`/licenses/${licenseId}`);
      return plan.paymentMethodId;
    });

  await test.step("the buyer's license: Payment needed and Pay now; paid through 3-D Secure, the new term upcoming", async () => {
    await buyer.goto(`/licenses/${licenseId}`);
    if (new URL(buyer.url()).pathname === "/sign-in") {
      await signInWithEmail(buyer, BUYER_EMAIL, `/licenses/${licenseId}`);
    }
    await expect(
      buyer.getByText(RENEWAL_COPY.pills.payment_needed.label, { exact: true }),
    ).toBeVisible();
    await expect(
      buyer.getByText(/^Your renewal payment didn't go through\. Pay by /),
    ).toBeVisible();
    const payNow = buyer.getByRole("button", {
      name: RENEWAL_COPY.payNow.label(cad(TOTAL_CENTS)),
    });
    await expect(payNow).toBeVisible();
    await expectNoBareDollar(buyer, "body");

    await pressLocator(payNow);
    await payInStripeCheckout(buyer, { card: TEST_CARDS.threeDSecure });
    await completeThreeDSecure(buyer);
    await buyer.waitForURL(
      new RegExp(`/licenses/${licenseId}\\?session_id=cs_test_`),
      { timeout: 60_000 },
    );
    await expect(
      buyer.getByText(/^Renewal paid\. Your new term starts on /),
    ).toBeVisible({ timeout: 30_000 });
    await expect(buyer.getByText("Upcoming", { exact: true })).toBeVisible();
    await expectNoBareDollar(buyer, "body");
  });

  await test.step("Stripe: the CAD recovery payment, one CA$4,725.00 transfer from its charge, the old card detached", async () => {
    const sessionId = new URL(buyer.url()).searchParams.get("session_id") ?? "";
    await context.close();
    const [row, plan, session] = await Promise.all([
      renewalRowOf(licenseId),
      planOf(licenseId),
      stripe().checkout.sessions.retrieve(sessionId, {
        expand: ["payment_intent"],
      }),
    ]);
    expect(session).toMatchObject({
      mode: "payment",
      currency: "cad",
      amount_total: TOTAL_CENTS,
      customer: plan.customerId,
    });
    const pi = session.payment_intent;
    if (typeof pi !== "object" || !pi) throw new Error("@stripe: no payment");
    expect(pi).toMatchObject({
      status: "succeeded",
      amount_received: TOTAL_CENTS,
      capture_method: "automatic",
      setup_future_usage: "off_session",
      application_fee_amount: null,
      transfer_data: null,
      on_behalf_of: null,
      transfer_group: `license-request:${row.id}`,
    });
    const { accountId } = await devRow<{ accountId: string }>(
      'select stripe_account_id as "accountId" from creator_profile where handle = $1',
      [STRIPE_CREATOR.handle],
      "creator",
    );
    await expect
      .poll(async () => (await transfersOf(row.id)).length, {
        timeout: 30_000,
      })
      .toBe(1);
    const [transfer] = await transfersOf(row.id);
    expect(transfer).toMatchObject({
      amount: PRICE_CENTS,
      currency: "cad",
      destination: accountId,
      source_transaction: pi.latest_charge,
    });
    await expect
      .poll(
        async () =>
          (await stripe().paymentMethods.retrieve(firstCard)).customer,
        { timeout: 30_000 },
      )
      .toBeNull();
    expect(plan.paymentMethodId).toBe(pi.payment_method);

    expect(row).toMatchObject({ status: "approved", paymentIntentId: pi.id });
    const [renewed] = await devRows<{ startsAt: Date }>(
      `select starts_at as "startsAt" from license where license_request_id = $1`,
      [row.id],
    );
    const { endsAt } = await devRow<{ endsAt: Date }>(
      `select ends_at as "endsAt" from license where id = $1`,
      [licenseId],
      "first term",
    );
    expect(renewed?.startsAt).toEqual(endsAt);
    await expect
      .poll(
        async () =>
          devRows(
            `select kind, currency, status, amount_cents as "amountCents", stripe_object_id as "objectId"
               from money_movement where license_request_id = $1`,
            [row.id],
          ),
        { timeout: 30_000 },
      )
      .toEqual([
        {
          kind: "creator_transfer",
          currency: "cad",
          status: "succeeded",
          amountCents: PRICE_CENTS,
          objectId: transfer?.id,
        },
      ]);
    await readLatestEmail({
      to: BUYER_EMAIL,
      template: "renewal-succeeded",
      since: Date.now() - 10 * 60_000,
    });
    await runRenewalsCron(baseURL);
    expect(await paymentsOf(plan.customerId, row.id)).toHaveLength(2);
  });

  await test.step("the creator's History: Renewed · You get CA$4,725.00", async () => {
    await page.goto("/dashboard?view=history");
    const renewedRow = page
      .locator("[data-inbox-row]")
      .filter({ has: page.locator("[data-licensee]", { hasText: LICENSEE }) })
      .filter({ hasText: "Renewed" });
    await expect(renewedRow.first()).toContainText(cad(PRICE_CENTS));
    await expectNoBareDollar(page, "body");
  });
});
