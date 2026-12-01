import { expect, test } from "@playwright/test";
import { LICENSE_RECORD_COPY } from "../../src/lib/licensing/license-record";
import { RENEWAL_COPY } from "../../src/lib/renewals/display";
import {
  licenseDownloadPath,
  licensePath,
  verifyPath,
} from "../../src/lib/urls";
import { collectConsoleErrors } from "./helpers/console";
import {
  licenseVideo,
  offerExclusive,
  publishDemoVideo,
  publishFromLibrary,
} from "./helpers/flows";
import {
  atEveryWidth,
  expectCreatorFrame,
  expectInside,
  expectInsideColumn,
  expectPrimaryWidth,
  expectReadingPage,
  expectSettingsColumn,
  expectTouchTarget,
  expectWithinCap,
  TIERS,
} from "./helpers/layout";
import {
  ENDS_OFF_LINE,
  licenseRows,
  ORGANIC_30_WORLDWIDE,
} from "./helpers/licenses";
import { pressLocator } from "./helpers/press";
import { cleanCreatedVideos } from "./helpers/videos";

// G.6 for a license's three pages (P20; 05 §1.6 S04, S05, S22; 04 §9.31, §10.2; 07 D144–D146, D154) on all four
// projects, from two licenses a creator approved in the Inbox (publishDemoVideo and a standard license, then exclusive
// licenses offered, a second video and a 1-year exclusive license on it, a renewal chain, P22b): /dashboard/licenses in
// the creator frame, its list stacked rows below 1024 and a visible <table> from 1024 (DataTable renders both, the other
// one display: none), the chain's Renewal pill and status line in its stacked row below 1024 and in the Renewal column
// from 1024 (07 D146), Details and View public record 44 px targets, and the chain's own page (S32, P22f) with its
// RenewalPriceEditor; then, logged out in a fresh context at each project's own
// viewport (never buyLicense's 390 × 844 one), /l and /verify each one centered column of at most 640 px with the card,
// the downloads, the chain's Renewal block and the facts inside it. No page-level sideways scroll at any width, no
// console error.
test.use({ reducedMotion: "reduce" });
test.afterEach(cleanCreatedVideos);

const COPY = LICENSE_RECORD_COPY;

