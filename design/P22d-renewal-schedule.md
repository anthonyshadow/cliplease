# P22d — Renewal schedule: the 45-day price lock, reminders and the renewals cron: audit and plan

Status: **built (2026-11-30)**, on the owner's "Implement P22d" after the answers in §7 (Q1 and Q2 changed the plan).
PROGRESS.md's P22d entry and AD-144–AD-149 record what was built and where it differs from this plan.
Prompt: `mvp-plan/prompts/P22d-renewal-schedule-lock-reminders.md` (644 lines, estimate 120 min).
Audit: the prompt's Step 0 items against the code, 07 D122–D124 and D133–D135, 07 §10.2–10.4, 02 §5.13 (`lock.ts`,
`notices.ts`, `reservation.ts`, `cron.ts`), 04 §9.37 (`RenewalFacts`), 05 §8's renewal frames and table, and what P22b
and P22c left for P22d in PROGRESS.md.

## 1. Step 0

- **Fast checks:** `bun run check:step0 auto-renew-opt-in.spec.ts license-page.responsive.spec.ts`: typecheck, lint
  and unit (5558) are green. The code is that of the last green `check:full` (P22c after its simplify pass,
  2026-11-29T15:05:43Z: integration 1329, e2e 365 on all four projects), so integration and e2e weren't run again.
  That covers the prompt's `test:int`, `availability`, `buyer-licenses`, P22c's files, `exclusive-reserved.spec.ts`
  and `my-licenses.spec.ts`.
- **Status:** P22c ✅ (commit `393f1db`, pushed). The status line reads "Current prompt: P22d · Last verified: P22c".
  `bun --version` prints 1.4.3.
- **Schema:** `0005_renewals.sql` and `0006_renewal_origin_fix.sql`, 7 migrations on disk (the prompt's `0003_renewals`
  and count 4 are the kit's old names, PROGRESS.md:775, AD-131). This prompt adds no migration.
- **P22b's core:** all present:
  - `createRenewalPlan`, `applyPlanTransition`, `RENEWAL_PLAN_TRANSITIONS` and `renewalDisplayState`, and
    `renewal_paid` in the transitions;
  - every constant with 07 §10.2's value; no lead or retry constant;
  - `schedule.ts` (`renewalChargeSlot`, `reminderDueAtsFor`, `renewalSchedule`, with their goldens);
  - `price.ts` (`RenewalPrice`, `currentRenewalPrice`, `OPEN_PROPOSAL_STATUSES`);
  - the `renewals` system actor.
- **P22c's pieces:** all present:
  - `autoRenew: z.boolean()` and both refusals;
  - `recordRenewalConsent`, `saveCardForRenewal`, `cus_fake_` / `pm_fake_`, and `detachSavedCard({ requestId })`;
  - the e2e `autoRenew` option, on `LicenseChoice` in `tests/e2e/helpers/buyer.ts`. `buyLicense(browser, url, { …,
    exclusive: true, autoRenew: true })` ticks the box and confirms the email.
- **The base:**
  - `sendQueuedEmails(ids)`, `retryEmailOutbox({ limit, stopAt })`, `isCronAuthorized` and the expire-requests route;
  - `formatEmailDateTime`, `formatMoney`, `formatLicenseDate`, `generateBuyerToken` / `revealBuyerToken` and
    `getBuyerLicense`, and `/licenses/[licenseId]`;
  - `'renewal-locked'` and `'renewal-reminder'` are already in `EmailTemplateId`.
- **Already exists (extended, not recreated):**
  - `src/components/buyer/renewal-panel.tsx` (P22b's read-only panel);
  - `src/server/renewals/view.ts` (`loadRenewalViews`, `licenseRenewalView`);
  - `scripts/dev-shift-license.ts` with `scripts/lib/shift-license.ts` (P22b, AD-135).
- **Missing, as expected:**
  - `lock.ts`, `notices.ts`, `reservation.ts`, `cron.ts`, `rows.ts`, `facts.ts` and `run-context.ts`;
  - the renewals route;
  - `renewal-facts.tsx` and `src/lib/renewals/reminders.ts`;
  - `/dashboard/licenses/[licenseId]` (P22f creates it).
- **Code rules:** no `bun:` or `Bun.` anywhere. No driver call inside a `db.transaction` callback in
  `src/server/renewals` or `src/server/licensing`.
- **Not run:**
  - The dev-DB `psql` checks (Q-188: no psql on dev). The [int] tests assert the same rows.
  - The `.env.local` `CRON_SECRET` grep (standing rule: no `.env*` reads). The route reads `env.CRON_SECRET` through
    `isCronAuthorized`, as expire-requests does.

## 2. Questions for the owner

1. **Email copy for `renewal-locked` and `renewal-reminder`** (DRAFT, OQ-28). Two proposals exist: the prompt's Ask 1
   and 05 §8's frames. They differ:

   | | Prompt Ask 1 | 05 §8 frames |
   |---|---|---|
   | Reminder subjects | "Your license {code} renews on {renewal_date}", "Your license {code} ends on {end_date}", "Confirm your card to renew license {code}" | "Your license renews on {renewal_date}", "Your license ends on {end_date}", "Confirm your card for your renewal" |
   | Lock body | the price with its breakdown, "This is the price for this renewal. It changes only if you accept a new one.", the D134 charge line, turn off before then | "renews automatically on {date}. This renewal can't cost more unless you accept a new price." |
   | Card in the body | none | "We'll charge your Visa •••• 4242" |
   | Button | one, **Open My licenses** | **Manage auto-renewal**, or **Renew now** in manual mode |

   - In both, the date in subjects and first paragraphs is UTC (`formatLicenseDate`'s date part). `RenewalFacts`' date
     row is in the buyer's zone (`formatEmailDateTime`).
   - The link inside `RenewalFacts` follows Q-223 either way: "Manage or turn off auto-renewal in My licenses" →
     `{APP_URL}/licenses/<id>`. That replaces 04 §9.37's "Manage or cancel auto-renewal".
   - **Recommended: the prompt's copy.** It is the newest and states the D134 charge line in full. It also keeps card
     digits out of the email, as P22c's license-approved does. And "Renew now" doesn't exist until P22g, so that
     button would lead nowhere.
2. **The lock on My licenses** (no doc string exists).
   - a) **(recommended)** On `/licenses/[licenseId]`, after the lock, the "Renewal price" row shows the locked amount.
     Under the status line goes "Price locked: {total}, renews on {renewal_date}." (new copy). The `/licenses` rows stay
     as they are.
   - b) The same, plus the line on the `/licenses` row.
   - c) No new line: only the price row switches to the locked amount.
