import { expect, type Frame, type Page } from "@playwright/test";

// Stripe's hosted Checkout in the @stripe specs (P25, P25d; local only): its card form and its 3-D Secure test
// challenge. Stripe draws both in frames and can change them, so every locator lives here. P25's run found the card
// fields (`#payment-numberInput` and the rest) in a Stripe Elements frame; P25d's run records the challenge's chain in
// PROGRESS.md. Every frame is searched rather than one named chain, so a renamed or re-nested frame still matches.

/** A Stripe test card with its expiry (MMYY) and CVC (the form's US ZIP is US_ZIP). */
export type TestCard = { number: string; expiry: string; cvc: string };

/** Stripe's published test cards: 4242 always succeeds; 3184 asks for 3-D Secure every time, even off-session. */
export const TEST_CARDS = {
  visa: { number: "4242424242424242", expiry: "1234", cvc: "123" },
  threeDSecure: { number: "4000002760003184", expiry: "1234", cvc: "123" },
} as const satisfies Record<string, TestCard>;

const US_ZIP = "10001";
const WAIT_MS = 30_000;

/** The first of the page's frames where `find` matches, polled for up to 30 s. */
async function frameHolding(
  page: Page,
  find: (frame: Frame) => ReturnType<Frame["locator"]>,
  what: string,
): Promise<Frame> {
  let found: Frame | undefined;
  await expect
    .poll(
      async () => {
        for (const frame of page.frames()) {
          if (
            (await find(frame)
              .count()
              .catch(() => 0)) > 0
          ) {
            found = frame;
            return true;
          }
        }
        return false;
      },
      { timeout: WAIT_MS, message: `no ${what} in Stripe's Checkout` },
    )
    .toBe(true);
  if (!found) throw new Error(`stripe-checkout: no ${what}`);
  return found;
}

/**
 * Pays the hosted Checkout the page is on (or is going to) with `card`: types the card, the name, the United States
 * and its ZIP, and submits. Returns once the form is sent; the caller waits for where Stripe sends the buyer (after
 * completeThreeDSecure for a 3184 card).
 */
export async function payInStripeCheckout(
  page: Page,
  { card }: { card: TestCard },
): Promise<void> {
  await page.waitForURL(/^https:\/\/checkout\.stripe\.com\//, {
    timeout: WAIT_MS,
  });
  const form = await frameHolding(
    page,
    (frame) => frame.locator("#payment-numberInput"),
    "payment form",
  );
  const type = (id: string, text: string) =>
    form.locator(id).pressSequentially(text, { delay: 20 });
  await type("#payment-numberInput", card.number);
  await type("#payment-expiryInput", card.expiry);
  await type("#payment-cvcInput", card.cvc);
  await form.locator("#payment-nameInput").fill("Sam Lee");
  // The country first: the ZIP field shows for the United States.
  await form.locator("#payment-countryInput").selectOption("US");
  await type("#payment-postalCodeInput", US_ZIP);
  await form.getByTestId("payment-form-submit-button").click();
}

/**
 * Stripe's 3-D Secure test challenge (card 3184): the frame whose button reads Complete, clicked, within 30 s. Returns
 * the frame's name and host, for the record of the chain that worked.
 */
export async function completeThreeDSecure(page: Page): Promise<string> {
  const complete = (frame: Frame) =>
    frame.getByRole("button", { name: /complete/i });
  const challenge = await frameHolding(page, complete, "3-D Secure challenge");
  await complete(challenge).first().click();
  const chain: string[] = [];
  for (let f: Frame | null = challenge; f; f = f.parentFrame()) {
    chain.unshift(f.name() || new URL(f.url()).host);
  }
  return chain.join(" > ");
}
