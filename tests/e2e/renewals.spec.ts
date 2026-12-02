import { type Browser, expect, test } from "@playwright/test";
import { RENEWAL_EMAIL_COPY } from "../../src/emails/renewal-copy";
import {
  consentRecordsLabel,
  LICENSE_REQUEST_ORIGIN_LABELS,
  renewedByLabel,
  termLabel,
} from "../../src/lib/admin/labels";
import { ADMIN_TAB_LABELS } from "../../src/lib/admin/tabs";
import { formatLicenseDate, formatPostDate } from "../../src/lib/format";
import { computeEndsAt } from "../../src/lib/licensing/ends-at";
import { RENEWAL_COPY } from "../../src/lib/renewals/display";
import { DAY_MS, MINUTE_MS } from "../../src/lib/time";
import {
  creatorLicensePath,
  myLicensePath,
  myLicensesPath,
  verifyPath,
} from "../../src/lib/urls";
import { readLatestEmail } from "../helpers/read-latest-email";
import {
  adminRequestRow,
  adminRequestStatusText,
  adminRows,
  openAdminTab,
} from "./helpers/admin";
import {
  availabilityNotice,
  choose,
  hydrated,
  type LicenseChoice,
  radio,
  renewalBox,
} from "./helpers/buyer";
import { collectConsoleErrors } from "./helpers/console";
import {
  approveInInbox,
  buyLicense,
  offerExclusive,
  publishDemoVideo,
} from "./helpers/flows";
import { expectNoBareDollar } from "./helpers/layout";
import { expectMovementSucceeded } from "./helpers/licenses";
import { pressLocator } from "./helpers/press";
import {
  approvedChain,
  type ChainRows,
  chainFor,
  emailKeysFor,
  endsAtOf,
  licenseIdOf,
  ONE_YEAR_EXCLUSIVE,
  openChainDetails,
  RAISED_PRICE,
  raiseRenewalPrice,
  renewalPanel,
  runRenewalsCron,
  sendFakeCardUpdate,
  shiftLicense,
  visitor,
} from "./helpers/renewals";
import { ADMIN_STATE } from "./helpers/run";
import { uniqueEmail } from "./helpers/sign-in";
import { cleanCreatedVideos } from "./helpers/videos";

// Gate R (P22h; 01 S11; 07 D128 as amended by D142, D143; owner answers Q-239, Q-242, Q-245–Q-247): every renewal
// journey on the fake driver, on chromium-desktop and webkit-iphone. Each test has its own creator offering Exclusive at
// ×3.00, its own video and its own buyer at 390 × 844; the dev clock (scripts/dev-shift-license.ts) stands in for time
// and the renewals cron route for Vercel Cron. The cron runs every chain's due steps, and every renewal test (this
// file's, run in parallel, and the other project's) calls it, so another call may run this chain's step first: the
// journeys read their own chain's rows (chainFor, emailKeysFor), polling where that can happen, and never a global count.
// A higher price is notice and opt-out (Q-239: silence renews at it); a decline gives no hold (Q-242); the 30-day hold
// follows a renewal nobody paid.
test.use({ reducedMotion: "reduce" });
test.describe.configure({ timeout: 300_000 });
test.afterEach(cleanCreatedVideos);

const AGREED = "CA$5,197.50";
const NEW_TOTAL = RAISED_PRICE.total;

/** 01 §7 step 25's standard choice: Organic social repost · 30 days · One country → United States. */
const ORGANIC_30_US = {
  use: "organic_social",
  term: "d30",
  territory: "country",
  country: "US",
} as const satisfies LicenseChoice;

const need = (baseURL: string | undefined): string => {
  if (!baseURL) throw new Error("the cron call needs the config's baseURL");
  return baseURL;
};

/** The dev clock moves the chain so its term ends `endsIn` from now, then one renewals cron run. */
async function shiftAndRun(licenseId: string, endsIn: string, baseURL: string) {
  shiftLicense(licenseId, endsIn);
  await runRenewalsCron(baseURL);
}

/** The chain's one automatic renewal row once a cron run (this one or another) left it in `status`, and the chain. */
async function autoRowIn(licenseId: string, status: string) {
  let chain: ChainRows | undefined;
  const autoRow = (c: ChainRows) =>
    c.renewalRows.find(
      (r) => r.origin === "auto_renewal" && r.status === status,
    );
  await expect
    .poll(async () => {
      chain = await chainFor(licenseId);
      return autoRow(chain) !== undefined;
    })
    .toBe(true);
  const row = chain && autoRow(chain);
  if (!chain || !row) throw new Error("no automatic renewal row");
  return { row, chain };
}

