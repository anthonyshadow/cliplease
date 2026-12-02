import { expect, type Page, test } from "@playwright/test";
import { APP_NAME } from "../../src/lib/app-name";
import { formatPostDate } from "../../src/lib/format";
import { LICENSE_RECORD_COPY } from "../../src/lib/licensing/license-record";
import { RENEWAL_COPY } from "../../src/lib/renewals/display";
import { signInPath } from "../../src/lib/sign-in";
import {
  creatorLicensePath,
  myLicenseDownloadPath,
  myLicensePath,
  myLicensesPath,
} from "../../src/lib/urls";
import { collectConsoleErrors, visit } from "./helpers/console";
import {
  licenseVideo,
  offerExclusive,
  publishDemoVideo,
  publishFromLibrary,
} from "./helpers/flows";
import {
  atEveryWidth,
  expectInsideColumn,
  expectReadingPage,
  expectSheetForm,
  expectTouchTarget,
  TIERS,
  viewportWidth,
  type WidthCheck,
} from "./helpers/layout";
import {
  ENDS_OFF_LINE,
  forceLicenseExpired,
  forceLicenseRevoked,
  ORGANIC_30_WORLDWIDE,
} from "./helpers/licenses";
import { pressLocator } from "./helpers/press";
import {
  endsAtOf,
  licenseIdOf,
  runRenewalsCron,
  shiftLicense,
} from "./helpers/renewals";
import { requestCode, signInWithEmail, uniqueEmail } from "./helpers/sign-in";
import { cleanCreatedVideos } from "./helpers/videos";

// G.6 for My licenses (P20b; 04 §9.30, §9.37; 05 §1.3, §1.6, §4.9, §4.10, WF-16; 07 D144–D147, D154) on all four
// projects. The buyer sign-in (`next` under /licenses, both steps) and a fresh address's empty /licenses; then a standard
// license and a 1-year exclusive one (a renewal chain, P22b) a creator approved in the Inbox, their buyer signed in on a
// fresh context at the project's own viewport (never buyLicense's 390 × 844 one): /licenses with the chain's Line 4, the
// chain's /licenses/[licenseId] with its Renewal panel, the standard one valid, expired and revoked (forced in the
// test database, Q-188), then the chain ended by the renewals cron a day after its end (P22d, the dev clock). A third
// test (P22d) takes an opted-in chain's page before its price lock, then its row and page with the lock line after the
// cron locked it 44 days before its end (owner answer Q-227), and (P22f) its PriceChangeCard after the creator raised
// the price and confirmed the free extension (owner answers Q-239, Q-240). Each is a reading page on `canvas` (no data-app): <main> keeps the tier's gutter, the page is one
// centered column of at most 640 px, and the buyer NavBar (wordmark, My licenses, the avatar trigger, each a 44 px target)
// is the same at every tier with no TabBar. The creator finds My licenses in the MoreSheet below lg (Tablet included)
// and in the avatar Menu from lg. No page-level sideways scroll at any width, no console error.
test.use({ reducedMotion: "reduce" });
test.afterEach(cleanCreatedVideos);

const MINE = LICENSE_RECORD_COPY.myLicenses;
const BUYER = LICENSE_RECORD_COPY.buyer;
const STATUS = LICENSE_RECORD_COPY.status;

// --canvas (globals.css): buyer pages are not the app's canvas-alt pages (04 §3; 05 §1.3).
const CANVAS = { light: "rgb(255, 255, 255)", dark: "rgb(0, 0, 0)" } as const;

/** A buyer page at `width`: the reading frame on canvas, the 640 px column, the buyer NavBar's three 44 px targets. */
async function expectBuyerPage(page: Page, { width, theme }: WidthCheck) {
  await expectReadingPage(page, width);
  await expect(page.locator("html")).toHaveCSS(
    "background-color",
    CANVAS[theme],
  );
  const banner = page.getByRole("banner");
  for (const control of [
    banner.getByRole("link", { name: APP_NAME, exact: true }),
    banner.getByRole("link", { name: MINE.title, exact: true }),
    banner.getByRole("button", { name: "Account menu" }),
  ]) {
    await expect(control).toBeVisible();
    await expectTouchTarget(control);
  }
}

