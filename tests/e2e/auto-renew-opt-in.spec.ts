import { expect, test } from "@playwright/test";
import { REQUEST_EMAIL_COPY } from "../../src/emails/request-copy";
import { formatPostDate } from "../../src/lib/format";
import { CHECKOUT_COPY } from "../../src/lib/licensing/checkout-copy";
import { INBOX_COPY } from "../../src/lib/licensing/inbox";
import { REQUEST_STATUS_COPY } from "../../src/lib/licensing/request-status";
import { RENEWAL_OPT_IN_COPY } from "../../src/lib/renewals/opt-in";
import { estimateRenewalDate } from "../../src/lib/renewals/reservation";
import { DAY_MS } from "../../src/lib/time";
import {
  licensePath,
  myLicensesPath,
  requestDetailPath,
} from "../../src/lib/urls";
import { readLatestEmail, readSignInCode } from "../helpers/read-latest-email";
import {
  BUYER_PHONE,
  buyerStatusUrl,
  choose,
  confirmInlineEmail,
  detailsEmail,
  FAKE_CHECKOUT_URL,
  fillDetails,
  hydrated,
  renewalBox,
  requestButton,
  sendCodeButton,
  tickTerms,
} from "./helpers/buyer";
import { holdReady } from "./helpers/checkout-hold";
import { collectConsoleErrors } from "./helpers/console";
import {
  approveInInbox,
  buyerKey,
  buyLicense,
  offerExclusive,
  publishDemoVideo,
} from "./helpers/flows";
import { expectNoBareDollar } from "./helpers/layout";
import { UTC_DAY } from "./helpers/licenses";
import { pressAndSettle, pressLocator } from "./helpers/press";
import { uniqueEmail } from "./helpers/sign-in";
import { cleanCreatedVideos } from "./helpers/videos";

// The auto-renewal opt-in at checkout (P22c; 01 J7.20, J13.1; 04 §9.36, §11.2; 05 §4.1, §4.3; 07 D114, D115, D134,
// D142) on chromium-desktop and webkit-iphone, auto-approve off, each test with its own creator offering Exclusive at
// ×3.00. The box: never for Standard, unticked for each exclusive term with the DRAFT disclosure, cleared by any change
// of choice. The inline code: no cookie before it is confirmed, then only the session's; a session gone before the
// press asks again. Then Checkout's line, /r's and request-received's, the creator's Renewal fact, the enrollment in
// license-approved and the buyer's displays. Without the box (J7.20) no cookie is ever set. Radios by keyboard.
test.use({ reducedMotion: "reduce" });
test.afterEach(cleanCreatedVideos);

const AGREED = "CA$5,197.50 (license CA$4,725.00 + service fee CA$472.50)";
const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The 1-year term's estimated end as the box prints it: today's, or tomorrow's when the run crosses 00:00 UTC. */
const renewalDays = () =>
  new RegExp(
    [0, DAY_MS]
      .map((ahead) =>
        formatPostDate(estimateRenewalDate(new Date(Date.now() + ahead), "y1")),
      )
      .map(escapeRe)
      .join("|"),
  );

