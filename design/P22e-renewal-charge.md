# P22e — Renewal charge on the fake driver: new term, creator transfer, retries and recovery: audit and plan

Status: **planned (2026-12-01)**. The owner's answers are in §7 (all four as recommended). Waiting on "implement".
Prompt: `mvp-plan/prompts/P22e-renewal-charge-fake.md` (848 lines, estimate 120 min).
Audit: three read-only auditors (the payments layer and webhooks; the licensing core and pages; the docs and their strings),
key claims spot-checked, plus my own checks of P22d's handoff.

## 1. Step 0

- **Fast checks:** `bun run check:step0 renewal-schedule.spec.ts my-licenses.responsive.spec.ts`: typecheck, lint and
  unit green. The code is that of the last green `check:full` (P22d after its simplify pass, 2026-12-01T03:32:01Z:
  integration 1372, e2e 373 on all four projects), so integration and e2e weren't run again. That covers the prompt's
  `test:int`, `renewal-schedule` (and its Auckland run, last done 2026-11-30), `renewal-opt-in`, `money-matrix`,
  `creator-transfer`, `renewal-schema` and every e2e spec it names.
- **Status:** P22d ✅ (`ab2d94a`, pushed). The status line reads "Current prompt: P22e · Last verified: P22d".
- **Schema:** 7 migrations (the prompt's "4" is the kit's old count, AD-131). Both renewal indexes exist. `renewal_paid` is in
  `TRANSITIONS.renewal_pending`. `applyPlanTransition` exists. The patch has `renewalLastDeclineCode` and `renewalBuyerActionAt`.
- **P22d's engine:** every function and file the prompt lists exists. The cron answers the four keys with no `charged`,
  and `charge.ts` / `checkout.ts` don't exist.
- **The dev clock already shifts the notice times.** P22b's `shift-license.ts` moves `created_at`/`sent_at` of `renewal-*` and
  `auto-renew-changed` rows (07 D134). Task 6's clock work is done; only its [int] check is new.
- **The base:**
  - `detachPaymentMethod` (driver and wrapper), `detachSavedCard`, `createScriptedPayments`, `sendCreatorTransfer` are present.
  - `renewalOfCode` is in the snapshot type and schema, with 4 hits (the prompt expects 1), and is always null.
  - `upcoming` is in `publicStatus`. The page, panel, row and view exist; `actions.ts` doesn't.
  - The `buyer_user` actor kind exists; `toBuyerActor` doesn't.
- **Safety greps:** clean. Not run: the dev-DB `psql` checks (Q-188) and the dev-server curls (their checks are the [int] and
  e2e tests, as before).

## 2. Questions for the owner

1. **Copy for `renewal-succeeded` and `renewal-payment-failed`** (DRAFT, OQ-28). 05 §8 draws both; the prompt's Ask 1 differs.
   - **Recommended: 05 §8's wording, as Q-226 chose for P22d.** The prompt fills only what 05 lacks.
     - **`renewal-succeeded`:**
       - Subject: "Renewed: your license {code} runs until {new_end_date}".
       - Body: "We charged {total} (license … + service fee …) to your Visa •••• 4242. Your new term runs from {start} to
         {end}." and "Amounts in Canadian dollars (CAD)."
       - Then `RenewalFacts` for the **next** renewal (the new term), and **Get file and license** → the new term's `/l`.
       - 30-day term: "Your renewal price for {renewal_date} is locked at {total}."
     - **`renewal-payment-failed`:**
       - Subject: "Your renewal payment didn't go through".
       - Soft decline: "We won't charge this card again automatically. Pay by {end_date} to keep your license."
       - Needs authentication: "We couldn't charge {total} for your renewal of "{title}". Your bank asked you to confirm this
         payment."
       - New card: "This card can't be charged. Pay with another card."
       - Confirm (notice guard): "Your renewal wasn't charged automatically. Pay {total} by {end_date} to keep your license."
       - Every variant: "Pay by {end_time} to keep your license without a break." (07 D136), the button **Pay now**, then
         `RenewalFacts`.
     - **Fake checkout's renewal mode:** heading "Renewal · {title}", line item "Exclusive license · {use} · {term} ·
       {territory}", "Charged now, no hold. Renews {code}.", button "Pay {total}".
   - **Or:** the prompt's Ask 1 strings as written.