test("G.6: the buyer sign-in (both steps) and an empty /licenses fit every tier", async ({
  page,
}, testInfo) => {
  test.setTimeout(240_000);
  const errors = await visit(page, signInPath(myLicensesPath));
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    MINE.signIn.heading,
  );
  const line = page.getByText(MINE.signIn.line, { exact: true });
  await atEveryWidth(page, testInfo, async ({ width }) => {
    await expectReadingPage(page, width);
    await expectInsideColumn(line);
  });

  // Step 2 reads the same for every address.
  const email = uniqueEmail(testInfo);
  const code = await requestCode(page, email, myLicensesPath);
  await atEveryWidth(page, testInfo, ({ width }) =>
    expectReadingPage(page, width),
  );
  await page.getByLabel("Code", { exact: true }).fill(code);
  await page.waitForURL((url) => url.pathname === myLicensesPath);

  // A fresh address bought nothing: the empty state stands for the page.
  const empty = page.getByRole("heading", { level: 1 });
  await expect(empty).toHaveText(`${MINE.empty.lead} ${MINE.empty.rest}`);
  await atEveryWidth(page, testInfo, async (at) => {
    await expectBuyerPage(page, at);
    await expectInsideColumn(empty);
  });
  expect(errors).toEqual([]);
});

test("G.6: My licenses and a license's page (valid, expired, revoked) are one centered 640 px column under the buyer NavBar at every tier; the creator's MoreSheet or Menu lists My licenses", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  test.setTimeout(900_000);
  const { shareUrl } = await publishDemoVideo(page);
  const { requestId, code, email } = await licenseVideo(
    page,
    browser,
    shareUrl,
    ORGANIC_30_WORLDWIDE,
  );
  await offerExclusive(page);
  const { url: exclusiveUrl } = await publishFromLibrary(page, 1);
  const chain = await licenseVideo(page, browser, exclusiveUrl, {
    use: "paid_social",
    term: "y1",
    territory: "worldwide",
    exclusive: true,
    email,
    licensee: "Year Exclusive Media",
  });

  // The creator's way to My licenses (WF-16): the MoreSheet below lg, Tablet included; the avatar Menu from lg.
  const creatorErrors = collectConsoleErrors(page);
  await page.goto("/dashboard");
  if (viewportWidth(page) >= TIERS.desktop) {
    await page.getByRole("button", { name: "Account menu" }).click();
    await expect(
      page.getByRole("menuitem", { name: MINE.title }),
    ).toHaveAttribute("href", myLicensesPath);
  } else {
    await pressLocator(
      page
        .locator("[data-tabbar]")
        .getByRole("button", { name: "More", exact: true }),
    );
    const myLicenses = page
      .getByRole("dialog", { name: "More" })
      .getByRole("link", { name: MINE.title, exact: true });
    await expect(myLicenses).toHaveAttribute("href", myLicensesPath);
    await expectTouchTarget(myLicenses);
  }
  await page.keyboard.press("Escape");
  await page.goto("about:blank");
  expect(creatorErrors).toEqual([]);

  // The buyer, signed in on a fresh context at the project's own viewport.
  const context = await browser.newContext({ baseURL });
  const buyer = await context.newPage();
  const errors = collectConsoleErrors(buyer);
  await signInWithEmail(buyer, email, myLicensesPath);
  await expect(buyer).toHaveURL(myLicensesPath);
  const main = buyer.locator("main");
  await expect(main.getByRole("listitem")).toHaveCount(2);
  const row = main.getByRole("listitem").filter({ hasText: code });
  const chainRow = main.getByRole("listitem").filter({ hasText: chain.code });
  const link = row.getByRole("link");
  await expect(link).toHaveAccessibleName(new RegExp(`, ${code}, `));
  const href = (await link.getAttribute("href")) ?? "";
  const licenseId = /^\/licenses\/([0-9a-f-]{36})$/.exec(href)?.[1];
  if (!licenseId) throw new Error(`unexpected row link: ${href}`);
  const statusLine = chainRow.getByText(
    new RegExp(`^${ENDS_OFF_LINE.source}$`),
  );
  await atEveryWidth(buyer, testInfo, async (at) => {
    await expectBuyerPage(buyer, at);
    await expectInsideColumn(row);
    await expectTouchTarget(link);
    // The chain's Line 4 wraps inside the column (07 D134, D145).
    await expectInsideColumn(chainRow);
    await expect(statusLine).toBeVisible();
    await expectInsideColumn(statusLine);
  });

  // The chain's page: the Renewal panel inside the column, between the facts and the files (04 §9.37).
  await pressLocator(chainRow.getByRole("link"));
  await buyer.waitForURL(/\/licenses\/[0-9a-f-]{36}$/);
  const panel = main.getByRole("region", { name: RENEWAL_COPY.heading });
  await expect(
    panel.getByText(RENEWAL_COPY.pills.auto_renew_off.label, { exact: true }),
  ).toBeVisible();
  await atEveryWidth(buyer, testInfo, async (at) => {
    await expectBuyerPage(buyer, at);
    await expectInsideColumn(panel);
  });

  // Valid: the back link, the facts card, both downloads and the verify link's Copy, inside the column.
  const back = main.getByRole("link", { name: MINE.back, exact: true });
  const facts = main.locator("dl").first();
  const original = main.locator(
    `a[href="${myLicenseDownloadPath(licenseId, "original")}"]`,
  );
  const pdf = main.locator(
    `a[href="${myLicenseDownloadPath(licenseId, "pdf")}"]`,
  );
  const copy = main.getByRole("button", { name: "Copy", exact: true });
  const header = main.locator("h1").locator("xpath=..");
  await buyer.goto(myLicensePath(licenseId));
  await expect(header.getByText(STATUS.valid, { exact: true })).toBeVisible();
  await atEveryWidth(buyer, testInfo, async (at) => {
    await expectBuyerPage(buyer, at);
    await expectInsideColumn(facts);
    for (const control of [back, original, pdf, copy]) {
      await expect(control).toBeVisible();
      await expectInsideColumn(control);
      await expectTouchTarget(control);
    }
  });

  // Expired: only the license PDF stays (07 D16).
  await forceLicenseExpired(requestId);
  await buyer.goto(myLicensePath(licenseId));
  await expect(header.getByText(STATUS.expired, { exact: true })).toBeVisible();
  await expect(original).toHaveCount(0);
  await atEveryWidth(buyer, testInfo, async (at) => {
    await expectBuyerPage(buyer, at);
    await expectInsideColumn(facts);
    await expect(pdf).toBeVisible();
    await expectInsideColumn(pdf);
    await expectTouchTarget(pdf);
  });

  // Revoked: why there are no files, instead of both (05 §4.4 callout 12).
  await forceLicenseRevoked(requestId);
  await buyer.goto(myLicensePath(licenseId));
  await expect(header.getByText(STATUS.revoked, { exact: true })).toBeVisible();
  const revoked = main.getByText(BUYER.revoked, { exact: true });
  await expect(main.locator('a[href^="/api/my/"]')).toHaveCount(0);
  await atEveryWidth(buyer, testInfo, async (at) => {
    await expectBuyerPage(buyer, at);
    await expectInsideColumn(facts);
    await expect(revoked).toBeVisible();
    await expectInsideColumn(revoked);
  });

  // The list reads the same state.
  await buyer.goto(myLicensesPath);
  await expect(
    row.getByRole("link", {
      name: new RegExp(`, ${code}, ${STATUS.revoked}$`),
    }),
  ).toBeVisible();

  // The never-on chain a day after its end: the renewals cron ends it (P22d; OQ-47), and its page reads Ended.
  if (!baseURL) throw new Error("the cron call needs the config's baseURL");
  const chainLicenseId = await licenseIdOf(chain.requestId);
  shiftLicense(chainLicenseId, "-1d");
  await runRenewalsCron(baseURL);
  const endedOn = main.getByText(
    `Ended on ${formatPostDate(await endsAtOf(chainLicenseId))}.`,
    { exact: true },
  );
  await buyer.goto(myLicensePath(chainLicenseId));
  await expect(endedOn).toBeVisible();
  await atEveryWidth(buyer, testInfo, async (at) => {
    await expectBuyerPage(buyer, at);
    await expectInsideColumn(panel);
    await expectInsideColumn(endedOn);
  });
  await context.close();
  expect(errors).toEqual([]);
});

