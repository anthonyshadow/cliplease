import "server-only";
import { type Env, env } from "@/server/env";
import type { EmailDriver, EmailProvider } from "../types";
import { createConsoleDriver } from "./console";
import { createResendDriver } from "./resend";

// Which transport sends (P26; research §7): Resend once RESEND_API_KEY is set, else the console driver, which refuses
// to run outside development and test (07 D51), as env.ts refuses an unset key there.

type DriverEnv = Pick<Env, "RESEND_API_KEY" | "APP_ENV">;

/** The provider emails go through now, named without building its driver: a queue insert must never fail on one. */
export function activeEmailProvider(
  e: Pick<Env, "RESEND_API_KEY"> = env,
): EmailProvider {
  return e.RESEND_API_KEY ? "resend" : "console";
}

export function emailDriver(e: DriverEnv = env): EmailDriver {
  return e.RESEND_API_KEY
    ? createResendDriver({ apiKey: e.RESEND_API_KEY })
    : createConsoleDriver({ appEnv: e.APP_ENV });
}
