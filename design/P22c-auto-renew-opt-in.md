# P22c — Auto-renewal opt-in at checkout: audit and plan

Status: **built (2026-11-28)**, on the owner's "implement" after the answers in §7 (Q-222 changed the placement).
PROGRESS.md's P22c entry and AD-137–AD-142 record what was built and where it differs from this plan.
Prompt: `mvp-plan/prompts/P22c-auto-renew-opt-in.md`.
Audit: four read-only auditors (license page; server money path; emails and displays; tests and the tests the change breaks),
their key claims spot-checked.

## 1. Step 0

- **Fast checks:** `bun run check:step0`: typecheck, lint (992 files) and unit 5470 green. The code is the last green
  `check:full`'s (P22b after its simplify pass, 2026-11-28T20:11:19Z), so integration and e2e weren't rerun.
- **Status:** P22b ✅; the status line reads "Current prompt: P22c · Last verified: P22b". `bun --version` 1.4.3,
  `node --version` v24.22.0.
- **P22b's code:**
  - `createRenewalPlan` and `applyPlanTransition` are present. `issueLicense` calls the plan only for an exclusive license.
  - `renewalSchedule`, `renewalChargeSlot`, `renewalDisplayState` and `renewalIntervalLabel` are present, as are
    `RENEWAL_TERMS_VERSION = "renewal-v1"` and `RENEWALS_CRON_UTC`.
  - `RENEWABLE_TERM_KEYS = EXCLUSIVE_TERM_KEYS`. `RENEWAL_CHARGE_LEAD_HOURS` appears nowhere.
  - `autoRenewOptIn` is read only in `src/server/renewals/plan.ts`. Nothing of the opt-in exists yet (`autoRenew` in the
    schema, `saveCardForRenewal`, `setupFutureUsage`, `detachPaymentMethod`, `consent.ts`, `auto-renew.ts`).
- **The base:**
  - `listBuyerLicenses`, `getBuyerLicense` and `normalizeEmail` exist; `requireBuyerLicense` is gone (AD-106).
  - So are `emailOTPClient`, `maskEmail`, `normalizeOtpInput` and `getSessionUser`.
  - So are `createLicenseRequest`, `markAuthorized` and `exclusive: z.boolean()`.
  - So are `createScriptedPayments`, `readLatestEmail`, `extractSignInCode` and `signInWithEmail`.
  - The Terms section `auto-renewal` exists: its id is data, `id: "auto-renewal"` in `legal/terms/content.ts`, so the
    prompt's `id="auto-renewal"` grep finds nothing.
  - No `bun:` imports and no `Bun.*` calls. No driver call sits inside a `db.transaction` callback.
- **Not run:** the dev-database psql lines (Q-188, Q-196). The columns and CHECKs are proven by P22b's shape test. The
  migrations on disk are `0005_renewals` and `0006_renewal_origin_fix` (7 in all), not `0003_renewals` (4).

## 2. Questions for the owner

| # | Question | Recommendation |
|---|---|---|
| Q-222 (prompt Ask 1) | Where the "Renew automatically …" box sits on the license page | **a) 04 §9.36:** in Your details, a full-width row right under the Email field (under Name + Email from md), above the Terms checkbox. The code goes to the address right above it. (b) after the License type group with a second Email field means two fields to keep in sync. |
| Q-223 (prompt Ask 2) | The enrollment block in license-approved | **The prompt's wording with three fixes:** (1) restore 07 D142's "Turn it off any time in My licenses;" before "your license stays valid until {end_date}." (alone it reads as if the license ends then); (2) `{renewal_date}` in the buyer's zone with UTC after it (D134's email rule; `{end_date}` stays UTC like P19g's line); (3) one link label for every renewal email, "Manage or turn off auto-renewal in My licenses". |
| Q-224 | A request that didn't opt in, but whose authorization shows a card saved for later use (impossible on the fake; possible with real Stripe), is abandoned (`amount_mismatch`). Detach that card too? | **Detach it** (data minimization): `detachSavedCard` acts when `auto_renew_opt_in` or the authorization's `setupFutureUsage` is set. The alternative is the prompt's "no detach", left as a P25c question. |
| Q-225 | A ticked box when the price changes (`price_changed`): its amounts switch to the new quote while it stays ticked | **Untick it** with the new price shown, so the buyer consents to the new amount explicitly (07 D114, D119). |

