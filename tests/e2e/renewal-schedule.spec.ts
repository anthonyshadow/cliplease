import { expect, test } from "@playwright/test";
import { formatPostDate } from "../../src/lib/format";
import { myLicensePath, myLicensesPath } from "../../src/lib/urls";
import { readLatestEmail } from "../helpers/read-latest-email";
import { availabilityNotice, BUYER_PHONE, radio } from "./helpers/buyer";
import { collectConsoleErrors } from "./helpers/console";
import {
  approveInInbox,
  buyLicense,
  licenseVideo,
  offerExclusive,
  publishDemoVideo,
} from "./helpers/flows";
import { expectNoBareDollar } from "./helpers/layout";
import {
  endsAtOf,
  licenseIdOf,
  RENEWALS_CRON_PATH,
  renewalRecordsOf,
  runRenewalsCron,
  shiftLicense,
} from "./helpers/renewals";
import { signInWithEmail, uniqueEmail } from "./helpers/sign-in";
import { cleanCreatedVideos } from "./helpers/videos";

// The renewal schedule end to end (P22d; 01 J13.8, J13.9, J13.24; 07 D124, D133–D135; owner answers Q-226–Q-228) on
// chromium-desktop and webkit-iphone, each test with its own creator offering Exclusive at ×3.00 and its own buyer. The
// dev clock moves the term on the test database; the renewals cron is called through the worker's fetch (the bearer
// never lands in a trace). The cron's counts are global (the other project runs this spec at the same time, and may run
// this chain's steps first), so the spec asserts its four keys and reads this chain's own rows; [int] proves the zeros.
test.use({ reducedMotion: "reduce" });
test.afterEach(cleanCreatedVideos);

const ONE_YEAR_EXCLUSIVE = {
  use: "paid_social",
  term: "y1",
  territory: "worldwide",
  exclusive: true,
} as const;
const BREAKDOWN = "CA$5,197.50 (license CA$4,725.00 + service fee CA$472.50)";

test("J13.8, J13.9, J13.24: an opted-in 1-year chain locks at 45 days, shows the lock on My licenses, and gets d30 through the page, d7 and h48 through the cron", async ({
  page,
  browser,
  request,
  baseURL,
}, testInfo) => {
  test.setTimeout(300_000);
  if (!baseURL) throw new Error("the cron call needs the config's baseURL");
  const { shareUrl } = await publishDemoVideo(page);
  await offerExclusive(page);
  const email = uniqueEmail(testInfo, "renewer");
  const bought = await buyLicense(browser, shareUrl, {
    ...ONE_YEAR_EXCLUSIVE,
    autoRenew: true,
    email,
  });
  await approveInInbox(page);
  const licenseId = await licenseIdOf(bought.requestId);
  // The buyer, signed in by the inline code: off /r before its refresh, then My licenses' row names the license.
  const buyer = bought.context.pages()[0] ?? (await bought.context.newPage());
  const errors = collectConsoleErrors(buyer);
  await buyer.goto(myLicensesPath);
  await expect(
    buyer.locator(`main a[href="${myLicensePath(licenseId)}"]`),
  ).toHaveCount(1);

  // 46 days before the end: nothing to lock. The route refuses a call without the bearer.
  shiftLicense(licenseId, "46d");
  expect((await request.get(RENEWALS_CRON_PATH)).status()).toBe(401);
  await runRenewalsCron(baseURL);
  expect((await renewalRecordsOf(licenseId)).renewalRows).toBe(0);

  // 44 days: the price locks, renewal-locked goes out; a second run adds nothing.
  const lockedSince = Date.now();
  shiftLicense(licenseId, "44d");
  await runRenewalsCron(baseURL);
  const day = formatPostDate(await endsAtOf(licenseId));
  const locked = await readLatestEmail({
    to: email,
    template: "renewal-locked",
    since: lockedSince,
  });
  expect(locked.subject).toBe(
    `Your renewal price is locked: CA$5,197.50 on ${day}`,
  );
  expect(locked.text).toContain("Auto-renewal");
  expect(locked.text).toContain("On");
  expect(locked.text).toContain(BREAKDOWN);
  expect(locked.text).toContain(myLicensePath(licenseId));
  await runRenewalsCron(baseURL);
  expect(await renewalRecordsOf(licenseId)).toMatchObject({
    renewalRows: 1,
    lockedEmails: 1,
  });

  // My licenses: the detail page and the row read the locked price and the renewal date (Q-227).
  const lockLine = `Price locked: CA$5,197.50, renews on ${day}.`;
  await buyer.goto(myLicensePath(licenseId));
  await expect(
    buyer.getByText(`Renews automatically on ${day} for CA$5,197.50.`, {
      exact: true,
    }),
  ).toBeVisible();
  await expect(buyer.getByText(lockLine, { exact: true })).toBeVisible();
  await expectNoBareDollar(buyer);
  await buyer.goto(myLicensesPath);
  await expect(
    buyer.locator("main").getByText(lockLine, { exact: true }),
  ).toBeVisible();

  // 30 days: the page alone runs the chain's steps after it answers, and d30 goes out ("renews automatically").
  const d30Since = Date.now();
  shiftLicense(licenseId, "30d");
  await buyer.goto(myLicensePath(licenseId));
  const renewsOn = `Your license renews on ${formatPostDate(await endsAtOf(licenseId))}`;
  const d30 = await readLatestEmail({
    to: email,
    template: "renewal-reminder",
    since: d30Since,
  });
  expect(d30.subject).toBe(renewsOn);
  expect(d30.text).toContain("We'll charge your Visa •••• 4242.");
  expect((await renewalRecordsOf(licenseId)).reminderKeys).toEqual([
    `renewal-reminder/${licenseId}/d30`,
  ]);

  // 8 days → d7, 2 days → h48, each through the cron.
  for (const [endsIn, slot] of [
    ["8d", "d7"],
    ["2d", "h48"],
  ] as const) {
    const since = Date.now();
    shiftLicense(licenseId, endsIn);
    await runRenewalsCron(baseURL);
    const reminder = await readLatestEmail({
      to: email,
      template: "renewal-reminder",
      since,
    });
    expect(reminder.subject).toBe(
      `Your license renews on ${formatPostDate(await endsAtOf(licenseId))}`,
    );
    expect((await renewalRecordsOf(licenseId)).reminderKeys).toContain(
      `renewal-reminder/${licenseId}/${slot}`,
    );
  }
  expect((await renewalRecordsOf(licenseId)).reminderKeys).toHaveLength(3);
  await buyer.goto("about:blank");
  expect(errors).toEqual([]);
  await bought.context.close();
});

