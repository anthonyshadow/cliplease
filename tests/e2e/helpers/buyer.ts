import { expect, type Page, type Route } from "@playwright/test";
import type { RateOptionKey } from "../../../src/lib/domain/values";
import { CHECKOUT_COPY } from "../../../src/lib/licensing/checkout-copy";
import { LICENSE_PAGE_COPY } from "../../../src/lib/licensing/license-page";
import { normalizeEmail } from "../../../src/lib/validation/email";
import { readSignInCode } from "../../helpers/read-latest-email";
import {
  isServerAction,
  pressAndSettle,
  pressLocator,
  requestEnded,
} from "./press";

// A buyer on the license page (S01, 05 §4.1): its choices, "Your details" and the PriceBar's button.

/** A buyer's phone, logged out (05 §4.1's frame). */
export const BUYER_PHONE = { width: 390, height: 844 };

export const radio = (page: Page, group: string, key: string) =>
  page.locator(`input[type="radio"][name="${group}"][value="${key}"]`);

/** An OptionTile (`[data-option-tile]`) by its radio. */
export const optionTile = (page: Page, group: string, key: string) =>
  page.locator("[data-option-tile]").filter({ has: radio(page, group, key) });

/** Checks a radio from the keyboard: on the iPhone a click near the bottom can land on the fixed bar. */
export async function choose(page: Page, group: string, key: string) {
  const input = radio(page, group, key);
  await input.focus();
  await input.press("Space");
  await expect(input).toBeChecked();
}

/** The page has hydrated: the hidden timeZone is filled after mount. */
export const hydrated = (page: Page) =>
  expect(page.locator('input[name="timeZone"]')).not.toHaveValue("");

/** The notice for this width: the page holds one copy for each side of lg (owner answer Q-169). */
export const availabilityNotice = (page: Page) =>
  page.locator("[data-availability-notice]:visible");

/** "License type. Who else can use it?", shown only while the creator offers exclusive licenses. */
export const licenseTypeGroup = (page: Page) =>
  page.getByRole("group", { name: /^License type\./ });

/** The PriceBar's button: "Choose a country", then "Request license · {total}". */
export const requestButton = (page: Page) =>
  page.locator("[data-pricebar]").getByRole("button");

/** Paid social ads · 1 year · Worldwide: CA$1,732.50 at the demo base (07 D79's golden). */
export async function chooseDemoSelection(page: Page) {
  await choose(page, "use", "paid_social");
  await choose(page, "term", "y1");
  await choose(page, "territory", "worldwide");
}

/** The licensee every helper fills in unless given one. */
export const E2E_LICENSEE = "Daily Laughs Media LLC";

/** The /r link the buyer comes back to: the page's address without the Checkout return's session_id. */
export const buyerStatusUrl = (page: Page) =>
  page.url().replace(/&session_id=[^&]*$/, "");

/** The license form ("Your details", #license-form): its Email, apart from the auto-renewal block's own (Q-222). */
export const detailsForm = (page: Page) => page.locator("#license-form");

/** Your details' Email field. */
export const detailsEmail = (page: Page) =>
  detailsForm(page).getByLabel("Email", { exact: true });

/** The terms checkbox: an exclusive page also has the auto-renewal box (P22c). */
export const termsBox = (page: Page) =>
  page.locator('input[name="acceptTerms"]');

/** Ticks the terms by keyboard, as a buyer who has filled in the details. */
export async function tickTerms(page: Page) {
  const terms = termsBox(page);
  await terms.focus();
  await terms.press("Space");
}

/** Fills "Your details" with a valid `licensee`, name and `email`; the terms stay unticked. */
export async function fillDetails(
  page: Page,
  {
    email = "Ana.Buyer@Studio.COM",
    licensee = E2E_LICENSEE,
  }: { email?: string; licensee?: string } = {},
) {
  await page.getByLabel("Licensed to", { exact: true }).fill(licensee);
  await page.getByLabel("Your name", { exact: true }).fill("Sam Lee");
  await detailsEmail(page).fill(email);
}

/** RenewalOptIn's box, whatever the term's interval (04 §9.36). */
export const renewalBox = (page: Page) =>
  page.getByRole("checkbox", { name: /^Renew automatically / });

/** InlineEmailCode's Send code. */
export const sendCodeButton = (page: Page) =>
  page.getByRole("button", { name: "Send code", exact: true });

/**
 * Sends the inline code to the Email already typed and enters it as one fill (a paste): the 6th digit verifies, and the
 * block reads "Email confirmed · {address}". `email` is the address as typed; the code goes to its stored form.
 */