3. **Several reminder slots already due** (after an outage or a dev clock shift):
   - a) **(recommended)** Send only the latest due slot, so no "30 days" email arrives a week before the date.
   - b) Send every due slot not yet sent.
4. **Size.** The prompt estimates 120 min. With 9 new server and email files, two templates, the panel change, a
   48-case [int] file and a two-buyer e2e walk, it will run well past 2× (AGENTS.md §3). P22c ran about as long.
   - a) **(recommended)** Build it in one go, as P22b and P22c were.
   - b) Split it: the engine and emails first, then the panel, lazy run and e2e as a second commit.

Already answered, recorded and not asked: OQ-19, OQ-21, OQ-28, OQ-43, OQ-45, OQ-46, OQ-47, OQ-48, OQ-49, OQ-51, Q-188,
Q-218, Q-223.

## 3. Corrections to the prompt (the code or 07 moved on)

- **The dev clock is P22b's** (AD-135). Task 7 shrinks to the README note with the renewals curl. Its behavior stays:
  - It moves the `renewal-*` and `auto-renew-changed` emails' `created_at` / `sent_at` by the same offset. 07 D134
    says so ("the dev script still shifts the chain's notice `sent_at` by the same offset"). That wins over the
    prompt's "never touches email_log" and over its P22e follow-up line.
  - It sets an auto row's `renewal_due_at` to `renewalChargeSlot(new end)`, not old + Δ (07 D134; Verify step 3's
    `due_ok` expects exactly this).
  - Its JSON is `{ licenseId, shiftedMs, licenses, renewalRows, proposals, reservations, emails }`, not the
    prompt's shape.
- **Renewal rows set `checkout_hold_until = expires_at`.** The column has been NOT NULL since P19f, and P22b's
  `insertRenewalRequest` does the same. The prompt's field list leaves it out.
- **The lock on My licenses extends P22b's `RenewalView`, not `BuyerLicenseDetail`.** The detail page already builds
  its panel from `licenseRenewalView`. A new `lockedPrice: RenewalPrice | null` comes from the open `auto_renewal` row,
  which `loadRenewalViews` already reads. `planId` stays server-side, as now.
- **`currentRenewalPrice` exists**, so `loadRenewalFacts` uses it now (with no proposals it is the agreed price). P22f
  then has nothing to switch.