const keysOf = async (licenseId: string) =>
  (await emailKeysFor(licenseId)).map((e) => e.key);

/** The chain's `slot` reminder, once a cron run sent it. */
async function expectReminderSent(licenseId: string, slot: "d7" | "h48") {
  const key = `renewal-reminder/${licenseId}/${slot}`;
  await expect
    .poll(
      async () =>
        (await emailKeysFor(licenseId)).find((e) => e.key === key)?.status,
    )
    .toBe("sent");
}

/** At the end the plan ends with no reservation (the buyer's own choice; Q-242, OQ-47). */
async function expectEndedWithoutHold(licenseId: string) {
  await expect
    .poll(async () => {
      const c = await chainFor(licenseId);
      return { status: c.plan.status, holds: c.reservations.length };
    })
    .toEqual({ status: "ended", holds: 0 });
}

/** Request `requestId`'s creator transfer, succeeded at `amountCents` (one per request). */
async function expectTransfer(requestId: string, amountCents: number) {
  const transfer = await expectMovementSucceeded(requestId, "creator_transfer");
  expect(transfer.amountCents).toBe(amountCents);
}

/** The admin's page in a context of its own (the setup's storage state). */
async function adminPage(browser: Browser) {
  const context = await browser.newContext({ storageState: ADMIN_STATE });
  return { context, page: await context.newPage() };
}

