import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { formatLicenseDate, formatPostDate } from "../../src/lib/format";
import { DAY_MS } from "../../src/lib/time";
import { myLicensePath, myLicensesPath } from "../../src/lib/urls";
import { readLatestEmail } from "../helpers/read-latest-email";
import { availabilityNotice, BUYER_PHONE } from "./helpers/buyer";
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
  ONE_YEAR_EXCLUSIVE,
  runRenewalsCron,
  shiftLicense,
  walkToChargeSlot,
} from "./helpers/renewals";
import { signInWithEmail, uniqueEmail } from "./helpers/sign-in";
import { cleanCreatedVideos } from "./helpers/videos";

// Turning auto-renewal off, the buyer's own renewal and the 30-day reservation end to end (P22g; 01 J13.18–J13.20; 07
// D121, D122; owner answers OQ-47, Q-241, Q-242) on chromium-desktop and webkit-iphone, each test with its own creator
// offering Exclusive at ×3.00 and its own 1-year buyer at CA$5,197.50. A reservation follows a renewal that failed for
// a reason the buyer didn't choose (here: the network changed the card and nobody paid by the end); turning auto-renewal
// off gives none (OQ-47); Renew now with the box turns it back on. The cron's counts are global (the other project runs
// at the same time), so the spec reads this chain's own pages.
test.use({ reducedMotion: "reduce" });
test.afterEach(cleanCreatedVideos);

/** An approved 1-year exclusive chain: its license id, the share URL, the buyer's signed-in context and page. */
async function approvedChain(
  page: Page,
  browser: Parameters<typeof buyLicense>[0],
  email: string,
  autoRenew: boolean,
) {
  const { shareUrl } = await publishDemoVideo(page);
  await offerExclusive(page);
  const bought = await buyLicense(browser, shareUrl, {
    ...ONE_YEAR_EXCLUSIVE,
    autoRenew,
    email,
  });
  await approveInInbox(page);
  const licenseId = await licenseIdOf(bought.requestId);
  const buyer = bought.context.pages()[0] ?? (await bought.context.newPage());
  return { licenseId, shareUrl, bought, buyer };
}

/** A logged-out visitor on a phone on the license page. */
async function visitor(browser: Parameters<typeof buyLicense>[0], url: string) {
  const context = await browser.newContext({ viewport: BUYER_PHONE });
  const page = await context.newPage();
  await page.goto(url);
  return { context, page };
}

const panelOf = (page: Page) => page.getByRole("region", { name: "Renewal" });

async function closeAll(...contexts: BrowserContext[]) {
  for (const c of contexts) await c.close();
}

test("J13.20: a renewal nobody paid by the end holds the video for 30 days; the buyer renews at payment and it's theirs again", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  test.setTimeout(300_000);
  if (!baseURL) throw new Error("the cron call needs the config's baseURL");
  const email = uniqueEmail(testInfo, "reserved");
  const { licenseId, shareUrl, bought, buyer } = await approvedChain(
    page,
    browser,
    email,
    true,
  );
  // The network moved the saved card to another brand: the renewal needs the buyer, who doesn't pay.
  await walkToChargeSlot(licenseId, baseURL, async () => {
    await buyer.goto(`/dev/fake-card-update/${licenseId}`);
    await buyer.getByRole("button", { name: "Send card update" }).click();
    await expect(buyer.getByText("Card update sent.")).toBeVisible();
  });
  const since = Date.now();
  shiftLicense(licenseId, "-1h");
  await runRenewalsCron(baseURL);
  const holdUntil = formatPostDate(
    new Date((await endsAtOf(licenseId)).getTime() + 30 * DAY_MS),
  );

  // A logged-out visitor: the notice and the licensee's link, no options and no form.
  const other = await visitor(browser, shareUrl);
  const notice = availabilityNotice(other.page);
  await expect(notice).toContainText(
    `This video is reserved for its current licensee until ${holdUntil}.`,
  );
  await expect(
    notice.getByRole("link", {
      name: "Is this your license? Renew it from My licenses.",
    }),
  ).toHaveAttribute("href", myLicensesPath);
  await expect(other.page.getByRole("radio")).toHaveCount(0);
  await expect(other.page.locator("#license-form")).toHaveCount(0);

  // The buyer: My licenses lists the row first, the page holds the reservation and Renew for.
  const errors = collectConsoleErrors(buyer);
  await buyer.goto(myLicensesPath);
  await expect(
    buyer.locator("main").getByRole("listitem").first(),
  ).toContainText(`Reserved for you until ${holdUntil}.`);
  await buyer.goto(myLicensePath(licenseId));
  const panel = panelOf(buyer);
  await expect(panel).toContainText("We're holding this video for you");
  await expect(
    buyer.getByRole("link", { name: /Download original/ }),
  ).toHaveCount(0);
  await expectNoBareDollar(buyer);
  const started = await readLatestEmail({
    to: email,
    template: "renewal-reservation-started",
    since,
  });
  expect(started.subject).toMatch(/^We're holding “.+” for you until /);

  await pressLocator(
    panel.getByRole("button", { name: "Renew for CA$5,197.50" }),
  );
  await buyer.getByRole("button", { name: "Pay CA$5,197.50" }).click();
  await expect(
    buyer
      .locator("main")
      .getByText("Renewal paid. Your new term starts today.", { exact: true }),
  ).toBeVisible();
  await buyer.goto("about:blank");
  expect(errors).toEqual([]);

  await other.page.reload();
  await expect(availabilityNotice(other.page)).toContainText(
    /This video is licensed exclusively until /,
  );
  await closeAll(other.context, bought.context);
});