test("P22d: an opted-in chain's row and page before and after the price lock, the lock line inside the column at every tier (Q-227)", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  test.setTimeout(600_000);
  if (!baseURL) throw new Error("the cron call needs the config's baseURL");
  const { shareUrl } = await publishDemoVideo(page);
  await offerExclusive(page);
  const { requestId, code, email } = await licenseVideo(
    page,
    browser,
    shareUrl,
    {
      use: "paid_social",
      term: "y1",
      territory: "worldwide",
      exclusive: true,
      autoRenew: true,
      email: uniqueEmail(testInfo, "locked"),
    },
  );
  const licenseId = await licenseIdOf(requestId);

  // Before the lock: auto-renewal on, no lock line.
  const context = await browser.newContext({ baseURL });
  const buyer = await context.newPage();
  const errors = collectConsoleErrors(buyer);
  await signInWithEmail(buyer, email, myLicensesPath);
  const main = buyer.locator("main");
  const panel = main.getByRole("region", { name: RENEWAL_COPY.heading });
  await buyer.goto(myLicensePath(licenseId));
  await expect(
    panel.getByText(RENEWAL_COPY.pills.auto_renew_on.label, { exact: true }),
  ).toBeVisible();
  await expect(panel.getByText(/^Price locked/)).toHaveCount(0);
  await atEveryWidth(buyer, testInfo, async (at) => {
    await expectBuyerPage(buyer, at);
    await expectInsideColumn(panel);
  });

  // 44 days before the end: the cron locks the price; the row and the page carry the lock line.
  shiftLicense(licenseId, "44d");
  await runRenewalsCron(baseURL);
  const lockLine = `Price locked: CA$5,197.50, renews on ${formatPostDate(await endsAtOf(licenseId))}.`;
  await buyer.goto(myLicensesPath);
  const row = main.getByRole("listitem").filter({ hasText: code });
  const rowLock = row.getByText(lockLine, { exact: true });
  await expect(rowLock).toBeVisible();
  await atEveryWidth(buyer, testInfo, async (at) => {
    await expectBuyerPage(buyer, at);
    await expectInsideColumn(row);
    await expectInsideColumn(rowLock);
  });
  await buyer.goto(myLicensePath(licenseId));
  const panelLock = panel.getByText(lockLine, { exact: true });
  await expect(panelLock).toBeVisible();
  await atEveryWidth(buyer, testInfo, async (at) => {
    await expectBuyerPage(buyer, at);
    await expectInsideColumn(panel);
    await expectInsideColumn(panelLock);
  });

  // P22f (Q-239, Q-240): the creator raises the price inside the lock and confirms the free extension; the buyer's
  // PriceChangeCard and its Decline sit inside the column, and the decline notice is a sheet of the tier's form.
  await page.goto(creatorLicensePath(licenseId));
  const editor = page.locator("[data-renewal-price-editor]");
  await editor.getByLabel("New renewal price").fill("5250");
  await pressLocator(
    editor.getByRole("button", { name: "Save renewal price" }),
  );
  await pressLocator(
    page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Save and extend" }),
  );
  await expect(editor.getByRole("status")).toContainText("Saved.");
  await page.goto("about:blank");
  await buyer.goto(myLicensePath(licenseId));
  const card = panel.locator("[data-price-change-card]");
  const decline = card.getByRole("button", { name: "Decline", exact: true });
  await expect(card).toBeVisible();
  await atEveryWidth(buyer, testInfo, async (at) => {
    await expectBuyerPage(buyer, at);
    await expectInsideColumn(card);
    await expectTouchTarget(decline);
  });
  await pressLocator(decline);
  const sheet = buyer.getByRole("alertdialog");
  await expectSheetForm(sheet, viewportWidth(buyer));
  await expectTouchTarget(
    sheet.getByRole("button", { name: "Decline and turn off auto-renewal" }),
  );
  await buyer.keyboard.press("Escape");

  // P22g: TurnOffAutoRenewSheet is the tier's sheet with Keep it on focused; Esc keeps auto-renewal on.
  await pressLocator(
    panel.getByRole("button", { name: "Turn off auto-renewal", exact: true }),
  );
  const turnOff = buyer.getByRole("alertdialog");
  await expectSheetForm(turnOff, viewportWidth(buyer));
  await expect(
    turnOff.getByRole("button", { name: "Keep it on" }),
  ).toBeFocused();
  await buyer.keyboard.press("Escape");
  await expect(turnOff).toHaveCount(0);

  // P22g: the renewal nobody paid by the end. The page's own steps fail the row after the response (no cron, so other
  // projects' chains are untouched) and close the term on the next view: the reservation, inside the column.
  shiftLicense(licenseId, "-1h");
  await buyer.goto(myLicensePath(licenseId));
  await buyer.waitForLoadState("networkidle");
  await buyer.reload();
  const renewFor = panel.getByRole("button", { name: "Renew for CA$5,775.00" });
  await expect(renewFor).toBeVisible();
  const hold = panel.getByText("We're holding this video for you");
  await atEveryWidth(buyer, testInfo, async (at) => {
    await expectBuyerPage(buyer, at);
    await expectInsideColumn(panel);
    await expectInsideColumn(hold);
    await expectInsideColumn(renewFor);
    await expectTouchTarget(renewFor);
  });
  await buyer.goto(myLicensesPath);
  await expect(main.getByRole("listitem").first()).toContainText(
    "Reserved for you until",
  );
  await context.close();
  expect(errors).toEqual([]);
});
