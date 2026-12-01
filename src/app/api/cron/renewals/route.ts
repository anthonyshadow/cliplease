import { isCronAuthorized } from "@/server/cron/auth";
import { NO_STORE, unauthorizedJson } from "@/server/http";
import { errorName, logEvent } from "@/server/log";
import { runRenewalCron } from "@/server/renewals/cron";

// GET /api/cron/renewals (02 §4.2, §8.7; 07 D124, D134): Vercel Cron "30 7 * * *" from P30 (load-bearing:
// renewalChargeSlot assumes RENEWALS_CRON_UTC), curled locally (the README) and from e2e until then. Without
// `Bearer <CRON_SECRET>` it answers the API's 401 and runs nothing; otherwise the renewals run's totals as JSON, never
// cached. Safe to run twice. The Authorization header is never logged.

/** A run, with its steps' 45 s budget and the answer. */
export const maxDuration = 60;

export async function GET(request: Request) {
  if (!isCronAuthorized(request.headers.get("authorization"))) {
    return unauthorizedJson();
  }
  try {
    return Response.json(await runRenewalCron(), { headers: NO_STORE });
  } catch (error) {
    // A step's opening query failed (the steps log and skip what fails per plan): the name only, since a database
    // error's message can hold bound values.
    logEvent("error", "cron.renewals_failed", { error: errorName(error) });
    return Response.json(
      { error: { code: "cron_failed" } },
      { status: 500, headers: NO_STORE },
    );
  }
}
