import { sql } from "drizzle-orm";
import { license } from "./schema";

// A license's term dates live twice: in its columns and in its snapshot, which /l, the PDF and /verify read. Every
// writer that moves a term after issue (the free extension, Q-240; the dev clock, 07 D124) sets both through here. Not
// server-only: scripts/lib/shift-license.ts imports it.

/** The snapshot's ISO form (a `Z`, as its schema reads it), never Postgres's `+00:00`; JSON null for no end. */
const isoJson = (at: Date | null) =>
  at ? sql`to_jsonb(${at.toISOString()}::text)` : sql`'null'::jsonb`;

/** A license `.set()` for a term's new end (and start, when it moves too), its snapshot's included. */
export function licenseTermDates(i: { startsAt?: Date; endsAt: Date | null }) {
  const withStart = i.startsAt
    ? sql`jsonb_set(${license.snapshot}, '{startsAt}', ${isoJson(i.startsAt)})`
    : sql`${license.snapshot}`;
  return {
    ...(i.startsAt ? { startsAt: i.startsAt } : {}),
    endsAt: i.endsAt,
    snapshot: sql`jsonb_set(${withStart}, '{endsAt}', ${isoJson(i.endsAt)})`,
  };
}
