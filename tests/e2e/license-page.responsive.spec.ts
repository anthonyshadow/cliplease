import { expect, type Locator, test } from "@playwright/test";
import { formatMoney } from "../../src/lib/format";
import { CHECKOUT_COPY } from "../../src/lib/licensing/checkout-copy";
import { INBOX_COPY } from "../../src/lib/licensing/inbox";
import { LICENSE_PAGE_COPY } from "../../src/lib/licensing/license-page";
import { REQUEST_STATUS_COPY } from "../../src/lib/licensing/request-status";
import { BUYER_POSTINGS_COPY } from "../../src/lib/postings/buyer-rows";
import { BADGE_COPY } from "../../src/lib/videos/ownership";
import { videoHref } from "../../src/lib/videos/steps";
import {
  availabilityNotice,
  choose,
  chooseDemoSelection,
  FAKE_CHECKOUT_URL,
  fillDetails,
  holdServerActions,
  hydrated,
  licenseTypeGroup,
  openSuccessUrl,
  optionTile,
  radio,
  renewalBox,
  requestButton,
  requestDemoLicense,
  requestWithStaleTotal,
  sendCodeButton,
  tickTerms,
} from "./helpers/buyer";
import {
  extendButton,
  holdClock,
  holdReady,
  resyncCheckout,
  setCheckoutTimes,
} from "./helpers/checkout-hold";
import { collectConsoleErrors } from "./helpers/console";
import { buyLicense, offerExclusive, publishDemoVideo } from "./helpers/flows";
import {
  atEveryWidth,
  boxOf,
  expectAbove,
  expectInside,
  expectLeftOf,
  expectNoBareDollar,
  expectNoHorizontalScroll,
  expectPageFrame,
  expectReadingColumn,
  expectReadingPage,
  expectSheetForm,
  expectTouchTarget,
  expectWithinCap,
  TIERS,
  tierAt,
} from "./helpers/layout";
import {
  pressAndSettle,
  pressAndSettleIn,
  pressLocator,
} from "./helpers/press";
import { uniqueEmail } from "./helpers/sign-in";
import { cleanCreatedVideos } from "./helpers/videos";

// G.6 for the license page (P15; 05 §1.6 S01; 07 D145–D149, D153, D154) on all four projects, logged out at each
// project's own viewport (a fresh context, never buyLicense's 390 × 844 one): one 640 px column with the PriceBar fixed
// at the bottom below 1024 (its content in 640 on Tablet); from 1024 two columns in max-w-license (1056, not widened at
// XL) with the bar under the NavBar; Term 2 × 2 at every tier; "Your name" and "Email" side by side from 768; the badge
// explainer and Which countries? bottom sheets below 768 and dialogs from 768; the bar last in the DOM. On
// chromium-desktop at 1280 × 720 the sticky column fits under both bars and its last "View post" can be focused in view.
// P16a: a refusal's banner across the form's column, the pending button in its bar, and the fake checkout and /r as one
// centered reading column (07 D145, D148). P16b: the fake checkout's three buttons (Pay full width below 768), and /r
// finishing checkout and waiting for the creator, a handle long enough to need wrapping at 320 px. P19f (07 D110; owner
// answers Q-169, Q-176): the License type tiles filling their group, open and with Exclusive chosen; a reserved page with
// no bar, its notice under the poster below 1024 and first in the right column from 1024; the Exclusive tile off while a
// standard license runs; and the fake checkout's clock and Extend in the reading column. P22c (07 D148, D154): the
// auto-renewal box and its code step filling the option column, the focused code field clear of the PriceBar.
test.use({ reducedMotion: "reduce" });
test.afterEach(cleanCreatedVideos);

/** `box` spans `column` from edge to edge, within 1 px. */
async function expectFullWidth(box: Locator, column: Locator) {
  const [a, b] = await Promise.all([boxOf(box), boxOf(column)]);
  expect(Math.abs(a.left - b.left)).toBeLessThanOrEqual(1);
  expect(Math.abs(a.right - b.right)).toBeLessThanOrEqual(1);
}

