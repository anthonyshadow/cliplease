import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { formatPostDate } from "../../src/lib/format";
import { RENEWAL_PRICE_NOTICE_DAYS } from "../../src/lib/renewals/constants";
import { DAY_MS, MINUTE_MS } from "../../src/lib/time";
import { creatorLicensePath, myLicensePath } from "../../src/lib/urls";
import { readLatestEmail } from "../helpers/read-latest-email";
import { collectConsoleErrors } from "./helpers/console";
import {
  approveInInbox,
  buyLicense,
  offerExclusive,
  publishDemoVideo,
} from "./helpers/flows";
import { expectNoBareDollar } from "./helpers/layout";
import { pressLocator } from "./helpers/press";
import {
  endsAtOf,
  licenseIdOf,
  runRenewalsCron,
  shiftLicense,
} from "./helpers/renewals";
import { uniqueEmail } from "./helpers/sign-in";
import { cleanCreatedVideos } from "./helpers/videos";

// A creator's new renewal price end to end (P22f; 01 J13.15, J13.17, J13.21; 07 D119, D137; owner answers Q-239,
// Q-240) on chromium-desktop and webkit-iphone, each test with its own creator offering Exclusive at ×3.00 and its own
// opted-in 1-year buyer at CA$5,197.50. The creator opens the chain from Licenses' Details and saves CA$5,250 (the
// buyer then pays CA$5,775.00): with 45 days' notice or more the buyer is told and declines from My licenses; with the
// renewal 20 days away (the dev clock, then the renewals cron's lock) the creator confirms the free extension first.
test.use({ reducedMotion: "reduce" });
test.afterEach(cleanCreatedVideos);

const ONE_YEAR_EXCLUSIVE = {
  use: "paid_social",
  term: "y1",
  territory: "worldwide",
  exclusive: true,
  autoRenew: true,
} as const;

const NEW_TOTAL = "CA$5,775.00";

/** An opted-in chain the creator approved: its license id, its buyer's address and signed-in context. */
async function approvedChain(
  page: Page,
  browser: Parameters<typeof buyLicense>[0],
  email: string,
) {
  const { shareUrl } = await publishDemoVideo(page);
  await offerExclusive(page);
  const bought = await buyLicense(browser, shareUrl, {
    ...ONE_YEAR_EXCLUSIVE,
    email,
  });
  await approveInInbox(page);
  return { licenseId: await licenseIdOf(bought.requestId), bought };
}

/** The creator's page of the chain, through Licenses' Details (05 §6.10 annotation 4). */
async function openDetails(page: Page, licenseId: string) {
  await page.goto("/dashboard/licenses");
  await pressLocator(
    page
      .locator(`main a[href="${creatorLicensePath(licenseId)}"]`)
      .filter({ visible: true }),
  );
  await page.waitForURL(creatorLicensePath(licenseId));
}

/** Types the new price and taps Save renewal price. */
async function saveRenewalPrice(page: Page, dollars: string) {
  const editor = page.locator("[data-renewal-price-editor]");
  await editor.getByLabel("New renewal price").fill(dollars);
  await expect(
    editor.getByText(
      `Buyer pays ${NEW_TOTAL} (incl. CA$525.00 service fee) · You get CA$5,250.00`,
    ),
  ).toBeVisible();
  await pressLocator(
    editor.getByRole("button", { name: "Save renewal price" }),
  );
  return editor;
}

async function buyerLicensePage(context: BrowserContext, licenseId: string) {
  const buyer = context.pages()[0] ?? (await context.newPage());
  await buyer.goto(myLicensePath(licenseId));
  return buyer;
}

