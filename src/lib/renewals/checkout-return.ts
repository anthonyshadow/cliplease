import { z } from "zod";

// /licenses/[licenseId]'s Checkout return (04 §9.37; 07 D120): Stripe's success_url session id or its cancel_url
// marker. Pure. A repeated or unexpected value is ignored rather than breaking the page.

const Query = z.object({
  checkout: z.literal("canceled").optional().catch(undefined),
  session_id: z
    .string()
    // Stripe's `cs_live_…`/`cs_test_…`, or the fake's `cs_fake_<request uuid>_r<attempt>`.
    .regex(/^cs_[A-Za-z0-9_-]{1,250}$/)
    .optional()
    .catch(undefined),
});

/** The return the page's query states: a session to check, a canceled Checkout, or neither. */
export function renewalCheckoutReturn(
  query: Record<string, string | string[] | undefined>,
): { sessionId: string | null; canceled: boolean } {
  const parsed = Query.parse(query);
  return {
    sessionId: parsed.session_id ?? null,
    canceled: parsed.checkout === "canceled",
  };
}