test("J13.18: turning auto-renewal off needs the warning, keeps the license to its end and gives no reservation", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  test.setTimeout(300_000);
  if (!baseURL) throw new Error("the cron call needs the config's baseURL");
  const email = uniqueEmail(testInfo, "turnoff");
  const { licenseId, shareUrl, bought, buyer } = await approvedChain(
    page,
    browser,
    email,
    true,
  );
  const endDay = formatPostDate(await endsAtOf(licenseId));
  const errors = collectConsoleErrors(buyer);
  await buyer.goto(myLicensePath(licenseId));
  const panel = panelOf(buyer);
  const turnOff = panel.getByRole("button", { name: "Turn off auto-renewal" });
  await pressLocator(turnOff);
  const sheet = buyer.getByRole("alertdialog");
  await expect(sheet).toContainText(
    `Your license stays valid until ${endDay}. After that, @`,
  );
  await expect(sheet).toContainText(
    "Because you're turning it off yourself, we won't hold the video for you after your license ends.",
  );
  await expect(sheet.getByRole("button", { name: "Keep it on" })).toBeFocused();
  await buyer.keyboard.press("Escape");
  await expect(sheet).toHaveCount(0);
  await expect(panel).toContainText(`Renews on ${endDay} · Auto-renewal on`);

  const since = Date.now();
  await pressLocator(turnOff);
  await pressLocator(
    buyer
      .getByRole("alertdialog")
      .getByRole("button", { name: "Turn off auto-renewal" }),
  );
  await expect(
    buyer
      .getByText(
        `Auto-renewal is off. Your license stays valid until ${endDay}.`,
      )
      .first(),
  ).toBeVisible();
  await expect(panel).toContainText(`Ends on ${endDay} · Auto-renewal off`);
  await expect(panel).toContainText(/You turned off auto-renewal on /);
  const changed = await readLatestEmail({
    to: email,
    template: "auto-renew-changed",
    since,
  });
  expect(changed.subject).toBe("Auto-renewal is off");
  await buyer.goto("about:blank");
  expect(errors).toEqual([]);

  // At the end: no reservation, the video is open again.
  shiftLicense(licenseId, "-1h");
  await runRenewalsCron(baseURL);
  const other = await visitor(browser, shareUrl);
  await expect(other.page.locator("#license-form")).toHaveCount(1);
  await closeAll(other.context, bought.context);
});

test("J13.19: with auto-renewal off, Renew now opens at the lock; the box turns auto-renewal back on with the new term", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  test.setTimeout(300_000);
  if (!baseURL) throw new Error("the cron call needs the config's baseURL");
  const email = uniqueEmail(testInfo, "renewnow");
  const { licenseId, bought, buyer } = await approvedChain(
    page,
    browser,
    email,
    false,
  );
  const lockDay = formatPostDate(
    new Date((await endsAtOf(licenseId)).getTime() - 45 * DAY_MS),
  );
  // Without the box nobody signed in at checkout: the buyer signs in with the code.
  await signInWithEmail(buyer, email, myLicensePath(licenseId));
  const panel = panelOf(buyer);
  await expect(panel).toContainText(`You can renew from ${lockDay}.`);
  await expect(panel.getByRole("button", { name: /^Renew now/ })).toHaveCount(
    0,
  );

  shiftLicense(licenseId, "44d");
  await runRenewalsCron(baseURL);
  const errors = collectConsoleErrors(buyer);
  await buyer.reload();
  await expect(panel).toContainText("Renew for another year");
  const box = panel.getByRole("checkbox", {
    name: "Renew automatically every year",
  });
  await expect(box).not.toBeChecked();
  // A checkbox toggles on Space, not Enter (pressLocator's key).
  await box.focus();
  await box.press("Space");
  await expect(box).toBeChecked();
  const since = Date.now();
  const startsOn = formatLicenseDate(await endsAtOf(licenseId));
  await pressLocator(
    panel.getByRole("button", { name: "Renew now · CA$5,197.50" }),
  );
  await buyer.getByRole("button", { name: "Pay CA$5,197.50" }).click();
  await expect(
    buyer
      .locator("main")
      .getByText(`Renewal paid. Your new term starts on ${startsOn}.`, {
        exact: true,
      }),
  ).toBeVisible();
  await expect(panel).toContainText(
    /Renews automatically on .+ for CA\$5,197\.50\./,
  );
  const on = await readLatestEmail({
    to: email,
    template: "auto-renew-changed",
    since,
  });
  expect(on.subject).toBe("Auto-renewal is on");
  await readLatestEmail({ to: email, template: "renewal-succeeded", since });
  await expectNoBareDollar(buyer);
  await buyer.goto("about:blank");
  expect(errors).toEqual([]);
  await bought.context.close();
});