test("G.6, 07 D148: the license page at every tier, and its sticky column at 1280 × 720", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  test.setTimeout(600_000);
  const { shareUrl } = await publishDemoVideo(page);
  const context = await browser.newContext({ baseURL });
  const buyer = await context.newPage();
  const errors = collectConsoleErrors(buyer);
  await buyer.goto(shareUrl);
  await hydrated(buyer);

  const side = buyer.locator("[data-license-side]");
  const columns = side.locator("..");
  const bar = buyer.locator("[data-pricebar]");
  const barContent = bar.locator("[data-pricebar-content]");
  const useGroup = buyer.getByRole("group", { name: /^Use\./ });
  const terms = buyer
    .locator("[data-option-tile]")
    .filter({ has: buyer.locator('input[name="term"]') });
  const name = buyer.getByLabel("Your name", { exact: true });
  const email = buyer.getByLabel("Email", { exact: true });
  const explainer = buyer.getByRole("button", {
    name: BADGE_COPY.explainerLink,
  });
  const whichCountries = buyer.getByRole("button", {
    name: LICENSE_PAGE_COPY.whichCountries,
  });

  // Last in the DOM (05 §4.1 keyboard order): nothing focusable follows the bar, and the form it submits comes before it.
  expect(
    await bar.evaluate((el) => {
      const form = document.getElementById("license-form");
      const after = [
        ...document.querySelectorAll("a, button, input, select, textarea"),
      ].filter(
        (node) =>
          !el.contains(node) &&
          el.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING,
      );
      return {
        formBefore: Boolean(
          form &&
            form.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING,
        ),
        after: after.length,
      };
    }),
  ).toEqual({ formBefore: true, after: 0 });

  await atEveryWidth(buyer, testInfo, async ({ width, theme }) => {
    await expectNoHorizontalScroll(buyer);
    const innerHeight = await buyer.evaluate(() => window.innerHeight);
    const barBox = await boxOf(bar);
    if (width < TIERS.desktop) {
      await expectWithinCap(columns, 640);
      expect(Math.abs(barBox.bottom - innerHeight)).toBeLessThanOrEqual(1);
      if (tierAt(width) === "tablet") await expectWithinCap(barContent, 640);
      await expectAbove(side, useGroup);
    } else {
      await expect(columns).toHaveCSS("max-width", "1056px");
      await expectWithinCap(columns, 1056);
      await expectWithinCap(barContent, 1056);
      const navBox = await boxOf(buyer.getByRole("banner"));
      expect(Math.abs(barBox.top - navBox.bottom)).toBeLessThanOrEqual(1);
      await expectLeftOf(side.locator("img"), useGroup);
    }

    // Term: two rows of two at every tier (07 D146).
    await expect(terms).toHaveCount(4);
    const [first, second, third, fourth] = await Promise.all(
      [0, 1, 2, 3].map((index) => boxOf(terms.nth(index))),
    );
    expect(
      Math.abs((first?.top ?? 0) - (second?.top ?? 1)),
    ).toBeLessThanOrEqual(1);
    expect(
      Math.abs((third?.top ?? 0) - (fourth?.top ?? 1)),
    ).toBeLessThanOrEqual(1);
    expect(first?.bottom ?? 1).toBeLessThanOrEqual(third?.top ?? 0);

    // "Your name" and "Email" side by side from 768, stacked below it.
    if (width >= TIERS.tablet) {
      const [a, b] = await Promise.all([boxOf(name), boxOf(email)]);
      expect(Math.abs(a.top - b.top)).toBeLessThanOrEqual(1);
      await expectLeftOf(name, email);
    } else {
      await expectAbove(name, email);
    }

    // The explainer and Which countries?: a bottom sheet below 768, a dialog from 768; Esc closes each and focus returns
    // (light only).
    if (theme === "dark") return;
    for (const [trigger, title] of [
      [explainer, BADGE_COPY.sheetTitle],
      [whichCountries, LICENSE_PAGE_COPY.whichCountries],
    ] as const) {
      await pressLocator(trigger);
      const sheet = buyer.getByRole("dialog", { name: title });
      await expectSheetForm(sheet, width);
      await buyer.keyboard.press("Escape");
      await expect(sheet).toBeHidden();
      await expect(trigger).toBeFocused();
    }
  });

  // 1280 × 720 (07 D148): stuck 24 px under both bars (48 + 56 + 24 = 128), capped at the window's height less 48, and
  // its last "View post" scrolls into view inside the column when focused, under neither bar (SC 2.4.11).
  if (testInfo.project.name === "chromium-desktop") {
    await buyer.setViewportSize({ width: 1280, height: 720 });
    await buyer.emulateMedia({ colorScheme: "light" });
    await buyer.evaluate(() => window.scrollTo(0, 400));
    // The cap is in svh, which Chromium recomputes a moment after a resize: wait for it rather than read it once.
    await expect
      .poll(async () => (await boxOf(side)).bottom)
      .toBeLessThanOrEqual(720 - 24 + 1);
    const column = await boxOf(side);
    const contentHeight = await side.evaluate((el) => el.scrollHeight);
    expect(Math.abs(column.top - 128)).toBeLessThanOrEqual(1);
    const lastPost = side.getByRole("link", { name: /^View post on / }).last();
    await lastPost.focus();
    await expect(lastPost).toBeFocused();
    const [link, barBox] = await Promise.all([boxOf(lastPost), boxOf(bar)]);
    expect(link.top).toBeGreaterThanOrEqual(barBox.bottom);
    expect(link.bottom).toBeLessThanOrEqual(column.bottom + 1);
    const measured = `top ${column.top} px, bottom ${column.bottom} px, ${column.bottom - column.top} px tall, content ${contentHeight} px`;
    testInfo.annotations.push({
      type: "Sticky column at 1280 × 720",
      description: measured,
    });
    console.log(`P15 sticky column at 1280 × 720: ${measured}`);
  }

  await context.close();
  expect(errors).toEqual([]);
});