- **`detachSavedCard` gains the `{ planId }` form** beside P22c's `{ requestId }` form (02 §5.13's signature). It
  detaches with the same key (`pm-detach:<pmId>`), then nulls the plan's card fields. A failure is the same
  `renewal_plan.pm_detach_failed` audit, on the plan.
- **`closeEndedTerms` supersedes the plan's open proposals with `OPEN_PROPOSAL_STATUSES`** (pending, scheduled and an
  unanswered `expired`; 07 §10.2), not just scheduled and pending. None exist before P22f.
- **Names that changed:** `approveRequest` → `approveInInbox`; `requireBuyerLicense` → `getBuyerLicense`.
  `/dashboard/licenses/[licenseId]` doesn't exist, so the lazy run sits on `/licenses/[licenseId]` only (P22f adds the
  creator's call).
- **05 §8 now has renewal frames.** The prompt says it has none. §2 Q1 sets out the differences.
- **`EmailLayout` gains a block slot** for `RenewalFacts` (after the paragraphs, before the button).
- **The cron reuses expire-requests' sweep.** Each step reruns while it fills its batch, no step starts after a 45 s
  budget, and per-row errors are logged by id and skipped.

## 4. Decisions taken (judgment; override any)

- **Lock order (as built):** the video (`lockVideoForLicensing`), then the plan row, then the `license_request` insert.
  07 D110 serializes every path that creates a request per video and AGENTS.md §5 requires the lock (`lint:invariants`
  enforces it), over the prompt's "No video lock". No availability read: renewal rows never count in it. The `ON CONFLICT DO NOTHING` on
  `license_request_open_renewal_uidx` makes a rerun or a race a no-op. `openRenewalRow` returns
  `{ renewalRequestId } | null` (02 §5.13).
- **One clock:** each step reads `now()` from Postgres once and passes it to the pure rules. Intervals are in hours
  (`'1080 hours'`, `'792 hours'`), never days.
- **The `RenewalFacts` date label** is "Renews on" or "Ends", 04 §9.37's and the panel's FactList labels (as built;
  this plan first said "Ends on").
- **The lock line is only on `/licenses/[licenseId]`.** The "Renewal price" row shows the locked amount wherever the
  view appears (/l too), because that is the amount that will be charged.
- **`emailsSent`** counts the run's own queued rows that are now `sent`, plus `retryEmailOutbox`'s count.
- **The cron JSON** has exactly the four keys built here. Each later prompt adds its own.
- **Audit `renewal_plan.locked`** goes on the plan, with `renewalRequestId`, the amount, the currency and
  `renewalDueAt`. Never an email.
- **Records:** Q-226 onward for answers, AD-144 onward for decisions.

## 5. Build plan

1. **Pure rules** (`src/lib/renewals/reminders.ts`, new):
   - slots and modes, `renewalReminderMode`, `reminderTarget` and `dueRenewalReminder` (the latest due slot, none before
     the start, none at or after the target);
   - `reminders.test.ts` with every golden in the prompt; `schedule.test.ts` gains whichever goldens are missing;
   - both run under UTC, `America/Los_Angeles` and `Pacific/Auckland`.
