// How deep in db.transaction the current async context is (P22e; 07 D24, D120: no payments call ever runs inside a
// transaction). trackTransactions wraps db.transaction so each callback runs one level deeper, per async context (an
// AsyncLocalStorage, so concurrent transactions elsewhere don't count); the scripted double records txDepth() with every
// renewal call, and a test asserts it was 0. Tests only.
import { AsyncLocalStorage } from "node:async_hooks";
import { vi } from "vitest";
import { db } from "../../src/db/client";

const depth = new AsyncLocalStorage<number>();

/** The current async context's db.transaction depth: 0 outside any. */
export const txDepth = (): number => depth.getStore() ?? 0;

/** Wraps db.transaction for the rest of the test file (vitest restores spies with restoreAllMocks). */
export function trackTransactions(): void {
  const original = db.transaction.bind(db);
  vi.spyOn(db, "transaction").mockImplementation(((
    run: Parameters<typeof db.transaction>[0],
    config?: Parameters<typeof db.transaction>[1],
  ) =>
    original(
      (tx) => depth.run(txDepth() + 1, () => run(tx)),
      config,
    )) as typeof db.transaction);
}
