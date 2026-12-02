# P22h — Renewals end to end on the fake driver (Gate R): audit and plan

Prompt: `prompts/P22h-renewals-e2e-gate-r.md` (105 min). Depends on P22g (✅ `ec81a7f`, pushed), P22, P21.

Like P22f and P22g, the prompt and the docs it cites were written for the accept-the-new-price model that the owner replaced in
P22f (Q-239: 45 days' notice and opt-out; Q-240: the free extension) and P22g (Q-242: no hold after a decline). Journeys (b) and (e),
several Step 0 greps and the S11 wording assume that model. This plan keeps the prompt's structure and adapts it to the owner's
answers (§6).

## 1. Step 0 (P22g)

- `bun run check:step0` (typecheck, lint on 1080 files, token lint, invariant lint, schema drift, unit). The first run had two unit
  timeouts (`library-grid.test.tsx`, `pdf/generate.test.ts`, 5 s each) while another project's browser tests loaded this Mac to a load
  average of 33 (101 s for a suite that takes 20 s). Both pass alone (3.9 s), and the rerun is green: unit 5760 in 257 files, 26 s. The code is that
  of the last green `check:full` (2026-12-02T02:12:55Z: integration 1429, e2e 391 on four projects), so integration and e2e are not
  rerun at Step 0; Task 6 runs the whole suite three times anyway.
- Bun 1.4.3; the R2 grep (`bun:`, `Bun.`, `--bun`) and the fake driver's fault grep print nothing; `git status` is clean apart from the
  untracked demo video; the last commit is P22g's.
- **Gate A** is still "pending owner". P22b–P22g ran on the owner's standing go-ahead (Q-216: "the owner runs Gate A whenever suits
  them"); P22h does too unless the owner says otherwise.
- **Step 0 checks that fail as written** (plan-kit drift, not defects):
  - `renewalTermDates` is gone: AD-173 folded it into `estimateRenewalDate` (now in `src/lib/renewals/reservation.ts`).
  - `turnOffAutoRenew` is in `src/server/renewals/turn-off.ts`, not `auto-renew.ts`.
  - The buyer actions are `payRenewalNow` (Pay now, Renew now and Renew for since AD-173), `declineRenewalPrice` and `turnOffAutoRenew`;
    `acceptRenewalPrice` was never built (Q-239). `startRenewalCheckout` is the domain function in `checkout.ts`, and its three purposes
    are code paths (`payNow`, the manual row, the reservation row), not `'recovery'|'manual'|'reservation'` strings.
  - The cron answers ten keys: no `proposalsExpired` and no `expireRenewalPriceProposals` step (a new price never expires, Q-239).
    `runRenewalCron` runs openDueRenewals → sendRenewalNotices (and the reservation reminders) → attemptDueRenewalCharges →
    failOverdueRenewals → closeOverdueManualRows → closeEndedTerms → expireRenewalReservations → detachEndedPaymentMethods → the outbox.
  - `price-decline-v1` is `price-decline-v2` (Q-242); a reservation's reason is never `price_increase_not_accepted` any more.
  - Step 0.4 (a dev server, curls and `psql` on the dev DB): no psql on the dev DB (Q-188). The route's 401, `no-store` and its keys are
    asserted by `runRenewalsCron` in every renewal spec and by [int]; the production-env refusal of the dev clock is in [int].

## 2. Audit: what exists, what P22h adds

### Admin (Task 1)

| Item | State |
|---|---|
| Licenses status CASE with `upcoming` | ✅ `statusColumn` (`src/server/licensing/licenses.ts`) |
| `exclusive` on Requests and Licenses, the «Exclusive» tag | ✅ (P19g, P21) |
| The six 07 D127 Events flags, `flagged` on each audit row | ✅ `ADMIN_EVENT_FLAGS` (plus `renewal.not_attempted`), `listAdminEvents` |
| Requests: `origin`, "auto-renew opt-in" | ❌ add `LICENSE_REQUEST_ORIGIN_LABELS` and the Origin column |
| Licenses: Term n, Renewal label, Consents | ❌ add `termNumber`, `renewal`, `consentCount`; `consentRecordsLabel(n)` |
| Renewal label source | `creatorRenewalLabel` prints "Auto-renew on · renews {date}" (05's drawing says "Auto-renew on · {date}"): reused as the prompt says, so the admin and the creator read the same words. "Renewed · {code}" for an earlier term is new. |

The creator list's loader (`creatorLicenseRows`) already joins the plan, the open renewal row and the active reservation for a chain's
current term; the admin query reuses the same joins and `renewalOf` mapping instead of a second copy.

### E2E helpers (Task 2)

Reused under their names: `shiftLicense` (the prompt's `devShiftLicense`), `runRenewalsCron(baseURL)` (checks 200, `no-store` and the ten
keys), `licenseIdOf`, `endsAtOf`, `renewalOf`, `renewalRecordsOf`, `walkToChargeSlot`, `ONE_YEAR_EXCLUSIVE`; `availabilityNotice`,
`BUYER_PHONE` (`helpers/buyer.ts`); `signInWithEmail`, `uniqueEmail`, `readLatestEmail`. Added: `sendFakeCardUpdate`, `chainFor`,
`emailKeysFor`, `licenseIdFromUrl`. The dev clock already moves the chain's `email_log.sent_at` (P22e), so the notice guard reads a shifted
reminder as sent days earlier.

### Coverage today (what renewals.spec would repeat)

| S11 element | Already walked end to end |
|---|---|
| Opt-in with the code | `auto-renew-opt-in.spec.ts` (J13.1) |
| 45-day lock, reminders | `renewal-schedule.spec.ts` (J13.8, J13.9) |
| Automatic renewal + creator transfer | `renewal-charge.spec.ts` (J13.10, J13.22) |
| Recovery (Pay now) | `renewal-charge.spec.ts` (J13.12, J13.13) |
| A declined increase | `renewal-price.spec.ts` (J13.15); its Not now only checks focus, not that dismissing writes nothing |
| Turn-off after the warning, no reservation | `renewal-reservation.spec.ts` (J13.18) |
| Manual renewal (Renew now with the box) | `renewal-reservation.spec.ts` (J13.19) |
| The 30-day reservation + Renew for | `renewal-reservation.spec.ts` (J13.20, from an unpaid renewal) |
| An increase nobody answered → charged at the new price | nowhere (silence is the Q-239 rule) |
| A 30-day chain's renewal | nowhere |
| The d7 reminder right before the charge (`8d` walk) | nowhere (the specs walk `44d → 20d → 3h`) |
| Admin renewal columns | nowhere (Task 1) |

### The J12/J13 checklist (Task 7)

No test title carries J12.8, J12.10, J13.2, J13.3, J13.4, J13.6, J13.11 or J13.16. Several tagged layers have no titled test either
(J12.1 [unit]; J12.4 [unit] [int]; J12.5–J12.7 and J12.9 [int]; J13.5, J13.18–J13.20 [int]). Most of these behaviors are tested under
other words: Task 7 adds the IDs to those titles and writes a small test only where none exists. J13.15–J13.17's 07 §9.3 wording
(acceptance, silence turns it off) is superseded by Q-239/Q-240; the checklist states the rule the tests prove.

## 3. Journeys under today's rules (Q-246, Q-247)

- **(a)** As the prompt: opt-in → approve → `44d` + cron (lock, `renewal-locked`) → `8d` + cron (`d7`, no `h48`, no `d30`) → `3h` + cron
  (charged at CA$5,197.50, a contiguous term 2, one CA$4,725.00 transfer, `renewal-succeeded`, `/l`, `/verify`, My licenses, History, the
  admin columns); a second cron changes nothing.
- **(b) a declined increase, no hold (Q-242):** CA$5,250 with ≥ 45 days' notice → the buyer's notice card → **Decline** → **Not now**
  (nothing written: no consent, no email, auto-renewal still on) → **Decline** → acknowledge (`price-decline-v2`) → auto-renewal off, one
  `renewal-price-response`, the card detached → `0d` + cron → the plan ends with no reservation and a second buyer can request.
- **(c)** As the prompt: turn off after the warning, **Keep it on** first, the end opens the video.
- **(d) recovery and the reservation:** a card update before the slot → `3h` + cron → Payment needed, one `renewal-payment-failed` →
  **Pay now** pays it (the prompt's (d)). The reservation the prompt hung on (b) comes from the same failure left unpaid on a second
  chain: `-1h` + cron → 30-day hold at the locked price, the second buyer and the creator's price field blocked, nothing charged →
  **Renew for** → a new term at payment.
- **(e) silence (Q-239):** CA$5,250 with ≥ 45 days' notice and no answer → `44d` + cron opens the row at 577500 and `renewal-locked`
  says CA$5,775.00 → `8d` + cron (`d7` at the new amount) → `3h` + cron charges CA$5,775.00 and transfers CA$5,250.00.
- **(g)** As the prompt: a 30-day chain (lock at the term's start, no `renewal-locked`, `d7` and never `d30`, the renewal-date charge, a
  30-day term 2).
- (f) is not added: `renewal-reservation.spec.ts` J13.19 already walks Renew now with the box.

## 4. Plan

1. **Admin** (Task 1): `labels.ts` (origin labels, `consentRecordsLabel`); `queries.ts` (Requests `origin`, `autoRenewOptIn`; Licenses
   `termNumber`, `renewal`, `consentCount`, never a buyer email, card field or payment-method id on Licenses); the Requests and
   Licenses tables at both tiers (07 D146); tests in `labels.test.ts`, `admin.test.ts` (A.2, A.3, A.8) and `admin-tables.test.tsx`.
2. **Helpers** (Task 2): the four new helpers in `tests/e2e/helpers/renewals.ts`, read-only.
3. **`tests/e2e/renewals.spec.ts`** (Tasks 3–5): the journeys in §3 (every journey, Q-247), seven videos from one creator per project, a buyer
   per journey, `test.step` titles with the AC IDs, `≥` on the cron's global counts and exact values on each chain's own rows.
4. **Three runs** (Task 6): `renewals.spec.ts` three times, then the full `bun run test:e2e` three times (`retries: 0`); the S11 record;
   the `db.transaction` audit; each defect fixed at its cause with a regression test and the prompt that introduced it.
5. **Checklist** (Task 7): one row per J12.1–J12.15 and J13.1–J13.24 in PROGRESS.md; IDs added to existing titles.
6. **Run C notes** (Task 8, in the README, Q-248) adapted to today's rules, then the owner's walk and sign-off in chat (Q-245). Never
   self-signed.

No schema change, no package, no Stripe. The docs that still describe acceptance (01 S11 and Run C's alternative ending, 07 §9.3
J13.15–J13.17, docs/08 §2–§5) go on the plan-kit fixes list.

## 5. Risks

- **Flake under load.** Three consecutive green full runs with `retries: 0` while other work loads the machine (Step 0's two timeouts).
  The runs go when the Mac is quiet; a failure is investigated, never retried away.
- **Run time.** Every journey walks the dev clock and several cron calls; the full spec adds roughly 4–6 minutes to each e2e run.
- **Global cron counts.** Both projects curl the cron at once, so assertions read each chain's own rows (P22d's rule).

## 6. Owner answers (2026-12-01; Q-245–Q-248 in progress/decisions.md at implementation)

- **Q-245 (the prompt's Ask 1): Gate R by the owner.** Once the full `bun run test:e2e` is green three times in a row, the owner walks
  Run C and signs off in chat. Never self-signed.
- **Q-246: journeys (b) and (e) under today's rules** (§3): (b) a declined increase (Not now first, writing nothing) ends with no hold
  and the video open (Q-242); (e) an increase nobody answers is charged at the new price (Q-239); the 30-day hold and Renew for come
  from an unpaid renewal in (d).
- **Q-247: every journey in `renewals.spec.ts`**, as the prompt and S11 name it, even where the P22c–P22g specs walk the same ground.
- **Q-248 (the prompt's Ask 3): Run C notes in the app README**, beside the dev-clock and cron lines, linked from PROGRESS.md.
- The prompt's Ask 2 is settled by P22e (a): journey (d) reaches Payment needed through `/dev/fake-card-update/<licenseId>`.