test("(a) J13.1, J13.5, J13.7, J13.8, J13.9, J13.10, J13.24, J12.7, A.2: an opted-in chain locks, reminds at 7 days and renews on its renewal date", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  const base = need(baseURL);
  const email = uniqueEmail(testInfo, "renew-a");
  const { shareUrl, licenseId, bought, buyer } = await approvedChain(
    page,
    browser,
    email,
  );
  const errors = collectConsoleErrors(buyer);
  const term1 = (await chainFor(licenseId)).terms[0];
  if (!term1?.endsAt) throw new Error("no first term");
  const renewalDay = formatPostDate(term1.endsAt);

  await test.step("(a) · J13.1, J13.5 the opt-in: one auto_renew_on consent, My licenses reads Auto-renew on", async () => {
    const c = await chainFor(licenseId);
    expect(c.plan).toMatchObject({ status: "active", autoRenew: true });
    expect(c.consents.filter((x) => x.kind === "auto_renew_on")).toHaveLength(
      1,
    );
    await buyer.goto(myLicensesPath);
    const row = buyer.locator("main").getByRole("listitem");
    await expect(row.getByText("Auto-renew on", { exact: true })).toBeVisible();
    await expect(row).toContainText(
      `Renews on ${renewalDay} · Auto-renewal on`,
    );
    await expect(row).toContainText("Exclusive");
  });

  let since = Date.now();
  await test.step("(a) · J13.8 45 days before the end the row opens at the locked CA$5,197.50 and renewal-locked goes out", async () => {
    await shiftAndRun(licenseId, "44d", base);
    const { row } = await autoRowIn(licenseId, "renewal_pending");
    expect(row.amountTotalCents).toBe(519_750);
    expect(await keysOf(licenseId)).toContain(`renewal-locked/${row.id}`);
    const day = formatPostDate(await endsAtOf(licenseId));
    const locked = await readLatestEmail({
      to: email,
      template: "renewal-locked",
      since,
    });
    expect(locked.subject).toBe(RENEWAL_EMAIL_COPY.locked.subject(AGREED, day));
    expect(locked.text).toContain(myLicensePath(licenseId));
  });

  await test.step("(a) · J13.9 8 days before: the 7-day reminder with the renewal facts; no 48-hour or 30-day one", async () => {
    since = Date.now();
    await shiftAndRun(licenseId, "8d", base);
    await expectReminderSent(licenseId, "d7");
    const keys = await keysOf(licenseId);
    expect(keys).not.toContain(`renewal-reminder/${licenseId}/h48`);
    expect(keys).not.toContain(`renewal-reminder/${licenseId}/d30`);
    const reminder = await readLatestEmail({
      to: email,
      template: "renewal-reminder",
      since,
    });
    for (const words of [
      "Renews on",
      "Auto-renewal",
      `${AGREED} (license CA$4,725.00 + service fee CA$472.50)`,
      myLicensePath(licenseId),
    ]) {
      expect(reminder.text).toContain(words);
    }
  });

  // The renewal and the term it issued, kept for the steps after the charge.
  let renewal: ChainRows["renewalRows"][number] | undefined;
  let term2: ChainRows["terms"][number] | undefined;
  await test.step("(a) · J13.10, J13.24 on the renewal date: charged once, a contiguous year, one creator transfer, nothing twice", async () => {
    since = Date.now();
    await shiftAndRun(licenseId, "3h", base);
    const { row, chain } = await autoRowIn(licenseId, "approved");
    expect(row.paymentIntentId).toBe(`pi_fake_${row.id}`);
    expect(row.stripeAttempt).toBe(1);
    const [first, second] = chain.terms;
    if (!first?.endsAt || !second) throw new Error("no second term");
    expect(second.startsAt.getTime()).toBe(first.endsAt.getTime());
    expect(second.endsAt?.getTime()).toBe(
      computeEndsAt(second.startsAt, "y1")?.getTime(),
    );
    expect(second).toMatchObject({ exclusive: true, requestId: row.id });
    await expectTransfer(row.id, 472_500);
    renewal = row;
    term2 = second;
    await runRenewalsCron(base);
    const again = await chainFor(licenseId);
    expect(
      again.renewalRows.filter((r) => r.status === "approved"),
    ).toHaveLength(1);
    expect(again.terms).toHaveLength(2);
    expect(
      (await keysOf(licenseId)).filter(
        (k) => k === `renewal-succeeded/${row.id}`,
      ),
    ).toHaveLength(1);
  });

  await test.step("(a) · J13.7, J13.10 the receipt, its /l page and the public record of the upcoming term", async () => {
    if (!term2) throw new Error("no second term");
    const receipt = await readLatestEmail({
      to: email,
      template: "renewal-succeeded",
      since,
    });
    expect(receipt.text).toContain(AGREED);
    const lPath = receipt.html.match(/\/l\/[A-Za-z0-9_-]+/)?.[0];
    if (!lPath) throw new Error("the receipt has no /l link");
    await buyer.goto(lPath);
    await expect(buyer.getByRole("heading", { level: 1 })).toContainText(
      "Starts on",
    );
    await expect(buyer.locator("main")).toContainText(
      `Renewal of ${term1.code}`,
    );
    await expect(
      buyer.getByRole("link", { name: "Manage in My licenses" }),
    ).toBeVisible();
    await expect(
      buyer.getByRole("link", { name: /Download original/ }),
    ).toHaveCount(0);
    await expectNoBareDollar(buyer);
    await buyer.goto(verifyPath(term2.code));
    await expect(
      buyer.getByRole("heading", { level: 1, name: "Upcoming" }),
    ).toBeVisible();
    await expect(buyer.locator("main")).toContainText("Starts on");
    await expect(buyer.locator("main")).toContainText("Renewal of");
    await expect(buyer.locator("main")).not.toContainText("CA$");
  });

  await test.step("(a) · J13.5, J13.10 My licenses: the running term names the next, which is Upcoming", async () => {
    if (!term2) throw new Error("no second term");
    const startDay = formatPostDate(term2.startsAt);
    await buyer.goto(myLicensesPath);
    await expect(
      buyer
        .locator("main")
        .getByText(`Next term ${term2.code} starts on ${startDay}.`, {
          exact: true,
        }),
    ).toBeVisible();
    await expect(
      buyer.locator(`main a[href="${myLicensePath(term2.id)}"]`),
    ).toContainText("Upcoming");
    await expectNoBareDollar(buyer);
    await buyer.goto("about:blank");
    expect(errors).toEqual([]);
  });

  await test.step("(a) · J12.7 the paid upcoming term keeps the video licensed exclusively until its end", async () => {
    if (!term2?.endsAt) throw new Error("no second term");
    const other = await visitor(browser, shareUrl);
    await expect(availabilityNotice(other.page)).toContainText(
      `This video is licensed exclusively until ${formatPostDate(term2.endsAt)}.`,
    );
    await expect(other.page.locator("#license-form")).toHaveCount(0);
    await other.context.close();
  });

  await test.step("(a) · J13.10 the creator: History's Renewed row, then Paid out; both terms on the chain's page", async () => {
    const history = () =>
      page.locator("[data-inbox-row]").filter({ hasText: "Renewed · You get" });
    await page.goto("/dashboard?view=history");
    await expect(history()).toContainText("Renewed · You get CA$4,725.00");
    await page.reload();
    await expect(history()).toContainText("Paid out");
    await page.goto(creatorLicensePath(licenseId));
    await expect(page.locator("main")).toContainText(term1.code);
    await expect(page.locator("main")).toContainText(term2?.code ?? "");
    await expectNoBareDollar(page);
  });

  await test.step("(a) · A.2 the admin: the renewal row's origin, and both terms' Type, Term, Renewal and Consents", async () => {
    if (!renewal || !term2?.endsAt) throw new Error("no renewal");
    const consents = consentRecordsLabel(
      (await chainFor(licenseId)).consents.length,
    );
    const admin = await adminPage(browser);
    await openAdminTab(admin.page, "requests", [renewal.id]);
    const request = adminRequestRow(admin.page, renewal.id);
    await expect(request).toContainText(
      LICENSE_REQUEST_ORIGIN_LABELS.auto_renewal,
    );
    await expect(request).toContainText("Exclusive");
    await expect(request).toContainText(AGREED);
    await expect(request).toContainText(adminRequestStatusText("approved"));
    await openAdminTab(admin.page, "licenses", [term1.requestId, renewal.id]);
    const licenses = adminRows(admin.page, ADMIN_TAB_LABELS.licenses);
    // By the code cell: term 1's Renewal cell names term 2's code too.
    const rowOf = (code: string) =>
      licenses.filter({ has: admin.page.getByText(code, { exact: true }) });
    const upcoming = rowOf(term2.code);
    await expect(upcoming).toContainText("Upcoming");
    await expect(upcoming).toContainText("Exclusive");
    await expect(upcoming).toContainText(termLabel(2));
    await expect(upcoming).toContainText(
      RENEWAL_COPY.creator.on(formatPostDate(term2.endsAt)),
    );
    await expect(upcoming).toContainText(consents);
    const first = rowOf(term1.code);
    await expect(first).toContainText("Valid");
    await expect(first).toContainText(termLabel(1));
    await expect(first).toContainText(renewedByLabel(term2.code));
    await expect(first).toContainText(consents);
    await admin.context.close();
  });
  await bought.context.close();
});