test("J13.1: the box, the inline code and its cookies, auth_required, Checkout's line, the enrollment email and the displays", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  test.setTimeout(300_000);
  if (!baseURL) throw new Error("no baseURL");
  const since = Date.now();
  const { handle, shareUrl } = await publishDemoVideo(page);
  await offerExclusive(page);

  // A fresh, logged-out phone.
  const context = await browser.newContext({ baseURL, viewport: BUYER_PHONE });
  const buyer = await context.newPage();
  const errors = collectConsoleErrors(buyer);
  await buyer.goto(shareUrl);
  await hydrated(buyer);
  await choose(buyer, "use", "paid_social");
  await choose(buyer, "term", "y1");
  await choose(buyer, "territory", "worldwide");

  // Standard: no box. Exclusive + 1 year: unticked, with the disclosure at the quote's amounts and its renewal day.
  await expect(renewalBox(buyer)).toHaveCount(0);
  await choose(buyer, "exclusive", "true");
  const box = buyer.getByRole("checkbox", {
    name: "Renew automatically every year",
  });
  await expect(box).not.toBeChecked();
  const optIn = buyer.locator("[data-renewal-opt-in]");
  await expect(optIn).toContainText(`We'll charge this card ${AGREED} on `);
  await expect(optIn).toContainText(renewalDays());
  await expect(optIn).toContainText(
    "We email you 30 days, 7 days and 48 hours before each renewal.",
  );
  const terms = optIn.getByRole("link", {
    name: RENEWAL_OPT_IN_COPY.termsLinkLabel,
  });
  await expect(terms).toHaveAttribute("href", "/legal/terms#auto-renewal");
  await expect(terms).toHaveAttribute("target", "_blank");
  await choose(buyer, "term", "m6");
  await expect(
    buyer.getByRole("checkbox", { name: "Renew automatically every 6 months" }),
  ).not.toBeChecked();
  await choose(buyer, "term", "y1");

  // Ticked, then a new territory: the box clears and the code step closes.
  await box.check();
  await expect(sendCodeButton(buyer)).toBeVisible();
  await choose(buyer, "territory", "country");
  await expect(box).not.toBeChecked();
  await expect(sendCodeButton(buyer)).toHaveCount(0);
  await choose(buyer, "territory", "worldwide");

  // The code: no cookie after the tick or the send; once confirmed, only the session's, and the Email locked.
  const address = uniqueEmail(testInfo, "sam.lee");
  const typed = address
    .replace(/^sam\.lee/, "Sam.Lee")
    .replace(/@example\.com$/, "@Example.com");
  await fillDetails(buyer, { email: typed });
  await box.check();
  expect(await context.cookies()).toEqual([]);
  const sent = Date.now();
  await sendCodeButton(buyer).click();
  const code = buyer.getByLabel("6-digit code", { exact: true });
  await expect(code).toBeFocused();
  expect(await context.cookies()).toEqual([]);
  await code.fill(await readSignInCode(address, sent));
  await expect(
    buyer.getByText(`Email confirmed · ${address}`, { exact: true }),
  ).toBeVisible();
  await expect(detailsEmail(buyer)).toHaveValue(address);
  await expect(detailsEmail(buyer)).toHaveJSProperty("readOnly", true);
  const cookies = await context.cookies();
  expect(cookies.length).toBeGreaterThan(0);
  expect(
    cookies.map((c) => c.name).every((n) => n.startsWith("better-auth.")),
  ).toBe(true);
  await expect(
    buyer.getByText(
      "Renews every year for CA$5,197.50 unless you turn it off. A higher price comes with 45 days' notice.",
      { exact: true },
    ),
  ).toBeVisible();

  // The session ends before the press: asked to confirm again, back at Send; a new code confirms it.
  await context.clearCookies();
  await tickTerms(buyer);
  await pressLocator(requestButton(buyer));
  await expect(
    buyer.getByText(RENEWAL_OPT_IN_COPY.confirmFirst, { exact: true }),
  ).toBeVisible();
  await expect(sendCodeButton(buyer)).toBeFocused();
  await confirmInlineEmail(buyer, address);

  // Checkout's line, then Pay.
  await pressLocator(requestButton(buyer));
  await buyer.waitForURL(FAKE_CHECKOUT_URL);
  const requestId = buyer.url().split("/").at(-1) ?? "";
  const host = new URL(baseURL).host;
  await expect(
    buyer.getByText(
      new RegExp(
        `^Auto-renewal is on: CA\\$5,197\\.50 every year from ${UTC_DAY}\\. Turn it off any time at ${escapeRe(host)}/licenses\\.$`,
      ),
    ),
  ).toBeVisible();
  await holdReady(buyer);
  await pressAndSettle(buyer, CHECKOUT_COPY.pay("CA$5,197.50"));
  await expect(buyer.getByRole("heading", { level: 1 })).toHaveText(
    REQUEST_STATUS_COPY.waitingTitle(handle),
  );
  const pending = REQUEST_STATUS_COPY.autoRenewPending(handle);
  await expect(buyer.getByText(pending, { exact: true })).toBeVisible();
  await expectNoBareDollar(buyer);
  const statusUrl = buyerStatusUrl(buyer);
  // Off /r before its first 30 s refresh: WebKit cancels a refresh in flight and Next's fallback interrupts a goto.
  await buyer.goto("about:blank");
  const received = await readLatestEmail({
    to: address,
    template: "request-received",
    since,
  });
  expect(received.text).toContain(pending);

  // The creator sees the Renewal fact, then approves with one tap.
  await page.goto(requestDetailPath(requestId));
  await expect(
    page.getByText(INBOX_COPY.renewalFact, { exact: true }),
  ).toBeVisible();
  await approveInInbox(page);
  const approved = await readLatestEmail({
    to: address,
    template: "license-approved",
    since,
  });
  expect(approved.text).toContain(RENEWAL_OPT_IN_COPY.enrolledLead);
  expect(approved.text).toContain(`We'll charge your card ${AGREED} on `);
  expect(approved.text).toMatch(/\/licenses\/[0-9a-f-]{36}/);
  expect(approved.text).not.toContain(
    REQUEST_EMAIL_COPY.doesntRenewAutomatically,
  );

  // The buyer, still signed in: My licenses' row, then /l's Renewal block and Manage link.
  await buyer.goto(myLicensesPath);
  const row = buyer.locator("main").getByRole("listitem");
  await expect(row.getByText("Auto-renew on", { exact: true })).toBeVisible();
  await expect(row).toContainText(
    new RegExp(`Renews on ${UTC_DAY} · Auto-renewal on`),
  );
  await buyer.goto(licensePath(buyerKey(statusUrl)));
  const renewal = buyer.getByRole("region", { name: "Renewal" });
  await expect(renewal).toContainText(
    new RegExp(`Renews automatically on ${UTC_DAY} for CA\\$5,197\\.50\\.`),
  );
  await expect(
    buyer.getByRole("link", { name: "Manage in My licenses" }),
  ).toHaveAttribute("href", /^\/sign-in\?next=%2Flicenses%2F[0-9a-f-]{36}$/);
  await expectNoBareDollar(buyer);
  expect(errors).toEqual([]);
  await context.close();
});

test("J7.20: without the box no cookie is set on the license page, the checkout or /r, and license-approved says it doesn't renew", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(240_000);
  const since = Date.now();
  const { shareUrl } = await publishDemoVideo(page);
  await offerExclusive(page);
  const { context, email } = await buyLicense(browser, shareUrl, {
    use: "paid_social",
    term: "y1",
    territory: "worldwide",
    exclusive: true,
    email: uniqueEmail(testInfo, "buyer"),
  });
  // One context throughout: a cookie set on any of the three pages would still be here.
  expect(await context.cookies()).toEqual([]);
  await context.close();
  await approveInInbox(page);
  const approved = await readLatestEmail({
    to: email,
    template: "license-approved",
    since,
  });
  expect(approved.text).toContain(REQUEST_EMAIL_COPY.doesntRenewAutomatically);
  expect(approved.text).not.toContain(RENEWAL_OPT_IN_COPY.enrolledLead);
});