2. **`rows.ts` and `lock.ts`:**
   - `renewalRequestValues` (Task 2's fields plus `checkout_hold_until`);
   - `openRenewalRow(tx, planId)`: lock the plan, re-check, require the latest `auto_renew_on` consent, insert, audit,
     and queue `renewal-locked` only when `lockAt > startsAt`;
   - `openDueRenewals({ limit, planId? }, ctx?)`.
3. **Emails:**
   - `renewal-facts.tsx`, `renewal-locked.tsx`, `renewal-reminder.tsx`, the copy in `src/emails/renewal-copy.ts`, and
     previews for `email:dev`;
   - `src/server/renewals/facts.ts` (`loadRenewalFacts`);
   - a composer in `src/server/email/renewal-emails.ts`, wired into `send.ts`'s `compose`.
   - Unit tests: subjects, three zones, three modes, hygiene and the hex values.
4. **`notices.ts`:** `sendRenewalNotices({ limit, planId? }, ctx?)` over the candidate query. It skips obsolete
   notices and inserts keyed `email_log` rows.
5. **`reservation.ts`:**
   - `closeEndedTerms({ limit, planId? }, ctx?)`, the ended path only: lock and re-check, `ended_without_renewal`,
     supersede open proposals, and after commit `detachSavedCard({ planId })` (added to `auto-renew.ts`);
   - returns `{ reservationsStarted: 0, plansEnded }`.
6. **The cron and the page:**
   - `run-context.ts`; `cron.ts` (`runRenewalCron`, `runRenewalStepsForPlan`); `GET /api/cron/renewals`;
   - `after(() => runRenewalStepsForPlan(planId))` on `/licenses/[licenseId]`;
   - `RenewalView.lockedPrice`, the panel's price row and lock line (Q2), and their unit tests;
   - the README note.
7. **Tests:**
   - `tests/integration/renewal-schedule.test.ts`, on P22b's factories: every Task 8 case, the route, the TZ reruns,
     the dev clock spawn and the concurrent runs;
   - `tests/e2e/renewal-schedule.spec.ts`: buyer A opted in on 1 year (lock, My licenses, d30 through the lazy run, d7,
     h48) and buyer B never on (manual reminder, the end, Exclusive offered again); counts `≥` across projects.
8. **Verify:** the prompt's Verify list; a by-eye pass of the panel (before the lock, after it, ended) and of the two
   emails in every mode; then `check:full`. The dev-server walk's checks are the e2e and [int] tests, as in P22b and
   P22c.

## 6. Risks

- **The e2e walk is clock-sensitive.** Each shift lands 1–25 h after its slot whatever the time of day (the charge
  slot is 3–27 h before the end). The d30 email arrives after the response (lazy `after()`), so the spec polls
  `readLatestEmail`.
- **Parallel projects share the database.** Assert exact numbers only on the chain's own rows; the [int] tests prove
  the zeros.
- **WebKit flakes seen before:** a page refresh cancelled in flight, and prefetch bodies cut by a navigation. The new
  spec leaves pages before their refresh and parks after the network goes idle (P22c's `park`).
- **A cron run racing a lazy run:** covered by the plan lock, the open-row unique index and keyed outbox inserts. The
  [int] `Promise.all` case proves it.

## 7. Owner answers (2026-11-30)

- **Q-226 (Q1): 05 §8's wireframe copy.** It replaces the prompt's Ask 1 strings (DRAFT, OQ-28).
  - **Subjects:**
    - `renewal-locked`: "Your renewal price is locked: {total} on {renewal_date}";
    - `renewal-reminder`: "Your license renews on {renewal_date}" (renews automatically), "Your license ends on
      {end_date}" (renew manually) and "Confirm your card for your renewal" (confirm your card).
  - **First paragraphs:**
    - lock: "Your exclusive license for "{title}" renews automatically on {date}. This renewal can't cost more unless
      you accept a new price.";
    - renews automatically: "Your exclusive license for "{title}" renews automatically on {date}. We'll charge your
      {Brand} •••• {last4}." followed by D134's charge line, then "You can turn off auto-renewal any time before then.";
    - renew manually: "Auto-renewal is off for "{title}". Your license ends on {date}. Renew it from My licenses until
      30 minutes before it ends.";
    - confirm your card: "Your bank updated your card. You'll confirm the renewal payment yourself on {date}.".
  - **Buttons:** **Manage auto-renewal** (lock, renews automatically, confirm your card) and **Renew now** (renew
    manually). Each goes to `{APP_URL}/licenses/<id>`, which signs in with `next` (Q-223's target). The raw URL is
    printed under the button. Renew now on that page arrives with P22g.
  - **Dates:** subjects take the UTC day ("20 Nov 2027"). Body dates take `formatEmailDateTime` in the buyer's zone
    with UTC after it, as 07 D134 has emails print it and as 05's manual frame draws it.
  - **The card:** only in the auto-mode sentence, the brand capitalized and the last 4. It falls back to "your card"
    when the plan holds none. Never in `RenewalFacts` (04 §9.37).
  - **`RenewalFacts`:** stays 04 §9.37's block (License, Renews on / Ends on, Auto-renewal, Renewal price, and Price
    change only when one is open). The link is Q-223's "Manage or turn off auto-renewal in My licenses". 05's frame
    labels the block *(proposed)*, and the question didn't cover it.
- **Q-227 (Q2): the lock line on the detail page and on the row.** After the lock:
  - `/licenses/[licenseId]`'s "Renewal price" row shows the locked amount, and under the status line goes "Price
    locked: {total}, renews on {renewal_date}.";
  - the `/licenses` row adds the same line under its Line 4;
  - both come from `RenewalView.lockedPrice` (the open `auto_renewal` row), and both wrap at 320 px.
- **Q-228 (Q3): only the latest due slot** is queued; an overtaken slot is never sent.
- **Q-229 (Q4): one go**, one commit, as P22b and P22c.