test("(b) J13.15, J13.21: a higher price declined (Not now first) turns auto-renewal off; the end gives no hold and the video opens", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  const base = need(baseURL);
  const email = uniqueEmail(testInfo, "renew-b");
  const { shareUrl, licenseId, bought, buyer } = await approvedChain(
    page,
    browser,
    email,
  );
  const errors = collectConsoleErrors(buyer);
  const since = Date.now();

  await test.step("(b) · J13.21, J13.15 the creator raises the price with 45 days' notice; the buyer is told at once", async () => {
    const editor = await raiseRenewalPrice(page, licenseId);
    await expect(editor.getByRole("status")).toContainText(
      `Saved. The buyer pays ${NEW_TOTAL} from their renewal on`,
    );
    await expect(page.locator("main")).not.toContainText(email);
    await readLatestEmail({
      to: email,
      template: "renewal-price-proposed",
      since,
    });
  });

  const panel = renewalPanel(buyer);
  await test.step("(b) · J13.15 Not now on the decline notice decides nothing", async () => {
    await buyer.goto(myLicensePath(licenseId));
    await expect(panel).toContainText(`will be charged ${NEW_TOTAL}.`);
    await pressLocator(panel.getByRole("button", { name: "Decline" }));
    const sheet = buyer.getByRole("alertdialog");
    await expect(sheet).toContainText("Decline the new renewal price?");
    await expect(sheet.getByRole("button", { name: "Not now" })).toBeFocused();
    await pressLocator(sheet.getByRole("button", { name: "Not now" }));
    await expect(sheet).toHaveCount(0);
    await expect(panel).toContainText(`will be charged ${NEW_TOTAL}.`);
    const c = await chainFor(licenseId);
    expect(c.plan.autoRenew).toBe(true);
    expect(c.consents.map((x) => x.kind)).not.toContain("price_declined");
    expect(
      (await keysOf(licenseId)).filter((k) =>
        k.startsWith("renewal-price-response/"),
      ),
    ).toEqual([]);
  });

  await test.step("(b) · J13.15 Decline and turn off auto-renewal: the consent, auto-renewal off, one response, no charge", async () => {
    await pressLocator(panel.getByRole("button", { name: "Decline" }));
    await pressLocator(
      buyer
        .getByRole("alertdialog")
        .getByRole("button", { name: "Decline and turn off auto-renewal" }),
    );
    await expect(
      buyer.getByText("New price declined. Auto-renewal is off.").first(),
    ).toBeVisible();
    await expect(panel).toContainText(
      `You declined the new price, so auto-renewal turned off. You can still renew at ${NEW_TOTAL}.`,
    );
    await expectNoBareDollar(buyer);
    const c = await chainFor(licenseId);
    expect(c.plan).toMatchObject({
      autoRenew: false,
      offReason: "price_increase_declined",
    });
    expect(c.consents.filter((x) => x.kind === "price_declined")).toEqual([
      { kind: "price_declined", textVersion: "price-decline-v2" },
    ]);
    expect(c.renewalRows).toEqual([]);
    const keys = await keysOf(licenseId);
    expect(
      keys.filter((k) => k.startsWith("renewal-price-response/")),
    ).toHaveLength(1);
    expect(keys.filter((k) => k.startsWith("auto-renew-changed/"))).toEqual([]);
    await buyer.goto("about:blank");
    expect(errors).toEqual([]);
  });

  await test.step("(b) · J13.15 (Q-242) the end: the plan ends with no reservation and the video opens", async () => {
    await shiftAndRun(licenseId, "-1h", base);
    await expectEndedWithoutHold(licenseId);
    const other = await visitor(browser, shareUrl);
    await expect(other.page.locator("#license-form")).toHaveCount(1);
    await other.context.close();
  });
  await bought.context.close();
});

