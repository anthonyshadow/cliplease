# P22f — Renewal price changes: audit and plan

Prompt: `prompts/P22f-renewal-price-changes.md` (120 min). Depends on P22e (✅ `ac45a38`, pushed) and P20b.

**The owner changed the price-increase rule** (§2): an increase is applied after **45 days' notice, opt-out**, not accepted by
the buyer; a short notice **extends the current term for free**. The prompt, 07 D119/D136–D138, docs/08 §2–§4 and §8, 03 §5.7, the
04/05 copy and AGENTS.md §5 all describe the old explicit-accept model. This plan follows the owner; the build keeps the prompt's
structure where it still fits (proposals, the creator page and editor, the buyer card, the decline notice, the emails, the engine
hooks) and drops what the new rule removes.

## 1. Step 0 (P22e)

- `bun run check:step0` with P22e's specs: typecheck, lint, token lint, invariant lint, schema drift and unit (5692 in 250 files)
  green. The code is the code of the last green `check:full` (2026-12-01T20:27:31Z: integration 1407, e2e 381 on four projects), so
  integration and e2e were not rerun. `TZ=America/Los_Angeles` and `TZ=Pacific/Auckland bun run test src/lib/renewals` ✅ 214 each.
- Schema, read from `src/db/schema/renewals.ts` (no psql on dev, Q-188): the seven proposal statuses and two directions;
  `renewal_price_proposal_amounts`, `_direction`, `_window`, `renewal_consent_target`, `_text_version`; the open index over
  `scheduled`, `pending`, `expired`; the due index. `drizzle/` holds 7 migrations (the prompt's "4": the known plan-kit fix).
- P22e's simplify pass moved `markRenewalPaid` to `paid.ts` and `claimRenewalAction` to `claim.ts`; the cron JSON has seven keys.
- Present and reused: `currentRenewalPrice`, `isOpenIncrease`, `OPEN_PROPOSAL_STATUSES` (`price.ts`); `renewalSchedule`,
  `renewalChargeSlot`; the constants; `applyPlanTransition`, `recordRenewalConsent`, `loadRenewalViews`, `loadRenewalFacts`,
  `openRenewalRow`, `sendRenewalNotices` / `queueRenewalReminder`, `closeEndedTerms`, `turnAutoRenewOff`; the pricing helpers
  (`platformFeeCents`, `BASE_PRICE_MIN_CENTS`, `MAX_TOTAL_CENTS`, `PLATFORM_FEE_MIN_CENTS`, `parseWholeDollars`); `requestContext()`;
  `ConfirmSheet` (initial focus on the safe button); `DataTable` action columns; the dev clock's `shiftLicense` (it already moves a
  term's end, its snapshot, the open row, open proposals and the renewal emails: the extension reuses its rules).
- Missing: `proposals.ts`, `/dashboard/licenses/[licenseId]`, `RenewalPriceEditor`, `PriceChangeCard`, the price email templates.
  One inline proposal write to move: `closeEndedTerms` (`reservation.ts:104`).

## 2. Owner answers (2026-12-01)

- **Q-235 → Q-239 (the rule): notice and opt-out.** When the creator raises the renewal price on a chain with auto-renewal on, the
  buyer is emailed at once; with at least **45 days' notice** before the renewal date, doing nothing means the renewal is charged at
  the new price. The buyer doesn't need to accept; they can decline (auto-renewal off) any time before. "No action after the notice
  and before the renewal counts as accepting." The renewal reminders still go out as now. (The first round's Q-235 answer; the
  second round's "keep explicit accept" was reversed in the third: "Notice and opt-out".)
- **Q-240 (short notice): extend the current term for free.** When the renewal is less than 45 days away, the chain's current term
  is extended at no charge so that the renewal falls 45 days after the email; the creator sees a warning before saving (owner's
  example: 35 days left → extended by 10 days; the renewal is then charged at the new price).
- **Q-236 (early accept): "until first claim"** — superseded by Q-240: with the free extension there is nothing to accept early (an
  early acceptance would only give up free days). No Accept action is built.
- **Q-237 (copy): 04 first, then 05, then fills.** 04/05 were written for explicit accept, so most price strings are new here
  (§5, DRAFT, OQ-28); 04 still wins where its string fits (the decline notice, the decrease lines, the creator page's labels).
- **Q-238 (facts row): yes** — `RenewalFacts` shows the price change in every renewal email while one is waiting.
- **Card:** information plus Decline, **with the renewal date** (the owner's addition), no Accept.
- **Reminders:** no separate price reminders; the renewal reminders (d30, d7, h48) state the new price and how to turn
  auto-renewal off.

## 3. The new rules

`R` = the chain's renewal date (the current term's `ends_at`, 07 D134); notice = 45 days (`RENEWAL_PRICE_NOTICE_DAYS`, equal to the
45-day lock); `L = R − 45 d` (the lock).

1. **Auto-renewal off:** any change applies at once (`applied`): it prices Renew now and the reservation. Unchanged (07 D119 rule 1).
2. **Decrease, auto-renewal on:** before the lock → `applied` at once (the next renewal is charged less); inside the lock →
   `scheduled`, applied from the following term by `markRenewalPaid`. Unchanged (rules 3 and 4).
3. **Increase, auto-renewal on, `now ≤ L`** (45 days' notice or more): `pending` (open, declinable) with `window_starts_at = now`,
   `respond_by = R`; the plan's renewal price becomes the new price at once, so the lock opens the renewal row at it. The buyer is
   emailed now. On `markRenewalPaid` the proposal becomes `applied`. Doing nothing is the acceptance; no consent row (the evidence is
   the notice email and the plan's `auto_renew_on` consent).
4. **Increase, auto-renewal on, `now > L`** (short notice): **free extension**. `R' = now + 45 d`. In one transaction under the
   plan lock, after the creator confirmed the warning:
   - the current term's `ends_at` (and its snapshot's `endsAt`) → `R'`; audit `license.extended { from, to, reason:
     'price_notice', proposalId }`; the license PDF, `/l` and `/verify` show the new end and "Exclusive until R'";
   - an open, **unclaimed** renewal row (locked at the old price) → `renewal_canceled` / `superseded` (T19); the lock reopens a row at
     the new price at once (`R' − 45 d = now`, `openRenewalRow`: `expires_at = R'`, `renewal_due_at = renewalChargeSlot(R')`);
   - the proposal `pending` with `respond_by = R'`, the plan price = the new price, the email's extension variant;
   - the term's renewal reminders re-anchor to `R'` (their keys gain the renewal date, so d30, d7 and h48 go out again for the new
     date and the notice guard finds a reminder 7–30 days before the charge).
   - While the upcoming renewal is **being charged** (its row claimed, or waiting on the buyer's Pay now), the change is refused:
     "The renewal on {date} is being charged. Change the price after it renews." (Q-236's "until first claim").
5. **Decline** (the buyer, any time while the increase is `pending` and the renewal row has no live claim): D137 as built — the
   decline notice, `acknowledgedAutoRenewOff: true`, a `price_declined` consent (`price-decline-v1`), auto-renewal off
   (`price_increase_declined`), the open row `renewal_canceled` / `price_increase_not_accepted`, one `renewal-price-response`. An
   extension already granted stays (the license end isn't shortened).
6. **A newer change** supersedes an open one (`scheduled` or `pending`); a new increase may extend again.
7. Gone: the 30-day accept window, `acceptRenewalPrice`, silence turning auto-renewal off (`expireRenewalPriceProposals`,
   `proposalsExpired`, `price_increase_not_answered`), the `d15`/`h72` price reminders, the late "Accept and pay" path
   (`accepted_after_charge_slot`), and the charge's `price_change_pending` guard (an increase never blocks a charge now: the row is
   locked at the notified price). `expired` and `accepted` stay in the enum, unused from here.
8. **Never charged above** the plan's price at the lock, which only rules 3 and 4 raise, and only with 45 days' notice before the
   charge (the I37 sweep checks it).

## 4. Consequences to accept (please read)

- **Exclusive terms over one year.** OQ-43 caps an exclusive term at one year; an extension can push a 1-year term to 1 year + up to
  45 days. Every **30-day chain** gets an extension on any increase (its whole term is inside the lock): 15–45 free days.
- **Issued licenses change.** The extended term's `ends_at`, snapshot, PDF and public record change after issue (audited, the old end
  in the audit data). P22b's dev clock already rewrites the snapshot this way; the record keeps one license, longer.
- **The creator isn't paid for the extra days**; the renewal transfer is unchanged.
- **Docs to update** (not edited in the plan kit, listed as plan-kit fixes as before): 07 D119/D136–D138, docs/08 §2–§4/§8, 03 §5.7,
  04 §9.37/§9.38/§11.11/§11.12, 05 §4.10/§6.12/§8, 06 §15, and the P22g/P22h prompts (no `price_increase_not_answered` reservation,
  no accept-after-silence walk). **AGENTS.md §5** "never treat silence as acceptance (07 D114, D119)" changes to "never charge a
  renewal above the agreed price without 45 days' notice of the new price (owner answers Q-239, Q-240), and never without the
  buyer's auto-renewal consent" — edited in the repo's AGENTS.md (and CLAUDE.md) when P22f is implemented.

## 5. Copy (DRAFT, new unless noted; OQ-28)

- **Creator page** (04 §11.12 labels kept: "New renewal price", the helper, the preview "Buyer pays {total} (incl. {fee} service fee)
  · You get {price}", **Save renewal price**, "Only the buyer can turn auto-renewal off.", "Buyer pays {total} · You get {price}").
  Result lines: increase with notice "Saved. The buyer pays {total} from their renewal on {renewal_date}. We've emailed them; they
  can turn auto-renewal off before then." · auto-renewal off (04) "Saved. If the buyer renews, they pay {total}. We've emailed them
  the new price." · decrease (04) "Saved. The buyer pays {total} from their next renewal. We've told them." · scheduled decrease (04).
  **Extension warning** (a `ConfirmSheet` before saving): title "Extend this license for free?"; body "The renewal on
  {renewal_date} is less than 45 days away. To give the buyer 45 days' notice, their current term is extended to {new_end_date} at no
  charge, and then renews at {total}."; **Save and extend** · **Not now**; result "Saved. The license now ends on {new_end_date} and
  renews at {total}. We've emailed the buyer." Standing line while `pending`: "New price {total} from the renewal on
  {renewal_date}. The buyer can turn auto-renewal off until then." Refusal while charging (above).
- **Buyer card** (`PriceChangeCard`, header "New renewal price", pill **New price**): "@{handle} changed the renewal price to
  {new_total} (license {new_price} + service fee {new_fee}), up from {old_total}. Your renewal on {renewal_date} will be charged
  {new_total}. You don't need to do anything." + "Don't want to renew at this price? Decline before {renewal_date} and auto-renewal
  turns off. Your license stays valid until {end_date}." + (extension) "To give you 45 days' notice, we extended your current term
  to {end_date} at no charge." Button `secondary sm` **Decline**. The decline notice and its toasts as 04/D137 ("New price
  declined. Auto-renewal is off.").
- **Panel sentence** (the `price_change_pending` state, pill "New price"): "Renews automatically on {renewal_date} at the new price,
  {new_total}." Decrease lines as 04.
- **`renewal-price-proposed`** (normal and extension variants; informational as 05 for auto-renewal off). Subject "New renewal price
  for "{title}" from {renewal_date}". Body "@{handle} changed the renewal price to {new_total} per renewal ({interval}; license … +
  service fee …), up from {old_total}. Your renewal on {renewal_date} will be charged {new_total}. You don't need to do anything. If
  you don't want to renew at this price, turn off auto-renewal before {renewal_date} in My licenses." Extension adds "To give you 45
  days' notice, we've extended your current term to {end_date} at no charge." Button **Manage auto-renewal**.
- **`renewal-price-decreased`** as 05 (an off chain: "It applies if you renew."), **`renewal-price-response`** declined only (D137's
  body), **`RenewalFacts`** "Price change: {new_total} from {renewal_date}." No `renewal-price-reminder`, no `auto-renew-changed`
  here (P22g owns it).

## 6. Build plan

1. **Pure rules:** `renewalPriceFor`, `validateRenewalPrice`, `decideRenewalPriceChange` (rules 1–4 with `extendTo`), the notice
   constant; goldens under three zones.
2. **`proposals.ts`:** `proposeRenewalPrice` (plan lock → current term → decision → refusals → supersede → insert → plan price →
   the extension → email → audits), `supersedeOpenProposals`, `applyProposalsOnRenewal` (pending → applied, scheduled decrease →
   applied), `declineRenewalPrice`.
3. **The extension:** `extendCurrentTerm` (license `ends_at` + snapshot, the open row superseded and reopened, audit), shared with
   the dev clock's snapshot rule; renewal-reminder keys re-anchored to the renewal date (P22d's key gains it; old keys stay valid).
4. **Engine hooks:** `markRenewalPaid` → `applyProposalsOnRenewal`; T18/T19 supersede `scheduled`; `applyPlanTransition` supersedes
   every open one on `ended` / `reserved` (replaces `closeEndedTerms`' inline write); the charge's `price_change_pending` guard
   removed; the view's `proposal` (`declinableNow`, `extendedTo`), `recentDecrease`, facts per Q-238.
5. **Emails:** `renewal-price-proposed` (normal, extension, informational), `renewal-price-decreased`, `renewal-price-response`
   (declined), the sender's cases, `RENEWAL_RECORD_TEMPLATES`, previews, unit tests.
6. **Creator:** `getCreatorLicenseDetail` (in `licenses.ts`), `/dashboard/licenses/[licenseId]`, `RenewalPriceEditor` with the
   extension warning, its action, **Details** on every licenses row, the Renewed row's View license.
7. **Buyer:** `PriceChangeCard` (info, renewal date, Decline), the decline notice, `RenewalPanel` placement and the decrease line, the
   decline action with `requestContext()`; one primary per view.
8. **Records:** AGENTS.md §5 and CLAUDE.md's copy of it, decisions Q-235–Q-240 and the AD rows, the plan-kit fixes list.
9. **Tests:** [int] `renewal-price.test.ts` (the rule table incl. extension, decline, supersede, the engine hooks, the I37 + notice
   sweep), e2e `renewal-price.spec.ts` (an increase with notice, a declined one, a short-notice extension via the dev clock), the two
   responsive extensions, unit tests; by-eye; `check:full`.

## 7. Risks

- **Size:** P22e-sized, plus the extension. Built in one go, as P22b–P22e, unless the owner asks for a split.
- **Reminder keys.** Re-anchoring P22d's keys touches its tests (the key format) but not its behavior for unchanged terms.
- **The extension touches licensing** (availability's exclusive window, the reservation's start) through `license.ends_at`, which
  they already read; no new column.
- **Cross-project e2e:** global cron counts, as P22e; the specs assert this run's own rows.
