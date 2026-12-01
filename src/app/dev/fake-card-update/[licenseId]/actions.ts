"use server";

import { notFound, redirect } from "next/navigation";
import { z } from "zod";
import {
  FAKE_CARD_BRANDS,
  openFakeCardUpdate,
  sendFakeCardUpdate,
} from "@/server/renewals/fake-card-update";
import { redactErrors } from "@/server/rethrow-redacted";

const Brand = z.enum(FAKE_CARD_BRANDS);

/** Send card update (owner answer Q-231): behind the page's guard, then back to the page, which shows the new card. */
export async function fakeCardUpdateSend(
  licenseId: string,
  formData: FormData,
): Promise<void> {
  return redactErrors("fake_card_update.send_failed", async () => {
    const update = await openFakeCardUpdate(String(licenseId));
    if (!update) notFound();
    const brand = Brand.safeParse(formData.get("brand"));
    if (brand.success) await sendFakeCardUpdate(update, brand.data);
    redirect(`/dev/fake-card-update/${update.licenseId}?sent=1`);
  });
}