test("G.6, 07 D145, D148: the license page's banner and pending states, the fake checkout and /r at every tier", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  test.setTimeout(600_000);
  const { shareUrl } = await publishDemoVideo(page);
  const context = await browser.newContext({ baseURL });
  const buyer = await context.newPage();
  const errors = collectConsoleErrors(buyer);
  await buyer.goto(shareUrl);
  await hydrated(buyer);
  await chooseDemoSelection(buyer);
  await fillDetails(buyer);
  await tickTerms(buyer);
  const bar = buyer.locator("[data-pricebar]");
  const button = requestButton(buyer);

  // A refusal's banner sits above "Your details" across the form's column (a total the server didn't quote).
  await requestWithStaleTotal(buyer);
  const notice = buyer.locator("[data-license-notice]");
  await expect(notice).toBeVisible();
  await atEveryWidth(buyer, testInfo, async () => {
    await expectNoHorizontalScroll(buyer);
    await expectFullWidth(notice, notice.locator(".."));
  });

  // Pending: "Starting checkout…" keeps P15's placement, at the bottom below 1024 and under the NavBar from 1024.
  const release = await holdServerActions(buyer);
  await pressLocator(button);
  await expect(button).toHaveAttribute("aria-busy", "true");
  await atEveryWidth(buyer, testInfo, async ({ width }) => {
    await expectNoHorizontalScroll(buyer);
    await expectInside(button, bar);
    const barBox = await boxOf(bar);
    if (width < TIERS.desktop) {
      const innerHeight = await buyer.evaluate(() => window.innerHeight);
      expect(Math.abs(barBox.bottom - innerHeight)).toBeLessThanOrEqual(1);
    } else {
      const navBox = await boxOf(buyer.getByRole("banner"));
      expect(Math.abs(barBox.top - navBox.bottom)).toBeLessThanOrEqual(1);
    }
  });
  await release();

  // The fake checkout: no NavBar, one centered reading column, its warning across it.
  await buyer.waitForURL(FAKE_CHECKOUT_URL);
  const column = buyer.locator("main .max-w-reading");
  const cancel = buyer.getByRole("button", { name: CHECKOUT_COPY.cancel });
  await atEveryWidth(buyer, testInfo, async ({ width }) => {
    await expectPageFrame(buyer, width, { banner: false });
    await expectReadingColumn(buyer);
    await expectFullWidth(column.locator(":scope > :first-child"), column);
    await expectTouchTarget(cancel);
  });

  // /r: the public NavBar and one centered reading column.
  await pressAndSettle(buyer, CHECKOUT_COPY.cancel);
  await expect(buyer).toHaveURL(/&checkout=canceled$/);
  await atEveryWidth(buyer, testInfo, ({ width }) =>
    expectReadingPage(buyer, width),
  );

  await context.close();
  expect(errors).toEqual([]);
});