test("(c) J13.18: turning auto-renewal off needs the warning, detaches the card, and the end opens the video with no hold", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  const base = need(baseURL);
  const email = uniqueEmail(testInfo, "renew-c");
  const { shareUrl, handle, licenseId, bought, buyer } = await approvedChain(
    page,
    browser,
    email,
  );
  const errors = collectConsoleErrors(buyer);
  const endDay = formatPostDate(await endsAtOf(licenseId));
  const panel = renewalPanel(buyer);
  const turnOff = panel.getByRole("button", { name: "Turn off auto-renewal" });

  await test.step("(c) · J13.18 the warning; Keep it on changes nothing", async () => {
    await buyer.goto(myLicensePath(licenseId));
    await pressLocator(turnOff);
    const sheet = buyer.getByRole("alertdialog");
    await expect(sheet).toContainText("Turn off auto-renewal?");
    await expect(sheet).toContainText(
      `Your license stays valid until ${endDay}. After that, @${handle} can license this video to others right away.`,
    );
    await expect(sheet).toContainText(
      "Because you're turning it off yourself, we won't hold the video for you after your license ends.",
    );
    await pressLocator(sheet.getByRole("button", { name: "Keep it on" }));
    await expect(sheet).toHaveCount(0);
    await expect(panel).toContainText(`Renews on ${endDay} · Auto-renewal on`);
    const c = await chainFor(licenseId);
    expect(c.plan.autoRenew).toBe(true);
    expect(c.consents.map((x) => x.kind)).not.toContain("auto_renew_off");
  });

  await test.step("(c) · J13.18 confirmed: the consent, the email, auto-renewal off, the card detached", async () => {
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
    await expect(panel).toContainText(/You turned off auto-renewal on /);
    const changed = await readLatestEmail({
      to: email,
      template: "auto-renew-changed",
      since,
    });
    expect(changed.subject).toBe(
      RENEWAL_EMAIL_COPY.autoRenewChanged.subject.off,
    );
    const c = await chainFor(licenseId);
    expect(c.plan).toMatchObject({
      autoRenew: false,
      offReason: "buyer_turned_off",
    });
    expect(c.consents.filter((x) => x.kind === "auto_renew_off")).toEqual([
      { kind: "auto_renew_off", textVersion: "auto-renew-off-v1" },
    ]);
    await expect
      .poll(async () => (await chainFor(licenseId)).plan.paymentMethodId)
      .toBeNull();
    await expectNoBareDollar(buyer);
    await buyer.goto("about:blank");
    expect(errors).toEqual([]);
  });

  await test.step("(c) · J13.18 the end: the plan ends, no reservation, and another buyer's standard request goes through", async () => {
    await shiftAndRun(licenseId, "-1h", base);
    await expectEndedWithoutHold(licenseId);
    await buyer.goto(myLicensePath(licenseId));
    await expect(panel).toContainText(/Ended on /);
    const other = await visitor(browser, shareUrl);
    await hydrated(other.page);
    await expect(availabilityNotice(other.page)).toHaveCount(0);
    await choose(other.page, "term", "y1");
    await expect(radio(other.page, "exclusive", "true")).toBeEnabled();
    await other.context.close();
    const e = await buyLicense(browser, shareUrl, {
      ...ORGANIC_30_US,
      email: uniqueEmail(testInfo, "renew-e"),
    });
    await e.context.close();
  });
  await bought.context.close();
});

