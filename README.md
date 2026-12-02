This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Getting Started

Bun 1.4.3 installs packages and runs scripts; Node 24 runs the app (see `AGENTS.md` §9). Install, then run the development server:

```bash
bun install
bun run dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the landing page by modifying `src/app/(public)/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to load Inter (`src/app/fonts.ts`); Apple devices render the system font first (docs/04-design-system.md §4.1).

## Local development

Vercel Cron doesn't run locally, so call the cron route yourself. With `bun run dev` running:

```bash
export CRON_SECRET="$(grep '^CRON_SECRET=' .env.local | cut -d= -f2-)"   # expects an unquoted value; never paste it anywhere
curl -i -H "Authorization: Bearer $CRON_SECRET" http://localhost:3000/api/cron/expire-requests
```

Without the bearer the route answers 401. With it, it reconciles payment claims stuck for more than 10 minutes, expires the overdue requests, sends the creator transfers a crash or a retry left pending, retries auto-approvals that didn't finish (they fall back to manual approval after 10 minutes), and retries the email outbox, then answers 200 with `Cache-Control: no-store` and the counts: `{"expired":…,"reconciled":…,"moneyMovements":…,"autoApprovals":…,"emailsSent":…}`. Use `-i` to see the status and headers, never `-v`: it prints the request headers, the secret among them.

### Force a request overdue

```bash
bunx tsx scripts/dev-expire-request.ts <requestId> [--no-cron]
```

Development and test only: it refuses any other `APP_ENV`. It moves only that request's `expires_at`, to 1 ms after its authorization, and only while the request is waiting with no approve, decline or expiry in flight. Then it calls the cron route above and prints one JSON line, `{"requestId":…,"expiresAt":…,"cron":{…}}`; `--no-cron` leaves that call to you (`"cron":null`). A request it can't move prints "nothing to do" and exits 1. `env -u CRON_SECRET NODE_ENV=test bunx tsx scripts/dev-expire-request.ts …` loads `.env.test.local` and `.env.test` instead of `.env.local`, so it targets the test database and the e2e app (`env -u` drops a `CRON_SECRET` exported above: a variable already in the shell wins over the env files).

The expired request's copy then names its authorization time as the deadline. An Inbox or request page open in another tab may expire it first (lazy expiry): the cron then reports `"expired":0`.

### Move a license's term (the renewal dev clock)

```bash
bunx tsx scripts/dev-shift-license.ts <licenseId> --ends-in 44d
```

