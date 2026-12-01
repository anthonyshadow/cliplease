import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { formatLicenseDate, formatPostDate } from "../../src/lib/format";
import { myLicensePath, myLicensesPath, verifyPath } from "../../src/lib/urls";
import { readLatestEmail } from "../helpers/read-latest-email";
import { collectConsoleErrors } from "./helpers/console";
import {
  approveInInbox,
  buyLicense,
  offerExclusive,
  publishDemoVideo,
} from "./helpers/flows";
import { expectNoBareDollar } from "./helpers/layout";
import {
  endsAtOf,
  licenseIdOf,
  renewalOf,
  runRenewalsCron,
  shiftLicense,
} from "./helpers/renewals";
import { uniqueEmail } from "./helpers/sign-in";
import { cleanCreatedVideos } from "./helpers/videos";

// The renewal charge end to end (P22e; 01 J13.10–J13.13, J13.22; 07 D117, D120, D134, D136; owner answers Q-230,
// Q-231) on chromium-desktop and webkit-iphone, each test with its own creator offering Exclusive at ×3.00 and its own
// opted-in buyer. The dev clock walks the term 44 days → 20 days → 3 hours before its end, with a renewals cron call
// after each; the cron's counts are global (the other project runs at the same time), so the spec asserts its keys and
// reads this chain's own rows, as renewal-schedule.spec does. [int] proves the counts.
test.use({ reducedMotion: "reduce" });
test.afterEach(cleanCreatedVideos);

const ONE_YEAR_EXCLUSIVE = {
  use: "paid_social",
  term: "y1",
  territory: "worldwide",
  exclusive: true,
  autoRenew: true,
} as const;

/** Lock at 44 days, the d30 reminder at 20 days, then the charge slot with 3 hours left: one cron call after each. */
async function walkToChargeSlot(
  licenseId: string,
  baseURL: string,
  beforeSlot?: () => Promise<void>,
): Promise<void> {
  for (const endsIn of ["44d", "20d"]) {
    shiftLicense(licenseId, endsIn);
    await runRenewalsCron(baseURL);
  }
  await beforeSlot?.();
  shiftLicense(licenseId, "3h");
  await runRenewalsCron(baseURL);
}

/** The buyer's own page in the context buyLicense signed in, off /r before its refresh. */
async function buyerPage(context: BrowserContext) {
  const page = context.pages()[0] ?? (await context.newPage());
  await page.goto(myLicensesPath);
  return page;
}

const historyRow = (page: Page) =>
  page.locator("[data-inbox-row]").filter({ hasText: "Renewed · You get" });

test("J13.10, J13.22: an opted-in 1-year chain is charged on its renewal date, the next term is Upcoming everywhere, and the creator sees it Renewed", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  test.setTimeout(300_000);
  if (!baseURL) throw new Error("the cron call needs the config's baseURL");
  const { shareUrl } = await publishDemoVideo(page);
  await offerExclusive(page);
  const email = uniqueEmail(testInfo, "renewed");
  const bought = await buyLicense(browser, shareUrl, {
    ...ONE_YEAR_EXCLUSIVE,
    email,
  });
  await approveInInbox(page);
  const licenseId = await licenseIdOf(bought.requestId);
  const buyer = await buyerPage(bought.context);
  const errors = collectConsoleErrors(buyer);

  const since = Date.now();
  await walkToChargeSlot(licenseId, baseURL);
  // The other project's cron call may hold this row's claim and finish it a moment later.
  await expect
    .poll(async () => (await renewalOf(licenseId)).status)
    .toBe("approved");
  const renewal = await renewalOf(licenseId);
  expect(renewal.waitsOnBuyer).toBe(false);
  const newCode = renewal.newCode ?? "";
  // A second run charges nothing more: still one renewal, the same term.
  await runRenewalsCron(baseURL);
  expect((await renewalOf(licenseId)).newCode).toBe(newCode);
  const startDay = formatPostDate(await endsAtOf(licenseId));

  // My licenses: both terms; the running one names the next, the new one is Upcoming.
  await buyer.goto(myLicensesPath);
  await expect(
    buyer
      .locator("main")
      .getByText(`Next term ${newCode} starts on ${startDay}.`, {
        exact: true,
      }),
  ).toBeVisible();
  const upcomingRow = buyer.locator(
    `main a[href="${myLicensePath(renewal.newLicenseId ?? "")}"]`,
  );
  await expect(upcomingRow).toContainText("Upcoming");
  await expect(upcomingRow).toContainText(`Starts on ${startDay}`);

  // The receipt and its /l page: Renewed, Starts on, Renewal of; no Download original.
  const receipt = await readLatestEmail({
    to: email,
    template: "renewal-succeeded",
    since,
  });
  expect(receipt.text).toContain("CA$5,197.50");
  const lPath = receipt.html.match(/\/l\/[A-Za-z0-9_-]+/)?.[0];
  if (!lPath) throw new Error("the receipt has no /l link");
  await buyer.goto(lPath);
  await expect(buyer.getByRole("heading", { level: 1 })).toContainText(
    "Renewed.",
  );
  await expect(buyer.getByRole("heading", { level: 1 })).toContainText(
    "Starts on",
  );
  await expect(
    buyer.getByText(/^Renewal of CL-[A-Z0-9]{4}-[A-Z0-9]{4} · paid /),
  ).toBeVisible();
  await expect(
    buyer.getByRole("link", { name: /Download original/ }),
  ).toHaveCount(0);
  await expectNoBareDollar(buyer);

  // The public record of the new term: Upcoming, Starts on, Renewal of, no amount.
  await buyer.goto(verifyPath(newCode));
  await expect(
    buyer.getByRole("heading", { level: 1, name: "Upcoming" }),
  ).toBeVisible();
  await expect(buyer.locator("main")).toContainText("Starts on");
  await expect(buyer.locator("main")).toContainText("Renewal of");
  await expect(buyer.locator("main")).not.toContainText("CA$");
  await buyer.goto("about:blank");
  expect(errors).toEqual([]);

  // The creator: History's Renewed row (Paid out after one reload), and both terms on Licenses.
  await page.goto("/dashboard?view=history");
  await expect(historyRow(page)).toContainText("Renewed · You get CA$4,725.00");
  await page.reload();
  await expect(historyRow(page)).toContainText("Paid out");
  await page.goto("/dashboard/licenses");
  await expect(page.locator("main")).toContainText(newCode);
  await expect(page.locator("main")).toContainText("Upcoming");
  await bought.context.close();
});