test("G.6: /dashboard/licenses stacks its rows below 1024 and shows a table from 1024; /l and /verify are one centered 640 px column at every tier", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  test.setTimeout(900_000);
  const { shareUrl } = await publishDemoVideo(page);
  const { token, code } = await licenseVideo(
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
    licensee: "Year Exclusive Media",
  });

  // The creator's Licenses: one form of the list per tier.
  const errors = collectConsoleErrors(page);
  await page.goto("/dashboard/licenses");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    `${COPY.dashboard.heading.lead} ${COPY.dashboard.heading.rest}`,
  );
  const main = page.locator("main");
  const stacked = main.locator("[data-table-stacked]");
  const wide = main.locator("[data-table-wide]");
  const row = (c: string) => licenseRows(page).filter({ hasText: c });
  const publicRecord = (c: string) =>
    main.locator(`a[href="${verifyPath(c)}"]`).filter({ visible: true });
  // Details (P22f): the row's first action, to the license's page.
  const details = (c: string) =>
    row(c)
      .getByRole("link", { name: COPY.dashboard.details, exact: true })
      .filter({ visible: true });
  await atEveryWidth(page, testInfo, async ({ width }) => {
    await expectCreatorFrame(page, width);
    if (width < TIERS.desktop) {
      await expect(stacked).toBeVisible();
      await expect(wide).toBeHidden();
      await expect(stacked.locator(":scope > li")).toHaveCount(2);
      await expectInside(stacked, main);
    } else {
      await expect(stacked).toBeHidden();
      await expect(wide.locator("table")).toBeVisible();
      await expect(wide.locator("tbody > tr")).toHaveCount(2);
      await expectInside(wide, main);
    }
    await expect(row(code).getByText(code, { exact: true })).toBeVisible();
    // The chain's Renewal cell: the pill and the status line (07 D134), in the stacked row or the Renewal column.
    const renewal = row(chain.code);
    await expect(
      renewal.getByText(RENEWAL_COPY.creator.off, { exact: true }),
    ).toBeVisible();
    await expect(renewal).toContainText(ENDS_OFF_LINE);
    await expect(row(code)).not.toContainText("Auto-renew");
    for (const c of [code, chain.code]) {
      await expect(publicRecord(c)).toHaveCount(1);
      await expectTouchTarget(publicRecord(c));
      await expect(details(c)).toHaveCount(1);
      await expectTouchTarget(details(c));
    }
  });

  // S32, the chain's page (05 §6.12; 07 D145, D149): one 640 px column left-aligned with the title, the facts, the
  // terms and RenewalPriceEditor inside it; Save renewal price full width below md and its own width from md.
  await pressLocator(details(chain.code));
  await page.waitForURL(/\/dashboard\/licenses\/[0-9a-f-]{36}$/);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(chain.code);
  const editor = main.locator("[data-renewal-price-editor]");
  const field = editor.getByLabel("New renewal price");
  const save = editor.getByRole("button", { name: "Save renewal price" });
  await field.fill("5250");
  const preview = editor.getByText(/^Buyer pays CA\$5,775\.00/);
  await atEveryWidth(page, testInfo, async ({ width }) => {
    await expectCreatorFrame(page, width);
    await expectSettingsColumn(page, width);
    for (const block of [
      main.locator("dl").first(),
      main.getByRole("region", { name: "Terms" }),
      editor,
      preview,
    ]) {
      await expectInsideColumn(block);
    }
    await expectTouchTarget(save);
    await expectTouchTarget(main.getByRole("link", { name: "Licenses" }));
    await expectPrimaryWidth(save, width);
  });
  expect(errors).toEqual([]);

  // Logged out, at the project's own viewport.
  const context = await browser.newContext({ baseURL });
  const visitor = await context.newPage();
  const visitorErrors = collectConsoleErrors(visitor);
  const column = visitor.locator("main .max-w-reading").first();

  // /l (S04): the card, both downloads and the verify link inside the one column.
  await visitor.goto(licensePath(token));
  await expect(visitor.getByRole("heading", { level: 1 })).toHaveText(
    `${COPY.buyer.headline.lead} ${COPY.buyer.headline.rest}`,
  );
  const card = column.locator("section").first();
  const downloads = [
    column.locator(`a[href="${licenseDownloadPath(token, "original")}"]`),
    column.locator(`a[href="${licenseDownloadPath(token, "pdf")}"]`),
  ];
  const copyCode = column.getByRole("button", {
    name: `Copy ${COPY.buyer.copyNames.code}`,
  });
  await atEveryWidth(visitor, testInfo, async ({ width }) => {
    await expectReadingPage(visitor, width);
    await expectWithinCap(column, 640);
    await expectInsideColumn(card);
    for (const download of downloads) {
      await expect(download).toBeVisible();
      await expectInsideColumn(download);
      await expectTouchTarget(download);
    }
    await expectTouchTarget(copyCode);
  });

  // The chain's /l: its Renewal block inside the one column, its one Manage link full width (07 D149).
  await visitor.goto(licensePath(chain.token));
  const block = column.getByRole("region", { name: RENEWAL_COPY.heading });
  const manage = column.getByRole("link", {
    name: COPY.myLicenses.manage,
    exact: true,
  });
  await atEveryWidth(visitor, testInfo, async ({ width }) => {
    await expectReadingPage(visitor, width);
    await expectWithinCap(column, 640);
    await expectInsideColumn(block);
    await expect(manage).toHaveCount(1);
    await expectInsideColumn(manage);
    await expectTouchTarget(manage);
  });

  // /verify (S05): the status row, the facts and the footer inside the one column.
  await visitor.goto(verifyPath(code));
  await expect(visitor.getByRole("heading", { level: 1 })).toHaveText(
    COPY.verify.heading.valid,
  );
  const facts = column.locator("dl").first();
  const footer = column.locator("footer");
  await atEveryWidth(visitor, testInfo, async ({ width }) => {
    await expectReadingPage(visitor, width);
    await expectWithinCap(column, 640);
    await expectInsideColumn(facts);
    await expectInsideColumn(footer);
    await expect(column.getByText(code, { exact: true })).toBeVisible();
  });
  await context.close();
  expect(visitorErrors).toEqual([]);
});