Development and test only: it refuses any other `APP_ENV` (exit 1). `--ends-in` takes whole days or hours, `44d`, `3h` or `-1d` (a term that ended a day ago). It moves the license so it ends that long from now, and by the same offset every other term of its renewal chain, the license snapshot's start and end (so `/l`, the PDF and `/verify` agree), the chain's open renewal row (an automatic one is charged at the new renewal date's slot), its open price proposals, its active reservation and the renewal emails about them. It never touches consent records, checkout requests, money movements or another chain, and calls no cron route. It prints one JSON line of counts, `{"licenseId":…,"shiftedMs":…,"licenses":…,"renewalRows":…,"proposals":…,"reservations":…,"emails":…}`. `NODE_ENV=test bunx tsx scripts/dev-shift-license.ts …` targets the test database.

Then run the renewals cron (07 D124), which locks the renewal price 45 days before the end (a 30-day term from its start), queues the reminders that are due, charges the renewals whose charge slot came (the fake driver), fails the ones still unpaid at their end, and ends chains that ran out without auto-renewal:

```bash
curl -i -H "Authorization: Bearer $CRON_SECRET" http://localhost:3000/api/cron/renewals
```

It answers ten counts, `{"renewalsOpened":…,"noticesQueued":…,"charged":…,"chargeFailures":…,"renewalsFailed":…,"reservationsStarted":…,"plansEnded":…,"reservationsExpired":…,"cardsDetached":…,"emailsSent":…}`; a second call right after answers all zeros. Opening the license in My licenses (`/licenses/<licenseId>`) runs the same steps for that chain after the page answers (never a charge), so a reload shows what changed. A walk through the schedule: `--ends-in 44d` (the price locks: `renewal-locked` in the console), `--ends-in 30d`, `8d` and `2d` (the three reminders), `-1d` on a chain whose auto-renewal is off (it ends). A renewal on an opted-in chain: `--ends-in 44d`, `--ends-in 20d`, then `--ends-in 3h` with a curl after each; the last answers `"charged":1`, My licenses lists the new term «Upcoming», and `renewal-succeeded` is in the console. To see Payment needed instead, open `/dev/fake-card-update/<licenseId>` (development and test only) and press **Send card update** before the `3h` step: the curl answers `"chargeFailures":1`, and `/licenses/<licenseId>` offers **Pay now**.

## Run C — exclusive and auto-renewal (Gate R)

The owner's walk of the renewal journeys (01 §7 Run C, adapted to the owner's price rules: a higher price comes with 45 days' notice and silence renews at it, Q-239; declining it gives no hold, Q-242). `tests/e2e/renewals.spec.ts` walks the same journeys on the test database; this walk is on the dev database, by hand. Every amount is CA$.

### Setup

1. A production build on the dev database: `bun run build && bun run start` (port 3000), with `.env.local` set to `APP_ENV=development`, the mock social provider and the fake payments, local storage and console email drivers. Codes and emails appear in the server's console.
2. In the terminal you'll curl from, export the cron secret as [Local development](#local-development) shows (never print or paste it).

3. A published video with no running license and no pending request: 01 §7's setup (in `/admin` → Videos **Enable** the step-28 video, then as the creator **Check again** on its Demo posting and turn it back on), or any other.
4. Two windows: **Creator** (desktop) and **Buyer** (a private window at 375 × 812).

### Steps 30–34: buy an exclusive license with auto-renewal

| # | Window | Action | Expected |
|---|---|---|---|
| 30 | Creator | `/dashboard/pricing` → "Exclusive licenses": turn on **Offer exclusive licenses**, keep ×3.00, **Save prices**. | "Exclusive: License CA$4,725.00 · Buyer pays CA$5,197.50" for Paid social ads · 1 year · Worldwide; "Prices saved." |
| 31 | Buyer | Open the license link; Paid social ads · 1 year · Worldwide; **Exclusive**; tick **Renew automatically every year**. | The box was unticked; its text names CA$5,197.50, the renewal date and "30 days, 7 days and 48 hours"; the email code prompt shows. |
| 32 | Buyer | Confirm the email with the 6-digit code from the console; fill the details; tick the terms; **Request license · CA$5,197.50**; **Pay**. | Signed in; the fake checkout shows the auto-renewal line; `/r` reads "Waiting for @{handle}" and "Exclusive request". |
| 33 | Creator | `/dashboard`: tap **Approve** on the «Exclusive» request. | "Approved. CA$4,725.00 is on its way to your Stripe balance."; `license-approved` in the console carries "Auto-renewal is on."; the license page reads "This video is licensed exclusively until {date}." |
| 34 | Buyer | Open **My licenses** (`/licenses`), then the license. | Exclusive · Valid, "Renews on {renewal_date} · Auto-renewal on", "Renews automatically on {renewal_date} for CA$5,197.50." and **Turn off auto-renewal**. The address bar is `/licenses/<licenseId>`: that id is the `<licenseId>` below. |

### Steps 35–36: the lock, the reminders and the renewal

```bash
bunx tsx scripts/dev-shift-license.ts <licenseId> --ends-in 44d
```

```bash
curl -s -H "Authorization: Bearer $CRON_SECRET" http://localhost:3000/api/cron/renewals
```

Step 35 answers `"renewalsOpened":1` (on a quiet dev database every other count is 0 apart from `"emailsSent"`), and the console shows `renewal-locked`: "Your renewal price is locked: CA$5,197.50 on {renewal_date}" with the renewal facts.

Step 36: `--ends-in 20d` and a curl (`"noticesQueued":1`, the 30-day reminder), then `--ends-in 3h` and a curl: `"charged":1` (with 3 hours left the charge slot has passed and the cutoff is 2.5 hours away, at any time of day). Reload My licenses: the running term says "Next term CL-… starts on {date}." and the new term is «Upcoming»; `renewal-succeeded` is in the console, and its `/l` link reads "Starts on" and "Renewal of CL-…". The creator's `/dashboard?view=history` shows "Renewed · You get CA$4,725.00", then "Paid out" after a reload. `/admin?tab=licenses` shows the new term «Upcoming» «Exclusive» "Term 2" "Auto-renew on · renews {date}" and the first "Term 1" "Renewed · CL-…", each with its consent records; `/admin?tab=requests` shows the renewal row's Origin "Auto-renewal".

### Alternative ending: a higher price, declined

On a second video (or after revoking the step-33 license in `/admin`, which ends the chain and frees the video), walk 30–34 again, then:

1. Creator: `/dashboard/licenses` → **Details** on the license → **New renewal price** `5250` ("Buyer pays CA$5,775.00 (incl. CA$525.00 service fee) · You get CA$5,250.00") → **Save renewal price**: "Saved. The buyer pays CA$5,775.00 from their renewal on {date}. We've emailed them; they can turn auto-renewal off before then." `renewal-price-proposed` is in the console.
2. Buyer: the license reads "Your renewal on {date} will be charged CA$5,775.00. You don't need to do anything." Tap **Decline**: the notice "Decline the new renewal price?" opens with **Not now** focused. **Not now** closes it and changes nothing. Tap **Decline** again, then **Decline and turn off auto-renewal**: "New price declined. Auto-renewal is off." and "You declined the new price, so auto-renewal turned off. You can still renew at CA$5,775.00." One `renewal-price-response` in the console, no `auto-renew-changed`.
3. `--ends-in -1h` and a curl: `"plansEnded":1`, no reservation. A second buyer opening the license link sees the options again.

### Optional journeys

- **Turn off** (another chain, after 30–34): **Turn off auto-renewal** → the warning ("… Because you're turning it off yourself, we won't hold the video for you after your license ends.") → **Keep it on** changes nothing → **Turn off auto-renewal** again → confirm: "Auto-renewal is off. Your license stays valid until {date}." and `auto-renew-changed` "Auto-renewal is off". `--ends-in -1h` + curl: `"plansEnded":1`; the video opens.
- **A new price stops Renew now** (Q-250): on a chain turned off as in Turn off (before its `-1h` step), `--ends-in 20d`. Open the buyer's license in two tabs, both with **Renew now · CA$5,197.50**. Tab 1: **Renew now** opens the fake Checkout; leave it unpaid. Creator: save `5250`. Tab 2, not reloaded: **Renew now · CA$5,197.50** answers "The renewal price changed. Refresh the page to see the new price." Then open `/licenses/<licenseId>?checkout=canceled` (where Checkout's back link goes): "The renewal price changed while you were checking out, so that checkout was stopped. Check the new price and try again." and **Renew now · CA$5,775.00**.
- **Pay now**: after 30–34, `--ends-in 44d` + curl, then open `/dev/fake-card-update/<licenseId>` and press **Send card update**; `--ends-in 3h` + curl answers `"chargeFailures":1` and `renewal-payment-failed` ("Pay by …") is in the console. The license shows «Payment needed» and **Pay now · CA$5,197.50** → **Pay CA$5,197.50** → "Renewal paid. Your new term starts on {date}."
- **The 30-day hold**: as Pay now, but don't pay: `--ends-in -1h` + curl answers `"reservationsStarted":1`. The buyer's license reads "We're holding this video for you" with **Renew for CA$5,197.50**; a second buyer sees "This video is reserved for its current licensee until {date}." and "Is this your license? Renew it from My licenses."; the creator's page says "The renewal price is locked while the video is reserved." **Renew for CA$5,197.50** → **Pay CA$5,197.50** → "Renewal paid. Your new term starts today."
- **Silence renews at the new price**: after 30–34, the creator saves `5250` as above and the buyer does nothing. `--ends-in 44d` + curl: `renewal-locked` says CA$5,775.00; `--ends-in 8d` + curl (the 7-day reminder at CA$5,775.00); `--ends-in 3h` + curl: `"charged":1` at CA$5,775.00, and the creator gets CA$5,250.00.
- **A 30-day chain**: buy Exclusive · 30 days with **Renew automatically every 30 days** ("7 days and 48 hours"); after Approve, `license-approved` says "Your renewal price for {date} is locked at {total}." and the first curl opens the renewal with no `renewal-locked`. `--ends-in 8d` + curl (the 7-day reminder), `--ends-in 3h` + curl: `"charged":1` and a new 30-day term.

### What to look at

The buyer window at 375 × 812 and the creator and admin windows at 1280, light and dark, on My licenses, `/licenses/<licenseId>`, the license page's notices and `/admin?tab=licenses`; then the same pages at 375, 768, 1024, 1280 and 1920 (and once at 2560), light and dark, with no sideways scroll at any width from 320 to 2560. A tablet look (an iPad, or DevTools at 768 × 1024 and 1024 × 768) and a 1920 look at `/licenses/<licenseId>` and the decline notice (a bottom sheet below 768, a dialog from 768; the 640 column centered at 1920).

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.