test("J13.19, OQ-47: a chain whose auto-renewal was never on gets the renew-manually reminder, then simply ends, and Exclusive opens again", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  test.setTimeout(300_000);
  if (!baseURL) throw new Error("the cron call needs the config's baseURL");
  const { shareUrl } = await publishDemoVideo(page);
  await offerExclusive(page);
  const { requestId, email } = await licenseVideo(page, browser, shareUrl, {
    ...ONE_YEAR_EXCLUSIVE,
    email: uniqueEmail(testInfo, "manual"),
  });
  const licenseId = await licenseIdOf(requestId);

  // 29 days: the d30 slot, in the "renew manually" mode with Renew now.
  const since = Date.now();
  shiftLicense(licenseId, "29d");
  await runRenewalsCron(baseURL);
  const manual = await readLatestEmail({
    to: email,
    template: "renewal-reminder",
    since,
  });
  expect(manual.subject).toBe(
    `Your license ends on ${formatPostDate(await endsAtOf(licenseId))}`,
  );
  expect(manual.text).toContain("Auto-renewal is off for");
  expect(manual.text).toContain("Renew now");

  // A day after the end: the chain ends with no reservation; My licenses reads Ended, and the video offers Exclusive.
  shiftLicense(licenseId, "-1d");
  await runRenewalsCron(baseURL);
  const endedOn = `Ended on ${formatPostDate(await endsAtOf(licenseId))}.`;
  const context = await browser.newContext({ baseURL, viewport: BUYER_PHONE });
  const buyer = await context.newPage();
  const errors = collectConsoleErrors(buyer);
  await signInWithEmail(buyer, email, myLicensesPath);
  await buyer.goto(myLicensePath(licenseId));
  await expect(buyer.getByText(endedOn, { exact: true })).toBeVisible();
  await buyer.goto(shareUrl);
  await expect(availabilityNotice(buyer)).toHaveCount(0);
  await expect(radio(buyer, "exclusive", "true")).toHaveCount(1);
  await expectNoBareDollar(buyer);
  expect(errors).toEqual([]);
  await context.close();
});
