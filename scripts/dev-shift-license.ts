// The renewal dev clock (02 §8.7 "Dev clock"; 07 D124, D134): moves a license's term so it ends `--ends-in` from now,
// with its chain's later and earlier terms, open renewal row, open proposals, active reservation and renewal notices by
// the same offset (scripts/lib/shift-license.ts), and prints one JSON line of counts. Development and test only; it
// calls no cron route: the renewals cron is curled after it (the README). tsx runs this file as CommonJS: no top-level
// await. Env is loaded first and the database client, which validates the environment (src/server/env.ts), is imported
// dynamically after the APP_ENV check. It never prints a secret, a URL or an email.
import { loadEnvConfig } from "@next/env";
import { z } from "zod";
import { parseEndsIn, shiftLicense, shiftRefusal } from "./lib/shift-license";

export const USAGE = [
  "usage: bunx tsx scripts/dev-shift-license.ts <licenseId> --ends-in <n>d|<n>h",
  "  Moves the license's term to end that long from now (e.g. 44d, 3h, -1d), and its renewal chain with it.",
  "  Development and test only.",
].join("\n");

export type DevShiftArgs = { licenseId: string; endsInMs: number };

/**
 * The arguments after the script's path: one license id and `--ends-in <v>` (or `--ends-in=<v>`), in either order.
 * `--ends-in` takes the next argument as it is, so a negative shift ("-1d") isn't read as a flag. Else null.
 */
export function parseDevShiftArgs(
  argv: readonly string[],
): DevShiftArgs | null {
  const rest = [...argv];
  let endsIn: string | undefined;
  const ids: string[] = [];
  while (rest.length > 0) {
    const arg = rest.shift() ?? "";
    if (arg === "--ends-in") {
      if (endsIn !== undefined || rest.length === 0) return null;
      endsIn = rest.shift();
    } else if (arg.startsWith("--ends-in=")) {
      if (endsIn !== undefined) return null;
      endsIn = arg.slice("--ends-in=".length);
    } else if (arg.startsWith("-")) {
      return null;
    } else {
      ids.push(arg);
    }
  }
  if (ids.length !== 1) return null;
  const licenseId = z.uuid().safeParse(ids[0]);
  const endsInMs = parseEndsIn(endsIn ?? "");
  return licenseId.success && endsInMs !== null
    ? { licenseId: licenseId.data, endsInMs }
    : null;
}

async function main(): Promise<void> {
  loadEnvConfig(process.cwd());
  const appEnv = process.env.APP_ENV;
  const refusal = shiftRefusal(appEnv);
  if (refusal) {
    process.stderr.write(`dev-shift-license: ${refusal}\n`);
    process.exitCode = 1;
    return;
  }
  const args = parseDevShiftArgs(process.argv.slice(2));
  if (!args) {
    process.stderr.write(`${USAGE}\n`);
    process.exitCode = 2;
    return;
  }
  const { db, pool } = await import("../src/db/client");
  try {
    const result = await shiftLicense(db, { ...args, appEnv });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } finally {
    await pool.end();
  }
}

// Run directly by tsx (CommonJS); the unit test imports the argument rules, and the [int] test shiftLicense.
if (require.main === module) {
  main().catch((error: unknown) => {
    process.stderr.write(
      `dev-shift-license: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
