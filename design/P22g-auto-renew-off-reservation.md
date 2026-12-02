# P22g — Turn off auto-renewal, manual renewal and the 30-day reservation: audit and plan

Prompt: `prompts/P22g-auto-renew-off-reservation.md` (120 min). Depends on P22f (✅ `11f0139`, pushed), P21, P21b.

The prompt and the docs it cites were written for the explicit-accept price model that the owner replaced in P22f (Q-239, Q-240:
notice and opt-out, the free extension). This plan keeps the prompt's structure and adapts it to the owner's answers (§2).

## 1. Step 0 (P22f)

- `bun run check:step0 tests/e2e/renewal-price.spec.ts tests/e2e/licenses.responsive.spec.ts tests/e2e/my-licenses.responsive.spec.ts`:
  typecheck, lint, token lint, invariant lint, schema drift and unit (5731 in 254 files) green. The code is the code of the last green
  `check:full` (2026-12-01T23:06:56Z: integration 1416, e2e 385 on four projects), so integration and e2e were not rerun.
- P22f's acceptance criteria were checked against the code at its wrap-up and again by the audits below.
- **Step 0 checks that fail as written** (plan-kit drift, not defects):
  - `acceptRenewalPrice`, `expireRenewalPriceProposals` and the cron's `proposalsExpired` key were never built (Q-239).
  - `currentRenewalPrice` is `planRenewalPrice` (AD-166).
  - `src/emails/auto-renew-changed.tsx` doesn't exist yet: P22f had no variant left to send, so P22g creates it.
  - Step 0.6's "waiting for your OK … Answer by" is "Renews automatically on {date} at the new price, {total}."
  - `claimRenewalAction` is in `claim.ts`; `requireBuyerLicense` is `getBuyerLicense`; the migration count is 7 (`0005_renewals`).
- Read from the schema, not psql (Q-188): the reservation enums, the five indexes and the five CHECKs the prompt lists all exist.

## 2. Owner answers (2026-12-01)