test("J13.12, J13.13: a card the network changed needs the buyer; Pay now, Cancel, Pay now again, then Pay renews (owner answer Q-231)", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  test.setTimeout(300_000);
  if (!baseURL) throw new Error("the cron call needs the config's baseURL");
  const { shareUrl } = await publishDemoVideo(page);
  await offerExclusive(page);
  const email = uniqueEmail(testInfo, "paynow");
  const bought = await buyLicense(browser, shareUrl, {
    ...ONE_YEAR_EXCLUSIVE,
    email,
  });
  await approveInInbox(page);
  const licenseId = await licenseIdOf(bought.requestId);
  const buyer = await buyerPage(bought.context);
  const errors = collectConsoleErrors(buyer);

  const since = Date.now();
  await walkToChargeSlot(licenseId, baseURL, async () => {
    // The network moved the saved card to another brand (a dev page; the real webhook path).
    await buyer.goto(`/dev/fake-card-update/${licenseId}`);
    await buyer.getByRole("button", { name: "Send card update" }).click();
    await expect(buyer.getByText("Card update sent.")).toBeVisible();
  });
  await expect
    .poll(async () => (await renewalOf(licenseId)).waitsOnBuyer)
    .toBe(true);
  expect((await renewalOf(licenseId)).status).toBe("renewal_pending");

  const failed = await readLatestEmail({
    to: email,
    template: "renewal-payment-failed",
    since,
  });
  expect(failed.text).toContain("Pay by");
  expect(failed.text).toContain(myLicensePath(licenseId));

  await buyer.goto(myLicensePath(licenseId));
  const panel = buyer.getByRole("region", { name: "Renewal" });
  await expect(panel).toContainText("Payment needed");
  await expect(panel).toContainText(
    /Your renewal payment didn't go through\. Pay by .+ to keep your license\./,
  );
  await expect(panel).toContainText(
    "Your bank asked you to confirm this payment.",
  );
  await expectNoBareDollar(buyer);

  // Pay now → the fake checkout's renewal mode → Cancel: nothing charged, the row stays open.
  const payNow = buyer.getByRole("button", { name: "Pay now · CA$5,197.50" });
  await payNow.click();
  await expect(
    buyer.getByRole("heading", { level: 1, name: /^Renewal · / }),
  ).toBeVisible();
  await expect(buyer.locator("main")).toContainText("CA$5,197.50");
  await expect(buyer.locator("main")).toContainText("Charged now, no hold.");
  await buyer.getByRole("button", { name: "Cancel" }).click();
  await expect(
    buyer.getByText("Checkout not completed. Nothing was charged."),
  ).toBeVisible();

  // Pay now again (the same session), then Pay: back on the license, paid.
  await buyer.getByRole("button", { name: "Pay now · CA$5,197.50" }).click();
  await buyer.getByRole("button", { name: "Pay CA$5,197.50" }).click();
  await expect(buyer).toHaveURL(
    new RegExp(`${myLicensePath(licenseId)}\\?session_id=cs_fake_`),
  );
  const startsOn = formatLicenseDate(await endsAtOf(licenseId));
  await expect(
    buyer
      .locator("main")
      .getByText(`Renewal paid. Your new term starts on ${startsOn}.`, {
        exact: true,
      }),
  ).toBeVisible();
  expect((await renewalOf(licenseId)).status).toBe("approved");
  await runRenewalsCron(baseURL);
  expect((await renewalOf(licenseId)).status).toBe("approved");
  await buyer.goto("about:blank");
  expect(errors).toEqual([]);

  await page.goto("/dashboard?view=history");
  await expect(historyRow(page)).toContainText("Renewed · You get CA$4,725.00");
  await bought.context.close();
});