2. **How the e2e reaches "Payment needed"** (the fake never declines).
   - **Recommended:** a dev/test-only `/dev/fake-card-update/[licenseId]` page. It sends a synthetic
     `payment_method.automatically_updated` brand change through the real webhook path. The next charge slot then stops
     for confirmation.
   - **Or:** the failure path in [int] only.
3. **A succeeded payment that fails `markRenewalPaid`'s checks** (wrong amount, currency, customer, or a destination).
   Nothing is issued either way. The open question is what the row does next, since a reconcile that keeps finding it
   would otherwise leave the row stuck and re-flagged every run.
   - **Recommended:**
     - audit `renewal.money_moved_late` with `reason: 'payment_mismatch'` and the failing fields, plus the admin flag (02 §8.6's
       runbook: the admin checks it and refunds in the Dashboard);
     - release the claim and stop off-session tries for that row (`renewal_last_decline_code = 'payment_mismatch'`, next
       attempt null), so no second charge is ever made against it;
     - the row then fails at the deadline as usual, and the flag is written once per PaymentIntent.
   - **Or:** a new audit action `renewal.payment_mismatch`, with the same handling.
4. **A transient error at the charge slot with no attempt left** (on the daily cron the slot's run is the last before the
   cutoff). The docs leave the buyer unasked, so the row would silently fail at the deadline.
   - **Recommended:**
     - treat it as a soft decline once no attempt is left: show `payment_needed` with **Pay now** and send
       `renewal-payment-failed`;
     - `startRenewalCheckout` first reconciles (`findRenewalPayments`), so a charge that actually went through is adopted, never
       paid twice.
   - **Or:** stay silent until the deadline (then `renewal_failed`, and P22g's reservation lets the buyer renew).

Already answered, recorded and not asked: OQ-12, OQ-21, OQ-43, OQ-45, OQ-47, OQ-48, OQ-49, OQ-50, OQ-51, Q-188, Q-223, Q-226.

## 3. Doc conflicts and how I'll resolve them (override any)

The prompt's "Read first" settles some conflicts; these it doesn't, or settles against 07/03:

| # | Conflict | Resolution |
|---|---|---|
| C1 | Guard order. Prompt: pending increase before payouts. 03 T17, 01 J13.10, 02 §5.13: auto-renew/revoked/disabled → payouts → saved card and reconfirm → pending increase → notice guard. | **03 T17's order** (three docs agree; with no card *and* a pending increase, the buyer still gets Pay now). |
| C2 | A guard skip moves `renewal_next_attempt_at` (prompt) vs leaves it unchanged (03 T17). | **03: unchanged.** The next run before the cutoff re-checks. |
| C3 | Needs-action without a claim bumps `stripe_attempt` (prompt) vs "no attempt is used" (03 T17). | **03: no bump.** The email key uses the current attempt (one email per row). |
| C4 | No saved card: plain guard, no email (07 D120, 06 §14.3) vs needs-action with Pay now (prompt). | **Prompt, under 07 D136** ("every outcome that leaves the renewal unpaid at the slot emails Pay now"; D136 is newer). |
| C5 | `authorized_at = approved_at = now()` (prompt) vs the payment time (03 §3.7.2, 07 D116). `now()` also breaks CHECK `license_request_expires_after_auth` on a payment adopted after the deadline. | **07 D116: the payment time** (`Authorization.authorizedAt`). |
| C6 | `renewalFailedReason`: notice-guard and late-acceptance rows → `needs_authentication` (prompt) vs `payment_failed` (03 T18, 03 §5.6). | **03: `payment_failed`.** |
| C7 | Downloads on `/licenses/[licenseId]`: PDF unless revoked (prompt, 05) vs both only while valid (04 §9.37). | **As P22b built: PDF unless revoked** (07 D117). |
| C8 | The Renewed row's **View license** → `/dashboard/licenses/[licenseId]` (04) vs `/dashboard/licenses` (prompt). | **Prompt** until P22f creates the detail page. |
| C9 | My licenses: one row per chain (P22b, 04 §9.37) vs one row per term (07 D126, 05 WF-14, the prompt). | **07 D126: one row per term.** The chain's state sits on `current_license_id`'s row; the running term's row gets "Next term {code} starts on {date}." |
| C10 | The PDF's "Starts on {start_date}" while upcoming needs the time of rendering, but the PDF promises the same bytes every time (02 §5.10, `generate.ts`). | **"Renewal of {code}" on every renewal term; no time-based line.** The Term line already gives the start. |
| C11 | 05 links email buttons to `/sign-in?next=/licenses/<id>`; 07 D123 links `/licenses/<id>`. | **07 / Q-223: `/licenses/<id>`** (it signs in with `next`). |
| C12 | The `payment_needed` deadline: `formatDeadline` (05) vs the UTC day (04). | **04 (component strings).** |

Gaps I'll close (my judgment, noted):
- **`payment_needed`:** any open auto row with `renewal_buyer_action_at`, or with a recorded decline that isn't one of the silent guards
  (`auto_renew_off`, `license_revoked`, `video_disabled`, `payouts_not_active`, `price_change_pending`). The prompt's
  `SOFT_DECLINE_CODES`-only test would miss unknown decline codes that `classifyRenewalDecline` calls `retry_later`, though
  those rows still email Pay now.
- **Needs-action sets `renewal_next_attempt_at = null`**, so the helper "We won't charge this card again automatically…" shows for
  them too (04 §11.11 and 05 draw it there).
- **Transient errors count toward the two attempts.** The next attempt follows `nextRenewalAttemptAt`, so an hourly cron can't
  make a third or fourth attempt.
- **Pay now hides itself after `ends_at − 30 min`.** "Renewal closes 30 minutes before your license ends." shows under it
  (04 §11.11, 05 callout 12). `startRenewalCheckout` checks `already_paid` before `renewal_closed`.
- **The receipt's `RenewalFacts` describes the new term:** its renewal date, auto-renewal On and `/licenses/<newLicenseId>`. The
  card printed is the payment's own.
- **Paid renewal rows stay off the creator's request pages** (`getRequestForCreator` filters `origin = 'checkout'`). Inbox
  History orders a Renewed row by its payment time, so a row created at the lock doesn't sort 45 days back.
- **The renewal view describes `current_license_id`'s term**, not "the running term, else the latest". After a renewal, the old
  running term then shows "Next term …" and the chain's state follows the new term.
- **Lock order:** video → plan → `license_request` in `markRenewalPaid`, as P22d's `openRenewalRow` (07 D110's "every path that
  … approves a license request for a video is serialized per video"). The lint doesn't flag `renewal_paid`, but consistency
  matters for deadlocks.
- **`refreshPayoutsStatus` throwing:** skip the row this run without recording `payouts_not_active`, so a read failure is never a
  false `creator_unavailable`.
- **Not built (later prompts):** the detail page's "Terms" list (04 §11.11), and **Turn off auto-renewal** in `payment_needed`
  (P22g).

## 4. Corrections to the prompt (the code moved on)

- **Names:**
  - `PaymentsEvent`, not `WebhookEvent`. It already has `checkout.session.expired` and `payment_intent.payment_failed`; P22e adds
    `payment_method.automatically_updated`.
  - `approveInInbox`, not `approveRequest`. `requireBuyerLicense` doesn't exist: `requireUser` + `getBuyerLicense`.
  - `afterResponse`, never raw `after()`. `scheduleCreatorTransfer` is private, so it needs an export or a wrapper.
- **Fake driver:**
  - `cs_fake_<id>_r<n>` must parse, since `requestIdOf` throws today.
  - `getAuthorization` throws for renewal statuses and hard-codes manual capture; the renewal branch joins the plan for
    the customer and payment method.
- **Keys:** `expireCheckout(sessionId, idempotencyKey)`, following P22c's detach pattern. 02 §5.8 shows no key argument, but
  §8.5 names `checkout-expire:<id>`. The three new keys go in `keys.ts`.
- **Wrappers:** `chargeRenewal`'s wrapper needs its own catch, because `settled()`'s failure shape lacks the decline fields.
- **Claims:** today's claim helpers are checkout-only (`REQUEST_ACTIONS`, `heldBy` pinned to `awaiting_approval`). Renewal claims
  get their own fenced helpers in `charge.ts`. `applyTransition` takes no extra WHERE, so the fence is a `FOR UPDATE` read under
  the claim, then the transition, then a claim-clearing UPDATE.
- **`issueLicense`** needs the renewal branch: `renewal_plan_id`, `renews_license_id` and the snapshot's `renewalOfCode`.
  `ensureCreatorTransfer` already inserts the license-price movement.
- **The card swap** needs a new plan writer in `plan.ts`. `clearPlanCard` requires auto-renewal off, and `RenewalPlanPatch` has
  no card fields.
- **Not there yet:** `ADMIN_EVENT_FLAGS` lacks five of the six flags; `tests/helpers/tx-depth.ts` doesn't exist.

## 5. Build plan

1. **Pure rules:** `decline-codes.ts`, `charge-rules.ts` and `display.ts`' `payment_needed` input and copy (§3), with their goldens
   under both zones.
2. **Payments:** the four driver methods and types, `retrieveCheckout().expiresAt`, the wrappers and keys, the fake's renewal
   branch, the scripted double's renewal faults and ledger, and `tx-depth.ts`.
3. **`markRenewalPaid` and T16:**
   - outside any transaction: the decision (`paid`, `duplicate`, `late`, `mismatch`);
   - one transaction (video → plan → row): `renewal_paid` with the payment time, `issueLicense`'s renewal branch, `term_renewed`
     with the card swap, the receipt and audits;
   - after the commit: the creator transfer and the old card's detach.
4. **The charge:** `claimRenewalAction`, `attemptRenewalCharge` (double-payment guard, guards in 03 T17's order, claim, reconcile,
   call, fenced finish), `attemptDueRenewalCharges`, and `renewal-payment-failed`.
5. **Recovery:** `toBuyerActor`; `startRenewalCheckout` (reconcile first, reuse a session, create); the page's action, return
   states and Banner; the panel's Pay now; the fake checkout's renewal mode; `reconcileRenewalCheckoutReturn`.
6. **Webhooks, card, deadline, cron:**
   - the renewal branch of `onWebhookEvent` and `applyPaymentMethodUpdate`;
   - `/dev/fake-card-update`;
   - `failOverdueRenewals` (reconcile, expire, backstop, T18 with `not_attempted`);
   - the cron's two new steps and three keys; the lazy run adds the deadline step only;
   - the admin flags.
7. **Display:** the Renewed History row; My licenses one row per term with "Next term …"; the view on `current_license_id`;
   `/l` and `/verify` for an upcoming term; "Renewal of" on the PDF; `/dashboard/licenses`' "Starts on".
8. **Tests:**
   - [int] `renewal-charge.test.ts` (every case the prompt lists, under the tx-depth spy);
   - e2e `renewal-charge.spec.ts` (renewed; Pay now through the card update);
   - every changed unit test and the specs that assumed one row per chain;
   - then the by-eye pass and `check:full`.

## 6. Risks

- **Size.** This is about twice P22d. I'll build it in one go as P22b–P22d unless you'd rather split it: the engine and
  [int] first, then recovery, displays and e2e as a second commit.
- **One row per term** changes P22b's My licenses behavior and its tests (`my-licenses.spec.ts` asserts one row).
- **The fake's renewal `getAuthorization` is always `succeeded`.** That's right after a fake charge, but it must never be read for
  an unpaid row. Only the reconcile (`findRenewalPayments`, never inventing) answers "was it paid?".
- **WebKit flakes** (refresh, prefetch) in the new e2e. The spec leaves pages before their refresh and parks after the network
  goes idle.

## 7. Owner answers (2026-12-01)

- **Q-230 (Q1): 05 §8's wording** for `renewal-succeeded` and `renewal-payment-failed`, and the fake checkout's renewal mode, as
  Q-226 did for P22d. The prompt fills only what 05 doesn't draw. DRAFT (OQ-28).
- **Q-231 (Q2): the dev/test-only `/dev/fake-card-update/[licenseId]` page.** Its synthetic `payment_method.automatically_updated`
  brand change goes through the real webhook path, so the e2e reaches Payment needed and Pay now.
- **Q-232 (Q3): a mismatching succeeded payment.**
  - It is flagged once per PaymentIntent: `renewal.money_moved_late` with `reason: 'payment_mismatch'` and the failing fields,
    plus the admin flag.
  - The claim is released, and the row takes no further off-session charge (`renewal_last_decline_code = 'payment_mismatch'`,
    next attempt null).
  - The row fails at the deadline as usual, and the admin refunds (02 §8.6).
- **Q-233 (Q4): a transient error with no attempt left** is treated as a soft decline: `payment_needed`, **Pay now** and
  `renewal-payment-failed`. `startRenewalCheckout` reconciles first (`findRenewalPayments`), so a charge that went through
  is adopted, never paid twice.
- **Size:** built in one go, as P22b–P22d, unless the owner asks for a split.

