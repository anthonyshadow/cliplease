import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { READING_COLUMN, SHELL_MAIN } from "@/components/layout/gutter";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { PRIMARY_WIDTH } from "@/components/ui/primary-width";
import { SelectField } from "@/components/ui/select-field";
import { cardLabel } from "@/emails/renewal-copy";
import { CHECKOUT_COPY } from "@/lib/licensing/checkout-copy";
import {
  FAKE_CARD_BRANDS,
  openFakeCardUpdate,
} from "@/server/renewals/fake-card-update";
import { fakeCardUpdateSend } from "./actions";

const COPY = CHECKOUT_COPY.cardUpdate;

export const metadata: Metadata = {
  title: COPY.title,
  robots: { index: false, follow: false },
};

/**
 * The dev card update (owner answer Q-231; 07 D35, D120), development and test only: the chain's saved card, a brand
 * (Mastercard by default) and **Send card update**, which passes a synthetic `payment_method.automatically_updated`
 * through the webhook's own path. A brand change makes the next charge slot ask the buyer (Payment needed). As the fake
 * checkout, it brings its own <main> in the reading column; after a send it says so and shows the new card.
 */
export default async function FakeCardUpdatePage({
  params,
  searchParams,
}: PageProps<"/dev/fake-card-update/[licenseId]">) {
  const update = await openFakeCardUpdate((await params).licenseId);
  if (!update) notFound();
  const sent = (await searchParams).sent === "1";
  return (
    <main className={SHELL_MAIN}>
      <div className={READING_COLUMN}>
        <Banner tone="warning" live={false}>
          {COPY.banner}
        </Banner>
        <h1 className="text-title-1 text-ink">{COPY.title}</h1>
        {sent ? (
          <p role="status" className="text-callout text-ink">
            {COPY.sent}
          </p>
        ) : null}
        <p className="text-body text-ink tabular-nums">
          {COPY.saved(cardLabel(update.card))}
        </p>
        <form
          action={fakeCardUpdateSend.bind(null, update.licenseId)}
          className="flex flex-col gap-4"
        >
          <SelectField
            name="brand"
            label={COPY.brand}
            defaultValue="mastercard"
          >
            {FAKE_CARD_BRANDS.map((brand) => (
              <option key={brand} value={brand}>
                {cardLabel({ brand, last4: "4444" })}
              </option>
            ))}
          </SelectField>
          <Button type="submit" className={PRIMARY_WIDTH}>
            {COPY.send}
          </Button>
        </form>
      </div>
    </main>
  );
}
