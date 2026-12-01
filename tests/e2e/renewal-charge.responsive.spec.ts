import { expect, type Locator, test } from "@playwright/test";
import { formatLicenseDate } from "../../src/lib/format";
import { CHECKOUT_COPY } from "../../src/lib/licensing/checkout-copy";
import { RENEWAL_COPY } from "../../src/lib/renewals/display";
import { myLicensePath, myLicensesPath, verifyPath } from "../../src/lib/urls";
import { readLatestEmail } from "../helpers/read-latest-email";
import { collectConsoleErrors } from "./helpers/console";
import {
  approveInInbox,
  buyLicense,
  offerExclusive,
  publishDemoVideo,
} from "./helpers/flows";
import {
  atEveryWidth,
  expectCreatorFrame,
  expectInsideColumn,
  expectNoBareDollar,
  expectNoHorizontalScroll,
  expectReadingColumn,
  expectReadingPage,
  expectTouchTarget,
  TIERS,
} from "./helpers/layout";
import {
  endsAtOf,
  licenseIdOf,
  renewalOf,
  runRenewalsCron,
  shiftLicense,
} from "./helpers/renewals";
import { signInWithEmail, uniqueEmail } from "./helpers/sign-in";
import { cleanCreatedVideos } from "./helpers/videos";

// G.6 for P22e's surfaces (04 §9.11, §9.37, §10.2; 05 §1.6 S04, S05, S14, S22, S28, S31; 07 D145, D146, D149) on all
// four projects: an opted-in chain whose saved card the network changed reaches Payment needed at its charge slot (the
// dev clock and the cron). Its /licenses/[licenseId] with Pay now (full width below md, its own width from md), the fake
// checkout's renewal mode, the canceled Banner, the paid line; then My licenses' two terms with "Next term …", the new
// term's /l and /verify while Upcoming, and the creator's Renewed History row and /dashboard/licenses. Every buyer page
// is one centered 640 px column; nothing scrolls sideways at any width, in light and dark; no console error.
test.use({ reducedMotion: "reduce" });
test.afterEach(cleanCreatedVideos);

/** Pay now's width rule (07 D149): its form's full width below md (the panel's content box), its own width from md. */
async function expectPayNowWidth(button: Locator, width: number) {
  const [b, form] = await Promise.all([
    button.boundingBox(),
    button.locator("xpath=ancestor::form[1]").boundingBox(),
  ]);
  if (!b || !form) throw new Error("Pay now isn't laid out");
  if (width < TIERS.tablet)
    expect(Math.abs(b.width - form.width)).toBeLessThan(1);
  else expect(b.width).toBeLessThan(form.width - 1);
}

