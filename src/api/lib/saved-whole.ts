// ---------------------------------------------------------------------------
// saved-whole: a finished card is stored with everything behind it, or not at all.
//
// 28 Dec 2026, a morning rush in the test factory: some phones were told "try
// again" while the card WAS completed and its WIP stock was not. The second try
// found the card done and had no reason to look again.
//
// So the pieces, the card, its events, WIP stock, labour and raw material of one
// card go into ONE transaction. What follows for the ORDER (department, progress,
// finished goods, sales order) comes after it, as before: it is worked out from the
// cards, so doing it again is harmless, and a second scan does it again.
// Inside, two last cards finishing together would each not see the other.
// ---------------------------------------------------------------------------
import { isTransientDbError, type SupabaseAdapter } from "./supabase-compat";

type WholeDb = D1Database & Partial<Pick<SupabaseAdapter, "allOrNothing" | "transaction" | "tolerant" | "inTransaction">>;

const codeOf = (err: unknown): string => String((err as { code?: unknown } | null)?.code ?? "");

/**
 * Could the same work succeed a moment later? Not when the data itself is refused
 * (SQLSTATE 22 value, 23 constraint) or the statement is wrong (42): that fails
 * again, so it must not keep a worker from finishing the card.
 */
export function canTryAgain(err: unknown): boolean {
  return isTransientDbError(err) || (/^[0-9A-Z]{5}$/.test(codeOf(err)) && !/^(22|23|42)/.test(codeOf(err)));
}

/** For a step that is logged and passed over: not when a second try could do it. */
export function throwIfCanTryAgain(err: unknown): void {
  if (canTryAgain(err)) throw err;
}

const waiting = new WeakMap<object, ((db: D1Database) => Promise<unknown>)[]>();

/** Now, or once the transaction `db` belongs to is saved. For what must not hold up
 *  other scans or must see the saved cards. `run` never throws. */
export async function whenSaved(db: D1Database, run: (db: D1Database) => Promise<unknown>): Promise<void> {
  const later = waiting.get(db);
  if (later) later.push(run);
  else await run(db);
}

/** Collects what `whenSaved` gets for this transaction. Answers how to run it after the commit. */
export function holdUntilSaved(tx: D1Database): (db: D1Database) => Promise<void> {
  const later: ((db: D1Database) => Promise<unknown>)[] = [];
  waiting.set(tx, later);
  return async (db) => {
    for (const run of later) await run(db);
  };
}

/** Is `db` a transaction that is still open? */
export const isOpenTransaction = (db: D1Database): boolean => (db as WholeDb).inTransaction === true;

/** The same transaction, where a failed `batch` undoes only itself. */
export const tolerant = (db: D1Database): D1Database =>
  ((db as WholeDb).tolerant?.() as unknown as D1Database | undefined) ?? db;

const MAX_TRIES = 3;

/**
 * Runs `work` in one transaction. A refusal leaves nothing behind and is thrown, so
 * `work` may run more than once and must not keep anything from the time before.
 * A database without transactions of this kind (tests), or one already inside a
 * transaction (a trial run), just runs it.
 */
export async function savedWhole<T>(db: D1Database, work: (tx: D1Database) => Promise<T>): Promise<T> {
  const own = db as WholeDb;
  if (!own.allOrNothing || !own.transaction || own.inTransaction) return work(db);
  let runLater = async (_db: D1Database): Promise<void> => {};
  const once = (adapter: SupabaseAdapter): Promise<T> => {
    const tx = adapter as unknown as D1Database;
    runLater = holdUntilSaved(tx);
    return work(tx);
  };
  const save = async (): Promise<T> => {
    for (let tries = 1; ; tries++) {
      try {
        return await own.allOrNothing!(once);
      } catch (err) {
        // Two scans waited for each other, or one read what the other changed.
        if (/^(40P01|40001)$/.test(codeOf(err)) && tries < MAX_TRIES) continue;
        if (canTryAgain(err)) throw err;
        // The data of one step is at fault. Each step then fails for itself, as it did
        // before (events kept aside, a claim passed over), still in one transaction.
        console.error("[saved-whole] refused, step by step now", err);
        return own.transaction!(once);
      }
    }
  };
  const out = await save();
  await runLater(db);
  return out;
}