export async function confirmInlineEmail(page: Page, email: string) {
  const address = normalizeEmail(email);
  const since = Date.now();
  await sendCodeButton(page).click();
  const code = page.getByLabel("6-digit code", { exact: true });
  await expect(code).toBeFocused();
  await code.fill(await readSignInCode(address, since));
  await expect(
    page.getByText(`Email confirmed · ${address}`, { exact: true }),
  ).toBeVisible();
}

/** Ticks the auto-renewal box and confirms `email` (P22c): the box on, Your details' Email locked to the session's. */
export async function turnOnAutoRenew(page: Page, email: string) {
  await renewalBox(page).check();
  await confirmInlineEmail(page, email);
}

/** The fake checkout's page for a new request (07 D35). */
export const FAKE_CHECKOUT_URL = /\/dev\/fake-checkout\/[0-9a-f-]{36}$/;

/** The fake checkout's Pay button. */
export const payButton = (page: Page) =>
  page.getByRole("button", { name: /^Pay CA\$/ });

/** Presses Request license with a total the server didn't quote (07 D31), and waits for the refusal. */
export async function requestWithStaleTotal(page: Page) {
  await page
    .locator('input[name="expectedTotalCents"]')
    .evaluate((input: HTMLInputElement) => {
      input.value = "1";
    });
  const refused = requestEnded(page, isServerAction);
  await pressLocator(requestButton(page));
  await refused;
}

/**
 * Holds every Server Action call from now on, so the page stays pending while the test looks at it. The returned
 * release lets them go and drops the route (routing turns the browser's HTTP cache off).
 */
export async function holdServerActions(page: Page) {
  const { promise, resolve } = Promise.withResolvers<void>();
  const hold = async (route: Route) => {
    if (isServerAction(route.request())) await promise;
    return route.fallback();
  };
  await page.route("**/*", hold);
  return async () => {
    resolve();
    await page.unroute("**/*", hold);
  };
}

/** A license's scope and the buyer's address: what a buyer chooses and types on the license page. */
export type LicenseChoice = {
  use: RateOptionKey;
  term: RateOptionKey;
  territory: RateOptionKey;
  /** The country or region the select takes, for those territories. */
  country?: string;
  /** Chooses Exclusive right after the term; the group shows only while the creator offers it. */
  exclusive?: boolean;
  email?: string;
  /** Who the license is for (E2E_LICENSEE unless given): a spec with several requests tells its rows apart by it. */
  licensee?: string;
  /** Ticks auto-renewal and confirms the email with its code (an exclusive term; needs `email`). */
  autoRenew?: boolean;
};

/** Opens `shareUrl` as a buyer, chooses the scope, fills valid details and ticks the terms: ready to request. */
export async function fillLicenseRequest(
  page: Page,
  shareUrl: string,
  {
    use,
    term,
    territory,
    country,
    exclusive,
    email,
    licensee,
    autoRenew,
  }: LicenseChoice,
) {
  await page.goto(shareUrl);
  await hydrated(page);
  await choose(page, "use", use);
  await choose(page, "term", term);
  if (exclusive) await choose(page, "exclusive", "true");
  await choose(page, "territory", territory);
  if (territory === "country" || territory === "region") {
    if (!country)
      throw new Error(`requestLicense: ${territory} needs a country`);
    await page
      .getByLabel(LICENSE_PAGE_COPY[territory].label, { exact: true })
      .selectOption(country);
  }
  await fillDetails(page, { email, licensee });
  if (autoRenew) {
    if (!email) throw new Error("requestLicense: auto-renewal needs an email");
    await turnOnAutoRenew(page, email);
  }
  await tickTerms(page);
}

/** fillLicenseRequest, then Request: lands on the fake checkout. Returns the new request's id. */
export async function requestLicense(
  page: Page,
  shareUrl: string,
  choice: LicenseChoice,
) {
  await fillLicenseRequest(page, shareUrl, choice);
  await pressLocator(requestButton(page));
  await page.waitForURL(FAKE_CHECKOUT_URL);
  return page.url().split("/").at(-1) ?? "";
}

/** requestLicense with the demo selection (Paid social ads · 1 year · Worldwide). */
export const requestDemoLicense = (page: Page, shareUrl: string) =>
  requestLicense(page, shareUrl, {
    use: "paid_social",
    term: "y1",
    territory: "worldwide",
  });

/**
 * From the fake checkout of `requestId`, opens Stripe's success URL before its event comes (02 §8.3): Cancel leads to
 * the buyer's /r link, and the fake session's id takes the place of `checkout=canceled`.
 */
export async function openSuccessUrl(page: Page, requestId: string) {
  await pressAndSettle(page, CHECKOUT_COPY.cancel);
  await expect(page).toHaveURL(/&checkout=canceled$/);
  await page.goto(
    page
      .url()
      .replace("&checkout=canceled", `&session_id=cs_fake_${requestId}`),
  );
}