test("(d) J13.12, J13.13: a card awaiting reconfirmation stops the off-session try; Pay now renews; no hold at the end", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  const base = need(baseURL);
  const email = uniqueEmail(testInfo, "renew-d");
  const { licenseId, bought, buyer } = await approvedChain(
    page,
    browser,
    email,
  );
  const errors = collectConsoleErrors(buyer);

  let since = Date.now();
  await test.step("(d) · J13.12 the network's card update before the slot: the charge needs the buyer, one email", async () => {
    await shiftAndRun(licenseId, "44d", base);
    await shiftAndRun(licenseId, "8d", base);
    await sendFakeCardUpdate(buyer, licenseId);
    expect(
      (await chainFor(licenseId)).plan.cardReconfirmRequiredAt,
    ).not.toBeNull();
    since = Date.now();
    await shiftAndRun(licenseId, "3h", base);
    let row: ChainRows["renewalRows"][number] | undefined;
    await expect
      .poll(async () => {
        row = (await chainFor(licenseId)).renewalRows[0];
        return row?.buyerActionAt ?? null;
      })
      .not.toBeNull();
    if (!row) throw new Error("no renewal row");
    expect(row).toMatchObject({
      status: "renewal_pending",
      paymentIntentId: null,
    });
    const rowId = row.id;
    const failedKeys = (await keysOf(licenseId)).filter((k) =>
      k.startsWith(`renewal-payment-failed/${rowId}/`),
    );
    expect(failedKeys).toHaveLength(1);
    const failed = await readLatestEmail({
      to: email,
      template: "renewal-payment-failed",
      since,
    });
    expect(failed.text).toContain("Pay by");
    expect(failed.text).toContain(myLicensePath(licenseId));
    await runRenewalsCron(base);
    const { row: after } = await autoRowIn(licenseId, "renewal_pending");
    expect(after.stripeAttempt).toBe(row.stripeAttempt);
    expect(
      (await keysOf(licenseId)).filter((k) =>
        k.startsWith(`renewal-payment-failed/${rowId}/`),
      ),
    ).toEqual(failedKeys);
  });

  await test.step("(d) · J13.13 Pay now on the fake checkout pays the renewal", async () => {
    await buyer.goto(myLicensePath(licenseId));
    const panel = renewalPanel(buyer);
    await expect(panel).toContainText("Payment needed");
    await expect(panel).toContainText(
      /Your renewal payment didn't go through\. Pay by .+ to keep your license\./,
    );
    await expectNoBareDollar(buyer);
    since = Date.now();
    await buyer.getByRole("button", { name: `Pay now · ${AGREED}` }).click();
    await buyer.getByRole("button", { name: `Pay ${AGREED}` }).click();
    const startsOn = formatLicenseDate(await endsAtOf(licenseId));
    await expect(
      buyer
        .locator("main")
        .getByText(`Renewal paid. Your new term starts on ${startsOn}.`, {
          exact: true,
        }),
    ).toBeVisible();
    await readLatestEmail({ to: email, template: "renewal-succeeded", since });
    const c = await chainFor(licenseId);
    expect(c.renewalRows[0]?.status).toBe("approved");
    expect(c.terms).toHaveLength(2);
    expect(c.plan.cardReconfirmRequiredAt).toBeNull();
    await buyer.goto("about:blank");
    expect(errors).toEqual([]);
  });

  await test.step("(d) · J13.12 the end: no reservation, the new term runs, auto-renewal stays on", async () => {
    await shiftAndRun(licenseId, "-1h", base);
    const c = await chainFor(licenseId);
    expect(c.reservations).toEqual([]);
    expect(c.plan).toMatchObject({ status: "active", autoRenew: true });
    expect(c.terms[1]?.startsAt.getTime()).toBeLessThanOrEqual(Date.now());
  });
  await bought.context.close();
});

