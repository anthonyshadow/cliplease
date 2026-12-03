import { execFileSync } from "node:child_process";
import {
  type Browser,
  type BrowserContext,
  expect,
  type Frame,
  type Page,
  test,
} from "@playwright/test";
import { Client } from "pg";
import Stripe from "stripe";
import { LICENSE_PAGE_COPY } from "../../src/lib/licensing/license-page";
import { PAYOUT_LINE_COPY } from "../../src/lib/licensing/payout-line";
import { REQUEST_STATUS_COPY } from "../../src/lib/licensing/request-status";
import { videoUrl } from "../../src/lib/urls";
import { cad } from "../helpers/money";
import {
  BUYER_PHONE,
  fillLicenseRequest,
  type LicenseChoice,
  requestButton,
} from "./helpers/buyer";
import { accountCard, CONNECTIONS, DEMO_ACCOUNT } from "./helpers/connections";
import { approveInInbox, declineRequest, publishPost } from "./helpers/flows";
import { connectDemo, libraryPostId, POST_01 } from "./helpers/library";
import { pressLocator } from "./helpers/press";
import { signInWithEmail } from "./helpers/sign-in";

// The demo on real Stripe (P25 Task 7; 01 J7–J9, J11.4; 07 D74, D95, D99; spike S6; owner answer Q-264): local only,
// tagged @stripe, run by `bun run test:e2e:stripe` (playwright.stripe.config.ts) against the dev server on the Stripe
// driver with the CAD listener forwarding events, never by test:e2e or CI. The creator is P24's onboarded Canadian test
// creator, p24creator1; it publishes Demo post 01 the first time and reuses that video after. A logged-out buyer at
// 390 × 844 pays in Stripe's hosted Checkout with Stripe's test card, three times: approved (the CAD platform charge
// captured, one transfer of the license price sourced from it), declined and expired (both canceled, nothing received).
// The database checks read the dev database in a read-only session (Q-264's exception to Q-188); the dev clock is the
// app's own script. Nothing secret is printed.

const HANDLE = "p24creator1";
const CREATOR_EMAIL = "p24-creator-1@example.com";

/** Stripe's published test card (S1b), its expiry, CVC and a US ZIP. */
const CARD = {
  number: "4242424242424242",
  expiry: "1234",
  cvc: "123",
  zip: "10001",
};

/** A license choice and the total its Request button shows. */
type PricedChoice = LicenseChoice & { totalCents: number };

/** Paid social ads · 1 year · Worldwide: CA$1,575.00 to the creator, CA$1,732.50 in all (J4.7). */
const DEMO = {
  use: "paid_social",
  term: "y1",
  territory: "worldwide",
  totalCents: 173_250,
} as const satisfies PricedChoice;
const DEMO_PRICE_CENTS = 157_500;

/** Organic social repost · 30 days · One country, United States: CA$165.00. */
const ORGANIC_US = {
  use: "organic_social",
  term: "d30",
  territory: "country",
  country: "US",
  totalCents: 16_500,
} as const satisfies PricedChoice;

/** A licensee this run alone uses, so the creator's Inbox and History hold one row for it. */
const RUN = Date.now().toString(36);
const licensee = (step: string) => `Stripe e2e ${RUN} ${step}`;

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`demo-stripe: ${name} is unset in .env.local`);
  return value;
}

/** The CAD platform account's API (07 D95), on the SDK's pinned version (the driver's, unit-tested). */
const stripe = () => new Stripe(required("STRIPE_SECRET_KEY_CAD"));

/** Rows from the dev database in a read-only session (Q-264): the spec never writes there. */
async function devRows<T extends object>(
  sql: string,
  params: unknown[],
): Promise<T[]> {
  const client = new Client({
    connectionString: required("DATABASE_URL_UNPOOLED"),
  });
  await client.connect();
  try {
    await client.query("set session characteristics as transaction read only");
    return (await client.query<T>(sql, params)).rows;
  } finally {
    await client.end();
  }
}

type StoredRequest = {
  status: string;
  currency: string;
  paymentIntentId: string | null;
  chargeId: string | null;
  accountId: string | null;
};

async function storedRequest(requestId: string): Promise<StoredRequest> {
  const [row] = await devRows<StoredRequest>(
    `select r.status, r.currency, r.stripe_payment_intent_id as "paymentIntentId",
            r.stripe_charge_id as "chargeId", c.stripe_account_id as "accountId"
       from license_request r join creator_profile c on c.id = r.creator_id
      where r.id = $1`,
    [requestId],
  );
  if (!row) throw new Error(`demo-stripe: no request ${requestId}`);
  return row;
}