test("J13.15, J13.21: a higher price with 45 days' notice reaches the buyer, who declines it from My licenses", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(300_000);
  const email = uniqueEmail(testInfo, "price-notice");
  const { licenseId, bought } = await approvedChain(page, browser, email);
  const renewalDay = formatPostDate(await endsAtOf(licenseId));
  const creatorErrors = collectConsoleErrors(page);

  await openDetails(page, licenseId);
  const main = page.locator("main");
  await expect(main).toContainText(`Auto-renew on · renews ${renewalDay}`);
  await expect(main).toContainText(
    "You get CA$4,725.00 · Buyer pays CA$5,197.50 (incl. CA$472.50 service fee)",
  );
  await expect(main).not.toContainText(email);
  const since = Date.now();
  const editor = await saveRenewalPrice(page, "5250");
  await expect(editor.getByRole("status")).toHaveText(
    `Saved. The buyer pays ${NEW_TOTAL} from their renewal on ${renewalDay}. We've emailed them; they can turn auto-renewal off before then.`,
  );
  await expect(main).toContainText(
    `New price ${NEW_TOTAL} from the renewal on ${renewalDay}.`,
  );
  await expectNoBareDollar(page);
  expect(creatorErrors).toEqual([]);

  const notice = await readLatestEmail({
    to: email,
    template: "renewal-price-proposed",
    since,
  });
  expect(notice.subject).toMatch(
    new RegExp(`^New renewal price for “.+” from ${renewalDay}$`),
  );
  expect(notice.text).toContain("You don't need to do anything.");

  const buyer = await buyerLicensePage(bought.context, licenseId);
  const errors = collectConsoleErrors(buyer);
  const panel = buyer.getByRole("region", { name: "Renewal" });
  await expect(panel).toContainText("New price");
  await expect(panel).toContainText(
    `Your renewal on ${renewalDay} will be charged ${NEW_TOTAL}. You don't need to do anything.`,
  );
  await expect(panel.getByRole("button", { name: /Accept/ })).toHaveCount(0);
  await pressLocator(panel.getByRole("button", { name: "Decline" }));
  const sheet = buyer.getByRole("alertdialog");
  await expect(sheet).toContainText("Decline the new renewal price?");
  await expect(sheet.getByRole("button", { name: "Not now" })).toBeFocused();
  await pressLocator(
    sheet.getByRole("button", { name: "Decline and turn off auto-renewal" }),
  );
  await expect(
    buyer.getByText("New price declined. Auto-renewal is off.").first(),
  ).toBeVisible();
  await expect(panel).toContainText("Auto-renew off");
  await expect(panel).toContainText(
    `You declined the new price, so auto-renewal turned off. You can still renew at ${NEW_TOTAL}.`,
  );
  await expectNoBareDollar(buyer);
  const response = await readLatestEmail({
    to: email,
    template: "renewal-price-response",
    since,
  });
  expect(response.subject).toBe("You declined the new renewal price");
  await buyer.goto("about:blank");
  expect(errors).toEqual([]);

  // The creator's page reads the decline.
  await page.reload();
  await expect(main).toContainText("Auto-renew off");
  await expect(main).toContainText(`The buyer declined ${NEW_TOTAL} on`);
  await bought.context.close();
});

test("J13.17 (Q-240): a higher price 20 days before the renewal extends the term for free once the creator confirms", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  test.setTimeout(300_000);
  if (!baseURL) throw new Error("the cron call needs the config's baseURL");
  const email = uniqueEmail(testInfo, "price-extend");
  const { licenseId, bought } = await approvedChain(page, browser, email);
  shiftLicense(licenseId, "20d");
  await runRenewalsCron(baseURL);
  const renewalDay = formatPostDate(await endsAtOf(licenseId));
  const errors = collectConsoleErrors(page);

  await openDetails(page, licenseId);
  const main = page.locator("main");
  await expect(main).toContainText(
    `The renewal on ${renewalDay} is locked at CA$5,197.50.`,
  );
  const since = Date.now();
  const editor = await saveRenewalPrice(page, "5250");
  const sheet = page.getByRole("alertdialog");
  await expect(sheet).toContainText("Extend this license for free?");
  await expect(sheet).toContainText(
    `The renewal on ${renewalDay} is less than 45 days away.`,
  );
  await pressLocator(sheet.getByRole("button", { name: "Save and extend" }));
  await expect(sheet).toHaveCount(0);
  const newEnd = await endsAtOf(licenseId);
  expect(
    Math.abs(
      newEnd.getTime() - (Date.now() + RENEWAL_PRICE_NOTICE_DAYS * DAY_MS),
    ),
  ).toBeLessThan(10 * MINUTE_MS);
  const newDay = formatPostDate(newEnd);
  await expect(editor.getByRole("status")).toHaveText(
    `Saved. The license now ends on ${newDay} and renews at ${NEW_TOTAL}. We've emailed the buyer.`,
  );
  await expect(main).toContainText(`Auto-renew on · renews ${newDay}`);
  expect(errors).toEqual([]);

  const notice = await readLatestEmail({
    to: email,
    template: "renewal-price-proposed",
    since,
  });
  expect(notice.text).toContain("we've extended your current term to");

  const buyer = await buyerLicensePage(bought.context, licenseId);
  const panel = buyer.getByRole("region", { name: "Renewal" });
  await expect(panel).toContainText(
    `To give you 45 days' notice, we extended your current term to ${newDay} at no charge.`,
  );
  await expect(panel).toContainText(
    `Your renewal on ${newDay} will be charged ${NEW_TOTAL}.`,
  );
  await bought.context.close();
});