- **Q-241 (the prompt's Q1): held at once.** `getLicenseAvailability` also counts an active chain whose current term has ended and that
  qualifies for a reservation (the same rule as `closeEndedTerms`) as `renewal_reserved` until `ends_at + 30 d`, so T1 refuses
  `video_reserved` in the gap. `/licenses/[licenseId]` awaits its plan's `closeEndedTerms` and `expireRenewalReservations` before it
  renders; the other lazy steps stay after the response. No public page writes anything.
- **Q-242: no hold after declining.** A decline is the buyer's own choice, like turning auto-renewal off: no 30-day reservation.
  - The reservation follows only a renewal that auto-renewal was on for and that didn't happen for reasons the buyer didn't choose:
    the payment failed, or the creator couldn't be paid.
  - This overrides docs/08 §5 and OQ-47's "an increase not accepted" (plan-kit fix).
  - `reservationReasonFor`: `price_increase_declined` → null; the legacy `price_increase_not_answered` → null too. The enum value
    `price_increase_not_accepted` is written by nothing.
  - The built decline notice and `renewal-price-response` drop "and if you don't, we'll hold the video for you for 30 days after your
    license ends" for "After it ends, @{handle} can license this video to others." (DRAFT). The notice is consent text, so
    `PRICE_DECLINE_NOTICE_VERSION` becomes `price-decline-v2`.
  - Turn off appears in `price_change_pending` too, as the prompt has it. Turning off and declining now end the same way.
  - The price email's "turn off auto-renewal before {date}" stays right.
- **Q-243: fix the acceptance promises inside P22g.** New DRAFT wording under new versions, no schema change (versions are
  pattern-checked):
  - The consent text (`renewalTermsText`, `RENEWAL_TERMS_VERSION` → `renewal-v2`): "If the price goes up, we email you at least 45
    days before the renewal it applies to, and you can turn auto-renewal off before then." in place of "A higher price is never
    charged unless you accept it; if you don't, auto-renewal turns off."
  - The license summary's renewal line ("A higher price needs your OK." → "A higher price comes with 45 days' notice."). If the
    license text itself (`license-v1.ts`) promises acceptance too, it goes to `v2` with its summary; `v1` stays for licenses already
    issued.
  - The Terms page's auto-renewal section (lines 119–130): the 45-day notice and opt-out, the free extension, no "30 days to accept",
    and the reservation only after a failed payment or an unpaid creator.
- **Q-244: one go**, as P22b–P22f.

## 3. What the owner's price rule changes in P22g (decided, not asked)

- **Turning off with a price change waiting** (07 D138):
  - a `pending` increase is already the plan's price (Q-239), so it is marked `applied` with no price write;
  - a `scheduled` decrease is applied with its price (D119 rule 1).
- **No "not answered":** nothing writes `price_increase_not_answered` or an `expired` proposal.
  `RESERVATION_ELIGIBLE_OFF_REASONS` keeps it, so old rows stay correct. Its 04 reason line ("You can still accept {new_total} to turn
  it back on, or decline.") becomes "Auto-renewal turned off after a price change. You can still renew at {new_total}." (DRAFT). No
  "not answered" `auto-renew-changed` variant, and no unanswered `PriceChangeCard`.
- **Prices:**
  - Renew now's price is `planRenewalPrice`: CA$5,775.00 after a declined increase, CA$5,197.50 after a turn-off.
  - The reservation's locked price is the term's latest `renewal_failed` row's amounts (`payment_failed` / `creator_unavailable`),
    else the plan's.
- **The extension** stays when the buyer turns off or declines. A reservation starts at the term's (extended) `ends_at`.

## 4. Audit: what exists, what P22g adds

**Already there:**
- `claimRenewalAction` refuses `renewal_charge` once auto-renewal is off, under the plan lock.
- `turnAutoRenewOff` writes the reason only while auto-renewal is on, so T18 never overwrites `buyer_turned_off`.
- `detachSavedCard({ planId })`.
- `AUTO_RENEW_OFF_WARNING_VERSION`, `RENEWAL_RESERVATION_DAYS`, `RESERVATION_REMINDER_OFFSETS`, `RENEWAL_CHECKOUT_MIN_MINUTES`.
- `deriveAvailability` ranks `renewal_reserved` first, and the refusals map it to `video_reserved`.
- `AvailabilityLine` has the reserved strings.
- `/dashboard/licenses`' pill already reads "Reserved until".
- The dev clock takes `0d` and negative values and moves an active reservation.
- `ConfirmSheet` has `cancelVariant="primary"`.
- The fake driver has `detachPaymentMethod`, `createRenewalCheckout` and `expireCheckout`.
- `insertRenewalReservation` and `insertRenewalRequest({ origin: 'manual_renewal' })` exist as factories.
- `EmailTemplateId` and `RENEWAL_RECORD_TEMPLATES` list the three new templates.

**Missing (the build):**
1. `src/lib/renewals/reservation.ts`: `reservationReasonFor`, `renewalCheckoutWindow`, `renewalTermDates` with goldens in three zones.
2. **Turn off:**
   - `turnOffAutoRenew` (domain + action) and `TurnOffAutoRenewSheet`;
   - Turn off in the panel for `auto_renew_on`, `price_change_pending` and `payment_needed`;
   - `auto-renew-changed` (`src/emails/auto-renew-changed.tsx`: buyer off, turned on, two system variants; the revoked variant drops
     "Your license stays valid until").
3. **Manual renewal:**
   - `startRenewalCheckout` purposes `manual` and `reservation` (today recovery only), with `not_renewable`;
   - the manual row, both consents and the video lock + availability;
   - `markRenewalPaid` for `manual_renewal` rows: the agreed price = paid amounts, an increase superseded, the box turning
     auto-renewal on with `auto-renew-changed`;
   - `reconcileRenewalCheckoutReturn`'s start date for a reservation purchase (at payment);
   - `failOverdueRenewals` closing `manual_renewal` rows as `not_paid`;
   - the panel's Renew now block with the signed-in `RenewalOptIn`, which gains explicit dates.
4. **Reservation:**
   - `closeEndedTerms`: today `ended_without_renewal` only, plan lock only; it gains the video lock, the reservation insert,
     `reservation_started`, its email and audit;
   - `expireRenewalReservations` and `detachEndedPaymentMethods`;
   - the reservation reminders in `sendRenewalNotices`;
   - the templates `renewal-reservation-started` and `renewal-reservation-reminder`, and `RenewalFacts`' "Reserved until";
   - the cron's `reservationsStarted`, `reservationsExpired`, `cardsDetached` (and the e2e helper's exact key list);
   - `runRenewalStepsForPlan` gains both steps;
   - the view's reserved `currentPrice` = the reservation's locked amounts.
5. **Availability:**
   - the `renewal_reservation` join and the Q-241 gap in `availabilityFactsByVideo`;
   - AvailabilityNotice's link "Is this your license? Renew it from My licenses." → `/licenses`;
   - the creator loaders' licensee name for a reserved video, and S32's reserved line with its locked price.
6. **Buyer:** the reserved panel (Notice, facts, Renew for {total}, "A new term starts when you pay."), and the page awaiting
   `closeEndedTerms` / `expireRenewalReservations` for its plan (Q-241 a).
7. **Revoke and Disable:** neither touches renewals today. `revokeLicense` (current term) and `adminSetVideoDisabled` end or neuter
   the chain: rows canceled, proposals superseded, reservations canceled, `auto-renew-changed` where it was on, cards detached and
   sessions expired after commit. Both gain the video lock first (lock order video → plan → reservation → request).
8. **Tests:**
   - [int] `renewal-reservation.test.ts` and the `availability.test.ts` cases;
   - e2e `renewal-reservation.spec.ts` (3 tests, both projects) and the `my-licenses.responsive` extension;
   - the regressions the prompt lists.

## 5. Technical decisions (mine, recorded)

- **The turn-off wait.** The prompt waits up to 120 s for a live charge claim, with `maxDuration = 150` exported from the actions
  file. A `"use server"` file can't export it (P18's plan-kit fix), and the page keeps P22e's 60 s inside the transfer lease. So
  the action waits up to 45 s, then refuses: "Your renewal is being charged right now. Try again in a minute." (DRAFT). On the fake
  driver a claim lasts milliseconds.
- **The fake driver honors `saveCard`.** Today every buyer-present session reports `off_session`, so a manual renewal without the box
  would save the card.
- **Copy:** 04 wins where 05 differs (as the prompt says).
  - "Renew for another {term}" maps to "year", "6 months" and "30 days".
  - The never-on line keeps Q-219's first sentence; the lock date shows once ("You can renew from {lock_date}.").
- **Admin renewal columns** (07 D127) stay a P22h follow-up unless PROGRESS left them here (it didn't).

## 6. Risks

- **Size:** well past 120 min, likely 2–3× (the owner chose one go, Q-244).
- **Consent text** (Q-243): the opt-in at checkout, Renew now's box and the reservation's box all show `renewal-v2`. A plan that
  consented under `renewal-v1` keeps its row; nothing re-asks.
- **Lock order:** `closeEndedTerms` and the revoke/disable hooks gain the video lock first (07 D110/D131), so each needs a careful
  look against deadlocks with the charge path.
- **Cross-project e2e:** the cron counts are global, as in P22e/P22f; the specs read their own rows. The responsive extension closes
  its term through the page's own step, never the cron.