/** The request's PaymentIntent, from Stripe (never the app's reading of it). */
async function paymentIntentOf(requestId: string) {
  const { paymentIntentId } = await storedRequest(requestId);
  if (!paymentIntentId) throw new Error("demo-stripe: no PaymentIntent");
  return stripe().paymentIntents.retrieve(paymentIntentId);
}

const transfersOf = async (requestId: string) =>
  (
    await stripe().transfers.list({
      transfer_group: `license-request:${requestId}`,
      limit: 10,
    })
  ).data;

/** The dev server is up, on the route P25 added: anything else stops here with what to start. */
async function expectDevServer(page: Page) {
  const response = await page.request
    .post("/api/stripe/webhook/cad", { data: "{}" })
    .catch(() => null);
  if (response?.status() !== 400) {
    throw new Error(
      "demo-stripe: start the dev server with the Stripe driver (`dev-stripe`) and `stripe listen --project-name cliplease-cad --forward-to localhost:3000/api/stripe/webhook/cad` first",
    );
  }
}

/**
 * p24creator1's published video (the first one), else Demo post 01 published now: Demo linked first when it isn't.
 * Returns the link a buyer opens.
 */
async function creatorVideo(page: Page): Promise<string> {
  const [published] = await devRows<{ slug: string }>(
    `select v.slug from video v join creator_profile c on c.id = v.creator_id
      where c.handle = $1 and v.status = 'published' and v.disabled_at is null
      order by v.published_at limit 1`,
    [HANDLE],
  );
  if (published) return videoUrl(HANDLE, published.slug);
  await page.goto(CONNECTIONS);
  if ((await accountCard(page, DEMO_ACCOUNT).count()) === 0) {
    await connectDemo(page);
  }
  const { shareUrl } = await publishPost(
    page,
    await libraryPostId(page, POST_01),
    {},
  );
  return new URL(shareUrl).pathname;
}

/**
 * Checkout's payment form: hosted Checkout draws its card fields in a Stripe Elements frame, not in the page itself
 * (P25's run: `#payment-numberInput` and the rest), so the frame that holds them.
 */
async function paymentForm(page: Page): Promise<Frame> {
  const holds = async (frame: Frame) =>
    (await frame
      .locator("#payment-numberInput")
      .count()
      .catch(() => 0)) > 0;
  let form: Frame | undefined;
  await expect
    .poll(
      async () => {
        for (const frame of page.frames()) {
          if (await holds(frame)) form = frame;
        }
        return form !== undefined;
      },
      { timeout: 30_000 },
    )
    .toBe(true);
  if (!form) throw new Error("demo-stripe: no payment form in Checkout");
  return form;
}

/** Stripe's hosted Checkout, paid with the test card: lands on the buyer's /r with Stripe's session id. */
async function payInCheckout(page: Page): Promise<string> {
  await page.waitForURL(/^https:\/\/checkout\.stripe\.com\//, {
    timeout: 30_000,
  });
  const form = await paymentForm(page);
  const type = (id: string, text: string) =>
    form.locator(id).pressSequentially(text, { delay: 20 });
  await type("#payment-numberInput", CARD.number);
  await type("#payment-expiryInput", CARD.expiry);
  await type("#payment-cvcInput", CARD.cvc);
  await form.locator("#payment-nameInput").fill("Sam Lee");
  // The country first: the ZIP field shows for the United States.
  await form.locator("#payment-countryInput").selectOption("US");
  await type("#payment-postalCodeInput", CARD.zip);
  await form.getByTestId("payment-form-submit-button").click();
  await page.waitForURL(/\/r\/[0-9a-f-]{36}\?t=[^&]+&session_id=cs_test_/, {
    timeout: 60_000,
  });
  return new URL(page.url()).pathname.split("/").at(-1) ?? "";
}

/**
 * A logged-out buyer at 390 × 844 requests `choice` for `licensee` on the video at `path`, sees the CAD line and the
 * total on the button, pays in hosted Checkout and waits on /r for the creator. Returns the request id and the buyer's
 * page and context (the caller closes it).
 */
async function buy(
  browser: Browser,
  path: string,
  { totalCents, ...choice }: PricedChoice,
  licensee: string,
): Promise<{ requestId: string; buyer: Page; context: BrowserContext }> {
  const context = await browser.newContext({ viewport: BUYER_PHONE });
  const buyer = await context.newPage();
  await fillLicenseRequest(buyer, path, {
    ...choice,
    email: `buyer+${RUN}@example.com`,
    licensee,
  });
  await expect(
    buyer.getByText(LICENSE_PAGE_COPY.pricesIn("cad"), { exact: true }),
  ).toBeVisible();
  await expect(requestButton(buyer)).toHaveAccessibleName(
    LICENSE_PAGE_COPY.request(cad(totalCents)),
  );
  await pressLocator(requestButton(buyer));
  const requestId = await payInCheckout(buyer);
  await expect(buyer.getByRole("heading", { level: 1 })).toHaveText(
    REQUEST_STATUS_COPY.waitingTitle(HANDLE),
  );
  return { requestId, buyer, context };
}