test("G.6, 07 D145, D149: the fake checkout's three buttons, and /r finishing checkout and waiting, at every tier", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  test.setTimeout(600_000);
  const { shareUrl, handle } = await publishDemoVideo(page);
  const context = await browser.newContext({ baseURL });
  const buyer = await context.newPage();
  const errors = collectConsoleErrors(buyer);
  const requestId = await requestDemoLicense(buyer, shareUrl);
  const checkoutUrl = buyer.url();

  // Pay, Cancel and Let it expire in the column, one under another, each a 44 px target; Pay spans it below 768.
  const column = buyer.locator("main .max-w-reading");
  const button = (name: string) => buyer.getByRole("button", { name });
  const pay = button(CHECKOUT_COPY.pay(formatMoney(173250, "cad")));
  const cancel = button(CHECKOUT_COPY.cancel);
  const expire = button(CHECKOUT_COPY.letItExpire);
  await atEveryWidth(buyer, testInfo, async ({ width }) => {
    await expectPageFrame(buyer, width, { banner: false });
    await expectReadingColumn(buyer);
    for (const control of [pay, cancel, expire]) {
      await expectTouchTarget(control);
      await expectInside(control, column);
    }
    await expectAbove(pay, cancel);
    await expectAbove(cancel, expire);
    if (width < TIERS.tablet) {
      await expectFullWidth(pay, column);
    } else {
      const [own, outer] = await Promise.all([boxOf(pay), boxOf(column)]);
      expect(own.right - own.left).toBeLessThan(outer.right - outer.left);
    }
  });

  // Finishing checkout (Stripe's success URL before its event): the spinner's heading in the reading column.
  await openSuccessUrl(buyer, requestId);
  const heading = buyer.getByRole("heading", { level: 1 });
  await expect(heading).toHaveAccessibleName(
    REQUEST_STATUS_COPY.finishingTitle,
  );
  await atEveryWidth(buyer, testInfo, ({ width }) =>
    expectReadingPage(buyer, width),
  );
  // It stops checking 30 s after it opened, the body in the spinner's place: leaving earlier could cut a refresh off.
  await expect(
    buyer.getByText(REQUEST_STATUS_COPY.finishingBody, { exact: true }),
  ).toBeVisible({ timeout: 35_000 });
  await expect(heading.locator("svg")).toHaveCount(0);

  // Waiting for @handle, its deadline shown: the handle wraps rather than push the page sideways.
  await buyer.goto(checkoutUrl);
  // Cancel released the hold, so Extend comes first (Q-176).
  await holdReady(buyer);
  await pressAndSettle(buyer, CHECKOUT_COPY.holdExtend);
  await pressAndSettle(buyer, CHECKOUT_COPY.pay(formatMoney(173250, "cad")));
  await expect(heading).toHaveAccessibleName(
    REQUEST_STATUS_COPY.waitingTitle(handle),
  );
  await expect(buyer.getByText(/^Your card has a hold of /)).toContainText(
    "has until",
  );
  await atEveryWidth(buyer, testInfo, async ({ width }) => {
    await expectReadingPage(buyer, width);
    await expectInside(heading, buyer.locator("main .max-w-reading").first());
  });

  await context.close();
  expect(errors).toEqual([]);
});

/** Paid social ads · 1 year · Worldwide. */
const CHOICE = {
  use: "paid_social",
  term: "y1",
  territory: "worldwide",
} as const;

