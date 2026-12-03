import { loadEnvConfig } from "@next/env";
import { defineConfig, devices } from "@playwright/test";

// The real-Stripe demo (P25 Task 7; owner answer Q-264): `bun run test:e2e:stripe`, local only, never in test:e2e or
// CI. It drives the dev server the owner runs with the Stripe driver (`dev-stripe`: PAYMENTS_DRIVER=stripe,
// ENABLED_CURRENCIES=cad, on port 3000) while `stripe listen --project-name cliplease-cad` forwards the CAD account's
// events, so its environment is the app's own: .env.local, loaded by @next/env as next dev loads it (STRIPE_SECRET_KEY_CAD
// for the Stripe reads, DATABASE_URL_UNPOOLED for the read-only checks, CRON_SECRET for the dev clock). No web server:
// the spec refuses to start without the running one. Never logged.
loadEnvConfig(process.cwd(), true);

export default defineConfig({
  testDir: "tests/e2e",
  // The @stripe specs (P25's demo-stripe, later demo-stripe-renewal and demo-stripe-usd); the script greps the tag.
  testMatch: /demo-stripe[\w-]*\.spec\.ts$/,
  // One account, one creator: its purchases run in order.
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: "http://localhost:3000",
    // A missing Checkout field fails in 30 s, not at the 8-minute test timeout.
    actionTimeout: 30_000,
    trace: { mode: "retain-on-failure", screenshots: false },
    screenshot: "only-on-failure",
  },
  projects: [
    { name: "chromium-desktop", use: { ...devices["Desktop Chrome"] } },
  ],
});