## 3. Corrections to the prompt (the code or the decision log moved on)

| Prompt says | Code or log says | Plan |
|---|---|---|
| Migration `0003_renewals`, count 4 | `0005_renewals` + `0006_renewal_origin_fix`, 7 (AD-131, Q-220) | as built |
| `requireBuyerLicense` | gone (AD-106) | two exports |
| `getRenewalDisplay` in `src/server/renewals/queries.ts` | P22b's `loadRenewalViews` / `licenseRenewalView` → `RenewalView` (state, `renewalDate` = the term's end, `agreedPrice`) | reuse; no new loader |
| `/l` renewal block, `BuyerLicenseRow` line 4, "Renews automatically on {date} for {total}." | built in P22b (`RenewalPanel` token mode, Line 4, `RENEWAL_COPY`) | reuse; only the LicenseSummary row is new on /l |
| `/l`'s Manage link goes to `/licenses/<id>` for a signed-in buyer | /l reads no session (Q-193); `/sign-in` sends a signed-in buyer straight to `next` | keep `signInPath(myLicensePath(id))` always (`/sign-in?next=%2Flicenses%2F<id>`) |
| Step 0: license-approved has "no renewal line yet" | P22b added the doesn't-renew line (AD-133) | P22c adds only the enrollment block |
| `formatLicenseDay` | `formatPostDate` is that date part (AD-64) | reuse |
| `Selection.termKey`, `RENEWABLE_TERM_KEYS.includes` | the field is `term`; `includes` won't typecheck on a narrower tuple | `isOneOf(RENEWABLE_TERM_KEYS, s.term)` |
| `LicenseSummary`'s `exclusivity` prop | the component draws `FilledSummary`; the Renewal row template exists in `license-v1-summary.ts` (`when: "auto_renew"`) | `renewal` joins `SummaryInput`; `licenseSummary` fills it |
| `issueLicense(…, saved = null)`, `createRenewalPlan(tx, licenseId, saved)` | both take `opts: { actor }` since P18/P22b | `saved?` inside `opts` |
| "P18's shared T5 finish helper" | `finishCapture` (state-machine.ts); reconcile passes the authorization it read; auto-approve goes through `approveLicenseRequest` | `finishCapture` gains `saved`; approve reads the authorization for an opted-in row between the capture and the finish |
| The detach called in six named places | every canceled ending funnels through `finishCanceled`, whose comment reserves the hook; T3 ends through `releaseHold`; several callers' "changed" signals don't hold (another writer's ending reads unchanged) | two hooks: after `finishCanceled`'s effects, and after `releaseHold` in markAuthorized's abandon |
| D31 compares the stored keys | `RESUBMIT_KEYS` + `values` | add `autoRenewOptIn` to both (set explicitly, false included) |
| markAuthorized's asserts | they live in `authorizationMismatches`; `stripeCustomerId` isn't in `LicenseRequestPatch` | add the three checks there; the patch field, accepted only for `authorized` |
| Check order 1–6 | `exclusive_unavailable` (rate-card read) also comes before the quote | the two new refusals after the option checks, before the quote |
| `formData.get('autoRenew')` in the action | the coercion lives in `startCheckoutFields` (start-checkout-form.ts) | there |
| `detachPaymentMethod(paymentMethodId)` and the key `pm-detach:<id>` | every Stripe wrapper computes its key and passes it (cancel, capture) | the wrapper `detachPaymentMethod(currency, pmId)` passes `pmDetachKey(pmId)` to the driver |
| `fake-driver.test.ts` covers the row shapes | the fake reads the database; the unit file has none | a pure `savedCardOf(row)` unit-tested; the row shapes in [int] |
| Admin Events highlight | `ADMIN_EVENT_FLAGS` drives it | add `renewal_plan.pm_detach_failed` there |
| `completeRenewalConsent` | must return the id (the audit's `consentId`) and update exactly one row (I36) | `RETURNING id`, throws on 0; run only when the plan was inserted; P22b's `renewal_plan.created` audit stops hard-coding `autoRenew: false` |
| `request-received.test.tsx` | the cases live in `request-emails.test.tsx` | there |
| RequestFacts' Renewal row at every status | "It starts once you approve." is false once decided | only while the request waits (as Payment and Answer by, Q-128 a) |
| `{reminders}` written out | no helper | `renewalRemindersLabel(termKey)` (per term; the `d7` slot is 8 days), shared by the box and the email |
| The 30-day lock line for `term_key = d30` | 07 D133's `renewal-locked` fires only when `lockAt > startsAt` | the line shows when `lockAt <= startsAt`, the exact complement |
| `RenewalOptIn` text "04 §11.2 wins where it has the string" | 04 §11.2 lacks D134's charge sentence, which 07 D134, 01 J13.1 and the prompt include | build it; 04 §11.2 lags |
| `getSessionUser()` in `getLicensePageData` | `readLicensePageData` runs outside a request in [int] tests | read the session in the page's `cache()` wrapper |
| e2e `getByRole("checkbox")` for Terms | with the box, Exclusive pages have two checkboxes | a `termsBox(page)` helper (`input[name="acceptTerms"]`) across the specs |
| e2e "publishDemoVideo twice" | it signs up a new creator each call | `publishDemoVideo` + `offerExclusive` + `publishFromLibrary(page, 1)` |
| e2e `Sam.Lee+<project>@Example.com` | e2e data persists across runs | a mixed-case form of `uniqueEmail` |

## 4. Decisions taken (judgment, stated; override any)

- **The license page:**
  - `RenewalOptIn` and `InlineEmailCode` are client components; the auth client is imported lazily on the tick, never
    `useSession`, so nothing auth-related loads before it (J7.20; DS-31).
  - A new error mapper by Better Auth code first, then status (P04's `/sign-in` mapper is left alone).
  - Typing the 6th digit verifies, with a last-tried guard. Enter in the code field verifies and never submits the license form.
  - After `auth_required`, the remembered session email clears and the page refreshes.
  - `auto_renew_not_allowed` (only from a crafted post) shows in the page banner.
  - A dropped option that `repairSelection` removes also unticks the box in state.
- **Session reads:** the license page reads the session only to prefill the confirmed state (`getSessionUser` sets no
  cookie: `disableRefresh`, and a Server Component render can't write one). The `startCheckout` action reads it only when
  `autoRenew` is on.
- **T5:**
  - `createRenewalPlan` ignores `saved` for a row that didn't opt in (real Stripe returns a card on every paid PaymentIntent).
  - An opted-in row whose saved card is missing at T5 throws, as the prompt says. T2 asserted the same fields, so it can't
    happen on today's paths; if it ever does, the claim stays for reconcile and the admin sees the failed issue.
- **The detach:** best effort after commit, never a status change.
  - It runs only for checkout rows (renewal rows use the chain's card, P22e) and is gated per Q-224.
  - A failed read or detach writes `renewal_plan.pm_detach_failed` on the request.
  - An `after()` that never runs leaves no flag. P22g's sweep must also cover ended opted-in requests (noted for P22g).
- **The fake checkout page** prints the submit line from the row's consent (its shown total and `shown_renewal_date`).
- **Dates:** the opt-in text estimates from the page's `renderedAt` (UTC date parts, no hydration drift). A page left open
  past 00:00 UTC can read a day earlier than the Checkout line; Checkout prints its date before Pay.

## 5. Build plan

1. **Pure:**
   - `selection.ts`: `autoRenew`, `isAutoRenewEligible`, the resets, and `withTerritoryCode`.
   - `src/lib/renewals/opt-in.ts`: `estimateRenewalDates`, `buildRenewalConsentLine`, `renewalRemindersLabel` and the
     disclosure builder.
   - `StartCheckoutSchema.autoRenew`; goldens under both time zones.
2. **Payments seam:**
   - `Authorization` and `SavedCard`; `CreateCheckoutInput`'s two fields.
   - `detachPaymentMethod` and `pmDetachKey`; the fake's `savedCardOf`.
   - The fake checkout's submit line; the scripted double's detach and its overrides.
3. **T1:** `consent.ts` (`recordRenewalConsent`, `completeRenewalConsent`); `createLicenseRequest`'s two refusals, the
   insert, the consent row and the D31 keys; `createCheckout`'s fields after commit; the action's session read.
4. **T2 and the endings:** `authorizationMismatches`' asserts and `stripeCustomerId`; `src/server/renewals/auto-renew.ts`
   `detachSavedCard`; the two hooks; the admin flag.
5. **T5:**
   - `finishCapture(…, saved)`, `issueLicense` and `createRenewalPlan` with `saved`.
   - Approve's post-capture read; auto-renewal on, the card fields, `completeRenewalConsent` and the
     `renewal_plan.auto_renew_on` audit.
6. **License page:** `RenewalOptIn` and `InlineEmailCode` placed per Q-222; the summary's Renewal row; the result mapping;
   the tiers.
7. **Emails and displays:**
   - license-approved's enrollment block (Q-223) and the 30-day lock line.
   - request-received's and /r's line; RequestFacts' Renewal row while waiting.
   - /l's LicenseSummary `renewal` (the rest is P22b's).
8. **Tests:**
   - [int] `renewal-opt-in.test.ts` (with a session-user helper; T10 added to the endings), plus every test the new
     fields break (DEMO_REQUEST, REQUEST_CTX, the form tests, CreateCheckoutInput literals, `authorization.test.ts`, P22b's
     opted-in throw test).
   - Unit tests for every new module and component.
   - e2e `auto-renew-opt-in.spec.ts` (its own creator; J7.20 in its own test), the `termsBox` helper across the specs, and
     `license-page.responsive.spec.ts` extended.
9. **Verify:** the prompt's Verify (adapted); `check:full`; a by-eye pass of the box, the code step and the emails at
   375 and 1280 in light and dark; PROGRESS. Commit only on your word.

## 6. Risks

- **Size:** larger than P22b (UI, auth, payments seam, every ending, emails). If it heads past 2× (AGENTS §3), I stop and say so.
- **e2e:** a new spec of about 3–4 min per behavior project. The `termsBox` change touches about ten specs. The responsive
  extension re-focuses the code field per width.
- **Money paths:** the detach hooks sit in `finishCanceled` and the abandon path, after the cancels, outside transactions;
  the existing money-matrix and decline/expiry [int] suites must stay green.

## 7. Owner answers (2026-11-28)

- **Q-222 (prompt Ask 1 b): after the License type group** (05 WF-13, frames I1–I3), not 04 §9.36's spot under the Email
  field.
  - `RenewalOptIn` sits directly under the License type group. Ticking it opens `InlineEmailCode` in place, with its own
    Email field prefilled from Your details.
  - The two Email fields stay in sync both ways until the email is confirmed. Confirming locks Your details' Email to the
    session email (read-only, still submitted) and the block reads "Email confirmed · {email}" (04's string over 05's
    proposed one; 05's proposed "Confirmed for auto-renewal." and "Not you? Sign out" aren't built).
  - The inline field keeps the visible label "Email" inside a group named by the block's intro sentence, so the two fields
    stay distinct to assistive tech. e2e helpers scope Your details' Email to the details form.
  - **Supersedes §2's recommendation and §4's placement.** §3's e2e note grows: `fillDetails` scopes its Email lookup.
- **Q-223: the prompt's DRAFT enrollment block with three fixes.**
  1. Restore 07 D142's "Turn it off any time in My licenses;" before "your license stays valid until {end_date}.".
  2. `{renewal_date}` through `formatEmailDateTime` (the buyer's zone with UTC after it, D134's email rule); `{end_date}`
     stays `formatLicenseDate` (UTC), like P19g's line.
  3. One link label for every renewal email: "Manage or turn off auto-renewal in My licenses" → `{APP_URL}/licenses/<id>`.
- **Q-224: leave it for P25c.** A request that didn't opt in but whose authorization shows a saved card is abandoned
  (`amount_mismatch`) and not detached (07 D115 detaches opted-in requests only). It is an open question for P25c. The
  [int] case stays as the prompt writes it.
- **Q-225: untick it, and say so.** On `price_changed` with the box ticked, the box unticks. The existing price-change
  banner ("Prices changed since you opened this page. New total {total}.", 01 J7.10) adds one DRAFT sentence:
  **"Auto-renewal was unticked. Tick it again to agree to the new price."** (wording mine; override any time).