test("G.6, 07 D110, D148, owner answer Q-169: the License type tiles on an open page and with Exclusive chosen, and a reserved page's notice, at every tier", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  test.setTimeout(600_000);
  const creatorErrors = collectConsoleErrors(page);
  const { shareUrl } = await publishDemoVideo(page);
  await offerExclusive(page);
  const context = await browser.newContext({ baseURL });
  const buyer = await context.newPage();
  const errors = collectConsoleErrors(buyer);
  await buyer.goto(shareUrl);
  await hydrated(buyer);

  // Open: each tile fills the group, in the one centered column below 1024 and in the right column from 1024.
  const side = buyer.locator("[data-license-side]");
  const columns = side.locator("..");
  const poster = side.locator("img");
  const group = licenseTypeGroup(buyer);
  const tiles = [
    optionTile(buyer, "exclusive", "false"),
    optionTile(buyer, "exclusive", "true"),
  ];
  await atEveryWidth(buyer, testInfo, async ({ width }) => {
    await expectNoHorizontalScroll(buyer);
    await expectNoBareDollar(buyer);
    for (const tile of tiles) await expectFullWidth(tile, group);
    if (width < TIERS.desktop) {
      await expectWithinCap(columns, 640);
    } else {
      await expectLeftOf(poster, group);
    }
  });

  // Exclusive chosen: the same tiles, with the bar still there.
  await choose(buyer, "exclusive", "true");
  await atEveryWidth(buyer, testInfo, async () => {
    await expectNoHorizontalScroll(buyer);
    await expectNoBareDollar(buyer);
    for (const tile of tiles) await expectFullWidth(tile, group);
    await expect(buyer.locator("[data-pricebar]")).toHaveCount(1);
  });
  await choose(buyer, "exclusive", "false");

  // Reserved: no bar; the notice under the poster below 1024, and from 1024 first in the right column, in view on arrival.
  const bought = await buyLicense(browser, shareUrl, {
    ...CHOICE,
    exclusive: true,
  });
  await bought.context.close();
  await buyer.reload();
  const notice = availabilityNotice(buyer);
  await expect(notice).toBeVisible();
  const whatYouGet = buyer.getByText(LICENSE_PAGE_COPY.whatYouGet.title, {
    exact: true,
  });
  await atEveryWidth(buyer, testInfo, async ({ width }) => {
    await expect(buyer.locator("[data-pricebar]")).toHaveCount(0);
    await expectNoHorizontalScroll(buyer);
    await expectAbove(notice, whatYouGet);
    if (width < TIERS.desktop) {
      await expectAbove(poster, notice);
      // Directly under the ownership badge: between it and "Where it was posted" (owner answer Q-169).
      await expectAbove(
        side.getByRole("button", { name: BADGE_COPY.explainerLink }),
        notice,
      );
      await expectAbove(
        notice,
        side.getByRole("region", { name: BUYER_POSTINGS_COPY.title }),
      );
    } else {
      await expectLeftOf(poster, notice);
      await buyer.evaluate(() => window.scrollTo(0, 0));
      const [posterBox, navBox] = await Promise.all([
        boxOf(poster),
        boxOf(buyer.getByRole("banner")),
      ]);
      expect(posterBox.top).toBeLessThanOrEqual(navBox.bottom + 24 + 1);
      // The side column sticks under the NavBar alone: no offset for a bar this page doesn't have (Q-169).
      const stickyTop = await side.evaluate((el) =>
        Number.parseFloat(getComputedStyle(el).top),
      );
      expect(stickyTop).toBeLessThanOrEqual(navBox.bottom + 24 + 1);
    }
  });
  if (testInfo.project.name === "chromium-desktop") {
    await buyer.setViewportSize({ width: 1280, height: 720 });
    await buyer.evaluate(() => window.scrollTo(0, 0));
    await expect(availabilityNotice(buyer)).toBeInViewport();
  }

  await context.close();
  expect(errors).toEqual([]);
  expect(creatorErrors).toEqual([]);
});