test("(d′) J13.20, J13.14, J12.7: a renewal nobody paid holds the video 30 days; Renew for starts a new term at payment", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  const base = need(baseURL);
  const email = uniqueEmail(testInfo, "renew-hold");
  const { shareUrl, licenseId, bought, buyer } = await approvedChain(
    page,
    browser,
    email,
  );
  const since = Date.now();
  let holdUntil = "";

  await test.step("(d′) · J13.14, J13.20 the card needs the buyer, nobody pays; at the end the 30-day hold starts", async () => {
    await shiftAndRun(licenseId, "44d", base);
    await sendFakeCardUpdate(buyer, licenseId);
    await shiftAndRun(licenseId, "3h", base);
    await autoRowIn(licenseId, "renewal_pending");
    await shiftAndRun(licenseId, "-1h", base);
    let c: ChainRows | undefined;
    await expect
      .poll(async () => {
        c = await chainFor(licenseId);
        return c.reservations.length;
      })
      .toBe(1);
    if (!c) throw new Error("no chain");
    const end = c.terms[0]?.endsAt;
    if (!end) throw new Error("no first term");
    expect(c.reservations[0]).toMatchObject({
      status: "active",
      reason: "payment_failed",
      amountTotalCents: 519_750,
    });
    expect(c.reservations[0]?.startsAt.getTime()).toBe(end.getTime());
    expect(c.reservations[0]?.endsAt.getTime()).toBe(
      end.getTime() + 30 * DAY_MS,
    );
    expect(c.plan.status).toBe("reserved");
    holdUntil = formatPostDate(new Date(end.getTime() + 30 * DAY_MS));
    await readLatestEmail({
      to: email,
      template: "renewal-reservation-started",
      since,
    });
  });

  await test.step("(d′) · J13.20, J12.7 the hold blocks every other buyer and the creator's price, and charges nothing", async () => {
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
    await expect(other.page.locator("#license-form")).toHaveCount(0);
    await other.context.close();
    await openChainDetails(page, licenseId);
    await expect(page.locator("main")).toContainText(
      "The renewal price is locked while the video is reserved.",
    );
    await expect(page.getByLabel("New renewal price")).toHaveCount(0);
    await runRenewalsCron(base);
    expect(
      (await chainFor(licenseId)).renewalRows.filter((r) => r.paymentIntentId),
    ).toEqual([]);
  });

  await test.step("(d′) · J13.20 Renew for: the new term starts at payment, the hold converts, the creator is paid", async () => {
    const errors = collectConsoleErrors(buyer);
    await buyer.goto(myLicensePath(licenseId));
    const panel = renewalPanel(buyer);
    await expect(panel).toContainText("We're holding this video for you");
    await pressLocator(
      panel.getByRole("button", { name: `Renew for ${AGREED}` }),
    );
    await buyer.getByRole("button", { name: `Pay ${AGREED}` }).click();
    await expect(
      buyer
        .locator("main")
        .getByText("Renewal paid. Your new term starts today.", {
          exact: true,
        }),
    ).toBeVisible();
    const paidAt = Date.now();
    const c = await chainFor(licenseId);
    const manual = c.renewalRows.find((r) => r.origin === "manual_renewal");
    expect(manual).toMatchObject({
      status: "approved",
      amountTotalCents: 519_750,
    });
    expect(c.reservations[0]?.status).toBe("converted");
    expect(c.plan.status).toBe("active");
    const second = c.terms[1];
    if (!second?.endsAt || !manual) throw new Error("no second term");
    expect(Math.abs(second.startsAt.getTime() - paidAt)).toBeLessThan(
      2 * MINUTE_MS,
    );
    expect(second.endsAt.getTime()).toBe(
      computeEndsAt(second.startsAt, "y1")?.getTime(),
    );
    await expectTransfer(manual.id, 472_500);
    await expectNoBareDollar(buyer);
    await buyer.goto("about:blank");
    expect(errors).toEqual([]);
    const other = await visitor(browser, shareUrl);
    await expect(availabilityNotice(other.page)).toContainText(
      /This video is licensed exclusively until /,
    );
    await other.context.close();
    const admin = await adminPage(browser);
    await openAdminTab(admin.page, "requests", [manual.id]);
    await expect(adminRequestRow(admin.page, manual.id)).toContainText(
      LICENSE_REQUEST_ORIGIN_LABELS.manual_renewal,
    );
    await admin.context.close();
  });
  await bought.context.close();
});

