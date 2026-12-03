import type { R2_KEYS } from "../../src/server/env";

/** Fake R2 settings for the env and R2 driver unit tests: never real credentials, never sent anywhere. */
export const R2_TEST_ENV: Record<(typeof R2_KEYS)[number], string> = {
  R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
  R2_ACCESS_KEY_ID: "test-r2-access-key-id",
  R2_SECRET_ACCESS_KEY: "test-r2-secret-access-key-value",
  R2_BUCKET: "cliplease-test",
};