test("G.6, 07 D148, D154: the auto-renewal box and its code step fill the option column, and the focused code field stays clear of the PriceBar, at every tier", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  test.setTimeout(600_000);
  const creatorErrors = collectConsoleErrors(page);
  const { shareUrl } = await publishDemoVideo(page);
  await offerExclusive(page);
  const context = await browser.newContext({ baseURL });
  const buyer = await context.newPage();
  const errors = collectConsoleErrors(buyer);
  await buyer.goto(shareUrl);
  await hydrated(buyer);

  // Exclusive + 1 year, the box ticked and a code sent: InlineEmailCode at its Code step (no code entered).
  await chooseDemoSelection(buyer);
  await choose(buyer, "exclusive", "true");
  await fillDetails(buyer, { email: uniqueEmail(testInfo, "buyer") });
  await renewalBox(buyer).check();
  await sendCodeButton(buyer).click();
  const code = buyer.getByLabel("6-digit code", { exact: true });
  await expect(code).toBeFocused();

  const side = buyer.locator("[data-license-side]");
  const columns = side.locator("..");
  const poster = side.locator("img");
  const optIn = buyer.locator("[data-renewal-opt-in]");
  const group = licenseTypeGroup(buyer);
  const bar = buyer.locator("[data-pricebar]");
  await atEveryWidth(buyer, testInfo, async ({ width }) => {
    await expectNoHorizontalScroll(buyer);
    await expectNoBareDollar(buyer);
    // The box and its text span the option column, as the License type group does; the code step stays inside it.
    await expectFullWidth(optIn, group);
    await expectInside(code, optIn);
    for (const control of [
      buyer.getByRole("button", { name: "Confirm", exact: true }),
      buyer.getByRole("button", { name: "Use a different email" }),
    ]) {
      await expectInside(control, optIn);
      await expectTouchTarget(control);
    }
    if (width < TIERS.desktop) {
      await expectWithinCap(columns, 640);
    } else {
      await expectLeftOf(poster, optIn);
      await expectInside(optIn, columns);
    }
    // Focus moved to the field lands clear of the bar: above it below 1024 (fixed at the bottom), below it from 1024.
    await code.evaluate((el) => (el as HTMLElement).blur());
    await buyer.evaluate((desktop) => {
      window.scrollTo(0, desktop ? document.documentElement.scrollHeight : 0);
    }, width >= TIERS.desktop);
    await code.focus();
    // WebKit can scroll a moment after focus() returns: wait for the field to settle.
    await expect
      .poll(async () => {
        const [field, barBox] = await Promise.all([boxOf(code), boxOf(bar)]);
        return width < TIERS.desktop
          ? field.bottom <= barBox.top
          : field.top >= barBox.bottom;
      })
      .toBe(true);
  });

  await context.close();
  expect(errors).toEqual([]);
  expect(creatorErrors).toEqual([]);
});

test("G.6, 07 D110: while a standard license runs the Exclusive tile is off and stays inside the page, at every tier", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  test.setTimeout(600_000);
  const creatorErrors = collectConsoleErrors(page);
  const { shareUrl } = await publishDemoVideo(page);
  await offerExclusive(page);
  const bought = await buyLicense(browser, shareUrl, CHOICE);
  await bought.context.close();

  const context = await browser.newContext({ baseURL });
  const buyer = await context.newPage();
  const errors = collectConsoleErrors(buyer);
  await buyer.goto(shareUrl);
  await hydrated(buyer);
  const columns = buyer.locator("[data-license-side]").locator("..");
  await atEveryWidth(buyer, testInfo, async () => {
    await expect(radio(buyer, "exclusive", "true")).toBeDisabled();
    await expectInside(optionTile(buyer, "exclusive", "true"), columns);
    await expectNoHorizontalScroll(buyer);
    await expectNoBareDollar(buyer);
  });

  await context.close();
  expect(errors).toEqual([]);
  expect(creatorErrors).toEqual([]);
});

test("G.6, owner answer Q-176: the fake checkout's clock and Extend stay in the reading column, Extend a 44 px target, at every tier", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  test.setTimeout(600_000);
  const creatorErrors = collectConsoleErrors(page);
  const { shareUrl } = await publishDemoVideo(page);
  const context = await browser.newContext({ baseURL });
  const buyer = await context.newPage();
  const errors = collectConsoleErrors(buyer);
  const requestId = await requestDemoLicense(buyer, shareUrl);

  // Past zero the clock and Extend hold still for the whole sweep.
  await setCheckoutTimes(requestId, { holdInSeconds: -1 });
  await resyncCheckout(buyer);
  const column = buyer.locator("main .max-w-reading");
  const clock = holdClock(buyer);
  const extend = extendButton(buyer);
  await atEveryWidth(buyer, testInfo, async ({ width }) => {
    await expectPageFrame(buyer, width, { banner: false });
    await expectReadingColumn(buyer);
    await expectInside(clock, column);
    await expectInside(extend, column);
    await expectTouchTarget(extend);
    await expectNoHorizontalScroll(buyer);
    await expectNoBareDollar(buyer);
  });

  await context.close();
  expect(errors).toEqual([]);
  expect(creatorErrors).toEqual([]);
});