/** Stripe's answer for a hold let go before capture (S6): canceled, nothing received, no transfer. */
async function expectReleased(requestId: string) {
  await expect
    .poll(
      async () => {
        const { status, amount_received } = await paymentIntentOf(requestId);
        return { status, amount_received };
      },
      { timeout: 30_000 },
    )
    .toEqual({ status: "canceled", amount_received: 0 });
  expect(await transfersOf(requestId)).toEqual([]);
}

test("@stripe the demo on Stripe test mode in CAD: approved, declined, expired (J7–J9, J11.4, S6)", async ({
  page,
  browser,
}) => {
  test.setTimeout(8 * 60_000);
  await expectDevServer(page);

  const path =
    await test.step("p24creator1 signs in and has a published video", async () => {
      await signInWithEmail(page, CREATOR_EMAIL, "/dashboard");
      return creatorVideo(page);
    });

  await test.step("approved: the CAD charge captured, one CA$1,575.00 transfer from it, Paid out (J11.4)", async () => {
    const name = licensee("approved");
    const { requestId, context } = await buy(browser, path, DEMO, name);
    await context.close();
    await approveInInbox(page, name);

    const pi = await paymentIntentOf(requestId);
    expect(pi).toMatchObject({
      status: "succeeded",
      currency: "cad",
      amount_received: DEMO.totalCents,
      application_fee_amount: null,
      transfer_data: null,
      on_behalf_of: null,
      transfer_group: `license-request:${requestId}`,
    });
    // The transfer runs after the approval's response (07 D75).
    await expect
      .poll(async () => (await transfersOf(requestId)).length, {
        timeout: 60_000,
      })
      .toBe(1);
    const stored = await storedRequest(requestId);
    const [transfer] = await transfersOf(requestId);
    expect(transfer).toMatchObject({
      amount: DEMO_PRICE_CENTS,
      currency: "cad",
      destination: stored.accountId,
      source_transaction: stored.chargeId,
    });
    expect(stored).toMatchObject({ status: "approved", currency: "cad" });
    await expect
      .poll(
        async () =>
          devRows(
            `select kind, currency, status, stripe_object_id as "objectId" from money_movement
              where license_request_id = $1`,
            [requestId],
          ),
        { timeout: 60_000 },
      )
      .toEqual([
        {
          kind: "creator_transfer",
          currency: "cad",
          status: "succeeded",
          objectId: transfer?.id,
        },
      ]);
    const events = await devRows<{ platformCurrency: string }>(
      `select platform_currency as "platformCurrency" from stripe_event where license_request_id = $1`,
      [requestId],
    );
    expect(events.length).toBeGreaterThan(0);
    expect(new Set(events.map((e) => e.platformCurrency))).toEqual(
      new Set(["cad"]),
    );

    await page.goto("/dashboard?view=history");
    const row = page
      .locator("[data-inbox-row]")
      .filter({ has: page.locator("[data-licensee]", { hasText: name }) });
    await expect(row).toHaveCount(1);
    await expect(
      row.getByText(PAYOUT_LINE_COPY.paidOut, { exact: true }),
    ).toBeVisible();
    await page.goto("about:blank");
  });

  await test.step("declined: the hold canceled, nothing received, no transfer (S6)", async () => {
    const { requestId, context } = await buy(
      browser,
      path,
      ORGANIC_US,
      licensee("declined"),
    );
    await context.close();
    await declineRequest(page, requestId);
    await expectReleased(requestId);
    expect((await storedRequest(requestId)).status).toBe("declined");
  });

  await test.step("expired: the dev clock and the cron cancel the hold; /r says No answer in time (S6)", async () => {
    const { requestId, buyer, context } = await buy(
      browser,
      path,
      ORGANIC_US,
      licensee("expired"),
    );
    const statusUrl = buyer.url();
    // The app's dev clock on the dev database (development only), then its cron call with CRON_SECRET.
    const printed = execFileSync(
      "bunx",
      ["tsx", "scripts/dev-expire-request.ts", requestId],
      { env: { ...process.env, NODE_ENV: "development" }, encoding: "utf8" },
    );
    expect(JSON.parse(printed.trim())).toMatchObject({ requestId });
    await expectReleased(requestId);
    expect((await storedRequest(requestId)).status).toBe("expired");
    await buyer.goto(statusUrl);
    await expect(buyer.getByRole("heading", { level: 1 })).toHaveText(
      REQUEST_STATUS_COPY.expiredTitle,
    );
    await context.close();
  });
});