test("G.6: Payment needed, Pay now, the renewal Checkout, its return, and the renewed chain fit every tier", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  test.setTimeout(900_000);
  if (!baseURL) throw new Error("the cron call needs the config's baseURL");
  const { shareUrl } = await publishDemoVideo(page);
  await offerExclusive(page);
  const email = uniqueEmail(testInfo, "g6renew");
  const bought = await buyLicense(browser, shareUrl, {
    use: "paid_social",
    term: "y1",
    territory: "worldwide",
    exclusive: true,
    autoRenew: true,
    email,
  });
  await approveInInbox(page);
  await bought.context.close();
  const licenseId = await licenseIdOf(bought.requestId);

  // The buyer, signed in on a fresh context at the project's own viewport.
  const context = await browser.newContext({ baseURL });
  const buyer = await context.newPage();
  const errors = collectConsoleErrors(buyer);
  await signInWithEmail(buyer, email, myLicensesPath);
  for (const endsIn of ["44d", "20d"]) {
    shiftLicense(licenseId, endsIn);
    await runRenewalsCron(baseURL);
  }
  await buyer.goto(`/dev/fake-card-update/${licenseId}`);
  await atEveryWidth(buyer, testInfo, async () => {
    await expectNoHorizontalScroll(buyer);
    await expectReadingColumn(buyer);
  });
  await buyer
    .getByRole("button", { name: CHECKOUT_COPY.cardUpdate.send })
    .click();
  await expect(buyer.getByText(CHECKOUT_COPY.cardUpdate.sent)).toBeVisible();
  shiftLicense(licenseId, "3h");
  await runRenewalsCron(baseURL);
  // The other project's cron call may hold this row's claim and finish it a moment later.
  await expect
    .poll(async () => (await renewalOf(licenseId)).waitsOnBuyer)
    .toBe(true);

  // Payment needed: the panel and Pay now inside the column.
  await buyer.goto(myLicensePath(licenseId));
  const main = buyer.locator("main");
  const panel = main.getByRole("region", { name: RENEWAL_COPY.heading });
  const payNow = panel.getByRole("button", {
    name: RENEWAL_COPY.payNow.label("CA$5,197.50"),
  });
  await expect(payNow).toBeVisible();
  // One primary per state (05 WF-15): Pay now's, so the original's download is secondary.
  await expect(
    main.getByRole("link", { name: /^Download original/ }),
  ).toHaveAttribute("data-variant", "secondary");
  await atEveryWidth(buyer, testInfo, async ({ width }) => {
    await expectReadingPage(buyer, width);
    await expectInsideColumn(panel);
    await expectTouchTarget(payNow);
    await expectPayNowWidth(payNow, width);
    await expectNoBareDollar(buyer);
  });

  // The fake checkout's renewal mode: no NavBar, one reading column.
  await payNow.click();
  await expect(
    buyer.getByRole("heading", { level: 1, name: /^Renewal · / }),
  ).toBeVisible();
  await atEveryWidth(buyer, testInfo, async () => {
    await expectNoHorizontalScroll(buyer);
    await expectReadingColumn(buyer);
  });
  await buyer.getByRole("button", { name: CHECKOUT_COPY.cancel }).click();
  const canceled = main.getByText(RENEWAL_COPY.checkoutReturn.canceled);
  await expect(canceled).toBeVisible();
  await atEveryWidth(buyer, testInfo, async ({ width }) => {
    await expectReadingPage(buyer, width);
    await expectInsideColumn(canceled);
  });

  // Pay: the paid line on the license.
  await panel
    .getByRole("button", { name: RENEWAL_COPY.payNow.label("CA$5,197.50") })
    .click();
  await buyer
    .getByRole("button", { name: CHECKOUT_COPY.pay("CA$5,197.50") })
    .click();
  const paid = main.getByText(
    RENEWAL_COPY.checkoutReturn.paid(
      formatLicenseDate(await endsAtOf(licenseId)),
    ),
    { exact: true },
  );
  await expect(paid).toBeVisible();
  await atEveryWidth(buyer, testInfo, async ({ width }) => {
    await expectReadingPage(buyer, width);
    await expectInsideColumn(paid);
  });
  const { newCode, newLicenseId } = await renewalOf(licenseId);
  if (!newCode || !newLicenseId) throw new Error("no new term");

  // My licenses: both terms, the running one with its Next term line.
  await buyer.goto(myLicensesPath);
  const nextLine = main.getByText(/^Next term CL-.* starts on .*\.$/);
  await expect(nextLine).toBeVisible();
  await atEveryWidth(buyer, testInfo, async ({ width }) => {
    await expectReadingPage(buyer, width);
    await expectInsideColumn(nextLine);
  });

  // The new term's /l (from its receipt) and /verify while Upcoming.
  const receipt = await readLatestEmail({
    to: email,
    template: "renewal-succeeded",
    since: 0,
  });
  const lPath = receipt.html.match(/\/l\/[A-Za-z0-9_-]+/)?.[0];
  if (!lPath) throw new Error("the receipt has no /l link");
  await buyer.goto(lPath);
  const heading = buyer.getByRole("heading", { level: 1 });
  await expect(heading).toContainText("Renewed.");
  await atEveryWidth(buyer, testInfo, async () => {
    await expectNoHorizontalScroll(buyer);
    await expectReadingColumn(buyer);
    await expectInsideColumn(heading);
  });
  await buyer.goto(verifyPath(newCode));
  await expect(
    buyer.getByRole("heading", { level: 1, name: "Upcoming" }),
  ).toBeVisible();
  await atEveryWidth(buyer, testInfo, async () => {
    await expectNoHorizontalScroll(buyer);
    await expectReadingColumn(buyer);
  });
  await buyer.goto("about:blank");
  expect(errors).toEqual([]);
  await context.close();

  // The creator: History's Renewed row and both terms on Licenses.
  const creatorErrors = collectConsoleErrors(page);
  await page.goto("/dashboard?view=history");
  const renewed = page
    .locator("[data-inbox-row]")
    .filter({ hasText: "Renewed · You get CA$4,725.00" });
  await expect(renewed).toBeVisible();
  await atEveryWidth(page, testInfo, async ({ width }) => {
    await expectCreatorFrame(page, width);
    await expectNoBareDollar(page);
  });
  await page.goto("/dashboard/licenses");
  await expect(page.locator("main")).toContainText(newCode);
  await atEveryWidth(page, testInfo, async ({ width }) => {
    await expectCreatorFrame(page, width);
  });
  await page.goto("about:blank");
  expect(creatorErrors).toEqual([]);
});