test("G.6, 07 D110, D111, owner answer Q-178: an exclusive request's line on /r, then once approved the licensed-exclusively notice, the public card and the creator's lines, at every tier", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  test.setTimeout(600_000);
  const creatorErrors = collectConsoleErrors(page);
  const { handle, shareUrl, videoId } = await publishDemoVideo(page);
  await offerExclusive(page);
  const bought = await buyLicense(browser, shareUrl, {
    ...CHOICE,
    exclusive: true,
  });
  await bought.context.close();

  // /r while the creator decides: the exclusive line inside the reading column.
  const context = await browser.newContext({ baseURL });
  const buyer = await context.newPage();
  const errors = collectConsoleErrors(buyer);
  await buyer.goto(bought.statusUrl);
  const waitingLine = buyer.getByText(
    REQUEST_STATUS_COPY.exclusiveWaiting(handle, false),
    { exact: true },
  );
  await expect(waitingLine).toBeVisible();
  const summary = buyer.locator("main section", {
    has: buyer.getByText(REQUEST_STATUS_COPY.total, { exact: true }),
  });
  await atEveryWidth(buyer, testInfo, async ({ width }) => {
    await expectReadingPage(buyer, width);
    await expectInside(
      waitingLine,
      buyer.locator("main .max-w-reading").first(),
    );
    // Under the summary card (05 §4.3 callout 11).
    await expectAbove(summary, waitingLine);
  });
  // Off /r before the creator's work outlasts its 30 s refresh: WebKit cancels one in flight and a goto is cut short.
  await buyer.goto("about:blank");

  // The creator approves it with one tap.
  await page.goto("/dashboard");
  const row = page.locator("[data-inbox-row]");
  await pressAndSettleIn(page, row, INBOX_COPY.approve);
  await expect(
    row.locator("[data-row-status]").getByText("Approved", { exact: true }),
  ).toBeVisible();

  // The license page: the notice above "What you get", with no option and no bar.
  await buyer.goto(shareUrl);
  const notice = availabilityNotice(buyer);
  await expect(notice).toContainText(
    /This video is licensed exclusively until /,
  );
  const whatYouGet = buyer.getByText(LICENSE_PAGE_COPY.whatYouGet.title, {
    exact: true,
  });
  await atEveryWidth(buyer, testInfo, async () => {
    await expect(buyer.locator("[data-pricebar]")).toHaveCount(0);
    await expect(buyer.locator('input[type="radio"]')).toHaveCount(0);
    await expectNoHorizontalScroll(buyer);
    await expectNoBareDollar(buyer);
    await expectAbove(notice, whatYouGet);
  });

  // The public card: its line inside the card, never a name.
  await buyer.goto(`/@${handle}`);
  const card = buyer.locator("[data-video-card]");
  const publicLine = card.getByText(/^Licensed exclusively until /);
  await expect(publicLine).toBeVisible();
  await atEveryWidth(buyer, testInfo, async () => {
    await expectNoHorizontalScroll(buyer);
    await expectInside(publicLine, card);
  });
  await context.close();

  // The creator's list and video page: the licensee's line inside the page.
  const main = page.locator("main");
  for (const path of ["/dashboard/videos", videoHref(videoId)]) {
    await page.goto(path);
    const creatorLine = main.getByText(/^Licensed exclusively to .+ until /);
    await expect(creatorLine).toBeVisible();
    await atEveryWidth(page, testInfo, async () => {
      await expectNoHorizontalScroll(page);
      await expectNoBareDollar(page);
      await expectInside(creatorLine, main);
    });
  }

  expect(errors).toEqual([]);
  expect(creatorErrors).toEqual([]);
});