test("(e) J13.15, J13.11 (Q-239): a higher price nobody answered renews at the new price after the notice and the 7-day reminder", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  const base = need(baseURL);
  const email = uniqueEmail(testInfo, "renew-silent");
  const { licenseId, bought } = await approvedChain(page, browser, email);
  let since = Date.now();

  await test.step("(e) · J13.15 the notice reaches the buyer, who does nothing", async () => {
    await raiseRenewalPrice(page, licenseId);
    await readLatestEmail({
      to: email,
      template: "renewal-price-proposed",
      since,
    });
  });

  await test.step("(e) · J13.8, J13.15 at the lock the row opens at CA$5,775.00", async () => {
    since = Date.now();
    await shiftAndRun(licenseId, "44d", base);
    const { row } = await autoRowIn(licenseId, "renewal_pending");
    expect(row.amountTotalCents).toBe(577_500);
    const locked = await readLatestEmail({
      to: email,
      template: "renewal-locked",
      since,
    });
    expect(locked.subject).toBe(
      RENEWAL_EMAIL_COPY.locked.subject(
        NEW_TOTAL,
        formatPostDate(await endsAtOf(licenseId)),
      ),
    );
  });

  await test.step("(e) · J13.11, J13.15 the 7-day reminder states the new price; the renewal date charges it", async () => {
    since = Date.now();
    await shiftAndRun(licenseId, "8d", base);
    const reminder = await readLatestEmail({
      to: email,
      template: "renewal-reminder",
      since,
    });
    expect(reminder.text).toContain(NEW_TOTAL);
    await shiftAndRun(licenseId, "3h", base);
    const { row, chain } = await autoRowIn(licenseId, "approved");
    expect(row.amountTotalCents).toBe(577_500);
    expect(chain.plan.autoRenew).toBe(true);
    expect(chain.consents.map((x) => x.kind)).not.toContain("price_declined");
    expect(chain.terms).toHaveLength(2);
    await expectTransfer(row.id, 525_000);
  });
  await bought.context.close();
});

test("(g) J13.1, J13.8, J13.9, J13.10: a 30-day exclusive chain locks at its start, reminds at 7 days only and renews on its renewal date", async ({
  page,
  browser,
  baseURL,
}, testInfo) => {
  const base = need(baseURL);
  const email = uniqueEmail(testInfo, "renew-g");
  const choice = { ...ONE_YEAR_EXCLUSIVE, term: "d30" } as const;
  const { shareUrl } = await publishDemoVideo(page);
  await offerExclusive(page);

  await test.step("(g) · J13.1 the box reads every 30 days, with the 7-day and 48-hour reminders", async () => {
    const look = await visitor(browser, shareUrl);
    await hydrated(look.page);
    await choose(look.page, "use", choice.use);
    await choose(look.page, "term", choice.term);
    await choose(look.page, "exclusive", "true");
    await choose(look.page, "territory", choice.territory);
    await expect(renewalBox(look.page)).toHaveAccessibleName(
      "Renew automatically every 30 days",
    );
    await expect(look.page.locator("[data-renewal-opt-in]")).toContainText(
      "7 days and 48 hours",
    );
    await look.context.close();
  });

  const since = Date.now();
  const bought = await buyLicense(browser, shareUrl, { ...choice, email });
  await approveInInbox(page);
  const licenseId = await licenseIdOf(bought.requestId);

  await test.step("(g) · J13.8 license-approved states the locked price; the row opens at the term's start with no renewal-locked", async () => {
    const approved = await readLatestEmail({
      to: email,
      template: "license-approved",
      since,
    });
    expect(approved.text).toMatch(
      /Your renewal price for .+ is locked at CA\$[\d,]+\.\d{2}\./,
    );
    await runRenewalsCron(base);
    const { row } = await autoRowIn(licenseId, "renewal_pending");
    expect(row.amountTotalCents).toBeGreaterThan(0);
    expect(
      (await keysOf(licenseId)).filter((k) => k.startsWith("renewal-locked/")),
    ).toEqual([]);
  });

  await test.step("(g) · J13.9 8 days before: the 7-day reminder, never a 30-day one", async () => {
    await shiftAndRun(licenseId, "8d", base);
    await expectReminderSent(licenseId, "d7");
    expect(await keysOf(licenseId)).not.toContain(
      `renewal-reminder/${licenseId}/d30`,
    );
  });

  await test.step("(g) · J13.10 on the renewal date: a new 30-day term, the receipt's lock line, the creator transfer", async () => {
    const paidSince = Date.now();
    await shiftAndRun(licenseId, "3h", base);
    const { row, chain } = await autoRowIn(licenseId, "approved");
    const [first, second] = chain.terms;
    if (!first?.endsAt || !second) throw new Error("no second term");
    expect(second.startsAt.getTime()).toBe(first.endsAt.getTime());
    expect(second.endsAt?.getTime()).toBe(
      computeEndsAt(second.startsAt, "d30")?.getTime(),
    );
    expect(row.renewsLicenseId).toBe(first.id);
    const receipt = await readLatestEmail({
      to: email,
      template: "renewal-succeeded",
      since: paidSince,
    });
    expect(receipt.text).toMatch(/Your renewal price for .+ is locked at /);
    await expectTransfer(row.id, row.licensePriceCents);
    expect(await keysOf(licenseId)).not.toContain(
      `renewal-reminder/${licenseId}/d30`,
    );
  });
  await bought.context.close();
});
