# P22b — Renewal schema, the renewal plan and the renewal state machines: audit and plan

Status: **built (2026-11-28)**, on the owner's go-ahead (Q-216) and "implement". Two more owner answers came during the
build: Q-220 (the origin CHECK's body, fixed by `0006_renewal_origin_fix`) and Q-221 (the video lock is `FOR NO KEY UPDATE`).
PROGRESS.md's P22b entry and AD-131–AD-135 record what was built.
Prompt: `mvp-plan/prompts/P22b-renewal-schema-plan.md`.
Audit: five read-only auditors, one each for the schema, the licensing server, the pure rules, the buyer and creator screens, and
the dev clock with the tests. They read the prompt, docs 01–08 and the code. I spot-checked their key claims.

## 1. Step 0

- **Fast checks:** `bun run check:step0`: typecheck, lint (972 files) and unit (235 files, 5278 tests) are green. The tree is the
  one of the last green `check:full` (P22 with its review and simplify pass, 2026-11-27T23:43:29Z), so integration and e2e weren't
  rerun.
- **Recorded in PROGRESS.md:** `bun --version` 1.4.3. P22's three green full runs with `retries: 0`, including J12, `my-licenses.spec`
  and every responsive spec on four projects.
- **Gate A: pending owner.** The prompt says stop and ask (07 D128: M6b follows Gate A). This is **Q-216**.
- **Greps, all as expected:**
  - No `waitForTimeout`. Both `.auth` files are git-ignored. `mock_access_|mock_refresh_` appears 0 times in the server log.
  - The nine e2e specs and the three responsive files are present.
  - The 10 renewal tuples are in `values.ts`, and `RENEWABLE_TERM_KEYS = EXCLUSIVE_TERM_KEYS`.
  - `src/db` has no renewal schema yet. `transitions.ts` has the three empty renewal entries, and `isTerminal` already lists both
    endings.
  - `issue.ts` has the exclusive copy and the ≤ 1-year assert. The snapshot has `renewalOfCode`.
  - `listBuyerLicenses`, `getBuyerLicense` and the five buyer files exist, with `renewal: null`.
  - `publicStatus` still takes `{ revokedAt, endsAt }`. Availability has no `origin` filter.
  - `scripts/dev-expire-request.ts` exists. `scripts/dev-shift-license.ts`, `src/lib/renewals` and `src/server/renewals` don't.
  - No `bun:` imports or `Bun.*` calls. No payments-driver call inside a `db.transaction` callback in `src/server/licensing`.
- **Migrations on disk:**
  - `0000_init` holds `renewal_pending`, `renewal_canceled`, `renewal_failed`, `renewal_charge` and `renewal_checkout`.
  - `license_request_buyer_email_lower` is in `0004`, and `license_request_exclusive_fields` is in `0002`.
- **Not run:** the psql lines against the dev database (Q-188, Q-196). The shape test and the migration greps prove the same
  things on the test database.

## 2. Questions for the owner

| # | Question | Recommendation |
|---|---|---|
| Q-216 | Gate A is still pending. Start P22b now, or after your timed run? | Go ahead now. P22b doesn't touch the demo's standard-license path: the demo buys a non-exclusive license, and nothing renews or charges yet. Run Gate A whenever suits you. |
| Q-217 | The prompt's two asks: (1) the dev clock also moves `snapshot.startsAt`/`endsAt` so `/l`, the PDF and `/verify` agree; (2) dev exclusives issued before the migration get no backfill. | Both a. |
| Q-218 | For a chain with auto-renewal off, the row, the panel and `/l` would print "Ends on 20 Nov 2027 · Auto-renewal off" and then "Ends on 20 Nov 2027. Auto-renewal is off." The prompt and 04 show both. 05 (S30, S31, `/l`; lines 315 and 2180) says to leave out a sentence that only repeats the status line. | Follow 05: the status line and the pill, with no repeated sentence. States with something to say (price change, payment needed, reserved) keep their sentence. |
| Q-219 | The "never turned on" line reads "You didn't turn on auto-renewal. You can renew yourself from {lock_date}." For a 30-day term the lock date is its start, so the date is already past on day one. No **Renew now** button exists until P22g. | Until P22g, show only "You didn't turn on auto-renewal." P22g adds the second half together with the button. |

Each one is answered in §7 once you reply.

## 3. Corrections to the prompt (the code or the decision log moved on)

| Prompt says | Code or log says | Plan |
|---|---|---|
| Migration `0003_renewals`, count 4; Step 0 lists three files | Five migrations exist (P19f's `0003_checkout_hold`; P20b's is `0004`; AD-105 and PROGRESS.md:775's rule) | `0005_renewals`, count 6; every Verify grep points at `0005` |
| Shape totals 23 tables, 35 enums, 73 CHECKs | `0001` and `0003` added only columns: 19 / 27 / 60 today | 23 / 35 / 73 hold; also `enums.test.ts` 27 → 35 and the currency-column list 4 → 8 |
| Paste 03 §3.7.2's block | 03 writes DESC indexes without `.nullsFirst()` and includes `[H1]` CHECKs (P03's rule) | Add the `CORE · 0003` lines one by one, so the only DROP is the `email_log_entity_type` pair |
| 03 §4 `license: one(license, { relationName })`, `startedPlan: one(renewalPlan, { relationName })` | A config without `fields` crashes `drizzle()` and fails the type check (P03, decisions.md:67) | Give both `fields`/`references`; name today's `license: one(license)`, which becomes ambiguous |
| Renewal rows: columns per 03 | `checkout_hold_until` has been NOT NULL since `0003_checkout_hold`; renewal rows = `expires_at` (PROGRESS.md:792) | The factories set it, and the dev clock moves it with `expires_at` |
| Deleting a referenced license/request → `23503` | Postgres 18 reports RESTRICT as `23001` (`PG_ERROR.restrict`) | `23001`, on a plan whose first request has no license, so the FK under test is the one that fires |
| `requireBuyerLicense` exists | Dropped in P20b (AD-106) | Two exports |
| "P20b already maps `upcoming`" | It doesn't: no copy, pill dot, sentence or download state (PROGRESS.md:891 gives it to P22b) | Add `upcoming` to `RecordStatus`, `LICENSE_RECORD_COPY`, `verifySentence` ("Starts on {start_date}."), `licenseStatusPill` (neutral, hollow dot), `LicenseDownloads` (PDF only), the row's line 3 and `statusColumn` |
| `rg "THEN 'expired'"` | The SQL is lowercase (`statusColumn`, licenses.ts:31, reused by the admin tab) | One edit covers both |
| `createRenewalPlan(tx, licenseId)` with "the same actor handling" | `issueLicense` passes `{ actor }`; audits only on an inserted row | `createRenewalPlan(tx, licenseId, { actor })` → `{ planId } \| null`; one call after `licenseFor`, which covers insert, idempotent and code-race returns |
| One plan per chain via reconcile and `payment_intent.succeeded` after approval | On the plain fake both are no-ops on an approved row, so they never reach T5 again | Call `issueLicense` twice directly, plus a 10-round race on the scripted double (`exclusive-approve.test.ts`'s pattern) |
| "`captured` is a no-op" | `patchProblem` throws first without `approvedAt` | Pass `{ approvedAt }`; expect `changed: false` |
| `patchProblem` cases | A switch with no default: `renewal_paid` needs a case | `renewal_paid`: `stripePaymentIntentId`, `authorizedAt`, `approvedAt` (03 T16); failed and canceled: `renewalClosedAt` + a reason from the tuple; the four fields join `.set({…})` |
| — | `availability.test.ts:328-340` inserts `renewal_canceled`/`renewal_failed` rows with origin `checkout` | They become auto-renewal fixtures (new CHECK `origin_fields`) |
| e2e `approveRequest`, `publishDemoVideo` | `approveRequest` is gone | `approveInInbox(page, licensee)` with one licensee per purchase; `publishDemoVideo` (each test has its own creator) |
| Responsive specs: "add a license to the seed" | They assert one row, one record, one link | Filter by code or licensee; the exclusive goes on its own video |
| Dev clock: this term and later ones | Called on a later term, it would leave earlier terms behind (I39) | Move every term of the chain by the same delta |
| Dev clock args "as dev-expire-request (Zod)" | That parser treats `-1d` as a flag and uses `isUuid`, not Zod | `--ends-in` takes the next argument as is; Zod checks `/^-?\d+[dh]$/`; a unit test for `-1d` |
| Ask 1 a: "the only code that ever rewrites a snapshot" | The e2e helpers `forceLicenseExclusive`/`forceLicenseExpired` do too | "the only non-test code"; JS `toISOString()` values (Zod needs `Z`) |
| P22c Step 0 expects `license-approved` with "no renewal line yet" | P22b adds the doesn't-renew line | Recorded for P22c |

## 4. Decisions taken (judgment, stated; override any)

- **Display:**
  - Status line on rows, panel and `/l` (07 D134); `null` for `reserved`, `ended` and standard licenses (the prompt; "Renews on" a past
    date would be false).
  - Revoked chain: «Ended» and "This license was revoked, so it won't renew." (prompt, 04 §11.11), without the duplicate
    `license_revoked` reason line.
  - "Ended on {date}." uses `revoked_at` when revoked, else `ends_at`.
  - Reason lines show in `auto_renew_off` and `reserved` only. On `/l` (a forwardable link) there is no reason line, per 04 §10.2
    item 9a's list.
  - Price per state (04 §9.37): agreed for on-states, current otherwise.
- **`RenewalView`** adds `autoRenewChangedAt`, the creator `handle` and `renewalLastDeclineCode` (the D136 variant).
  `renewalDisplayCopy(view, { timeZone })`. `{respond_by}` renders through the viewer-zone client piece P17 uses; it's unreachable
  before P22f anyway.
- **`creatorRenewalLabel(i, now)`**, in the buyer's order: revoked or ended → Ended; reserved → Reserved until; term over → Ended;
  on; off.
- **Loads:**
  - Renewal views load on the detail page, not inside `getBuyerLicense`, which also backs both download routes.
  - `loadRenewalViews` selects explicit columns: never `buyer_email` or card fields.
- **My licenses** folds rows by `license.renewal_plan_id` (the running term, else the latest start), not by an `origin` filter.
  Rows needing the buyer come first, then P20b's newest-first.
- **The panel** uses the existing hairline-bordered card (`LICENSE_FACTS_CARD`): in light mode, `surface` on `canvas` is invisible.
- **`/dashboard/licenses`**: one `Renewal` `DataColumn` after Status. It serves both tiers: the stacked rows use the header as their
  label. With no proposal or buyer-action columns there, every on-state reads the same "on" line (noted for P22e/P22f).
- **The license-approved line** keys on the plan (`license.renewal_plan_id` joined, `!autoRenew`), not on `exclusive`. Copy lives in
  `request-copy.ts` beside `exclusiveApproved`.
- **No extra CHECK** on `renewal_plan.buyer_email` (it's copied from a checked request). No schema beyond the prompt.

## 5. Build plan

1. **Schema:**
   - The 8 pgEnums, `renewals.ts`, the `licensing.ts` and `ops.ts` lines, relations (P03 fix) and types.
   - `bun run db:generate --name renewals`, then read `0005_renewals.sql` against the greps.
   - Migrate dev and test (a second run applies nothing) and run `db:check`.
   - Update the shape test and `enums.test.ts`.
2. **Pure rules:**
   - `src/lib/renewals/` `constants`, `schedule` (goldens, both TZs), `plan-transitions`, `price` and `display`.
   - `transitions.ts`: the renewal events and tuples, with the exhaustive tests.
3. **Server:**
   - `applyTransition`'s renewal patch rules.
   - `src/server/renewals/plan.ts`: `applyPlanTransition` and `createRenewalPlan`, called from `issueLicense`.
   - The availability `origin` filter and the `license-approved` line.
4. **`publicStatus` `upcoming`** and every caller (§3 row).
5. **Display:**
   - `src/server/renewals/view.ts`, the My licenses fold, `BuyerLicenseRow` line 4 and `RenewalPanel` (account and token).
   - `/licenses/[id]` and `/l` placement.
   - `/dashboard/licenses`: the Renewal column and the status line.
6. **Dev clock:** `scripts/lib/shift-license.ts`, the CLI, its unit test and the README.
7. **Tests:**
   - Factories and `renewal-schema.test.ts` (with §3's fixes); the availability fixture fix.
   - A new test in `my-licenses.spec.ts`: 1-year exclusive, 6-month exclusive and a standard license, one buyer, about 600 s.
   - The two responsive specs, restructured.
8. **Verify:**
   - The prompt's Verify, adapted to `0005`; `check:full`.
   - The five widths plus 2560 in light and dark, in the preview browser.
   - PROGRESS and decisions. Commit only on your "commit and push".

## 6. Risks

- **Size.** This is the largest prompt since P19f (estimated 105 min); its scope realistically runs past that. If it heads past 2×,
  I stop and say so (AGENTS §3).
- **e2e time.** About +10–15 worker-minutes, maybe +1 min on the wall clock.
- **drizzle-kit and the import cycle.** The first cycle between schema files. The auditor judges it safe; the fallback is the
  tables in `licensing.ts` (no SQL change).

## 7. Owner answers (2026-11-28)

- **Q-216:** go ahead with P22b now. The owner runs Gate A whenever suits them. This is the explicit go-ahead 07 D128 and Step 0
  ask for; Gate A stays pending owner.
- **Q-217:** both a. The dev clock moves `snapshot.startsAt`/`endsAt` with the columns (dev/test only; the only non-test code that
  rewrites a snapshot). There is no backfill: pre-migration dev exclusives show like a standard license.
- **Q-218:** follow 05. Rows, the panel and `/l` show the pill and the status line, and leave out a sentence that only repeats it
  (plain `auto_renew_off`). States with news keep their sentence. The e2e asserts the status line and the pill, not the repeated
  sentence.
- **Q-219:** until P22g, the never-on reason line reads "You didn't turn on auto-renewal." P22g adds "You can renew yourself from
  {lock_date}." together with **Renew now**.
