// ---------------------------------------------------------------------------
// monthly-number.ts — the next number of a document that numbers itself
// <PREFIX>-<YYMM>-<NNN>: the highest one in use, plus one.
//
// Two things every generator must get right, kept in one place:
//   - "highest" compares the digits as a NUMBER. As text, -1000 sorts below
//     -999, so after the 1,000th document of a month every new one was handed
//     1000 again.
//   - only numbers that are exactly prefix + digits count. A cancelled invoice
//     is renamed INV-YYMM-005-V1; that is not a number in the run.
// The digits are compared by length and then text once leading zeros are off,
// which is numeric order without a CAST that a badly keyed number could break.
//
// Padding is a minimum: 999 is followed by 1000, and issued numbers never move.
// The read is fresh, because Hyperdrive would repeat a cached "highest" for up
// to a minute and hand out a number that was just taken.
// ---------------------------------------------------------------------------
import { freshReads } from "./db-reads";
import { isUniqueViolation } from "./supplier-binding-unique";

/** Fixed names from code, never caller input. */
export type NumberSeries = { table: string; column: string };
type Scope = { column: string; value: string };

/** The highest number issued under `prefix` (which ends in "-"), 0 when none. */
export async function highestIssued(
  db: D1Database,
  series: NumberSeries,
  prefix: string,
  scope?: Scope,
): Promise<number> {
  const { table, column } = series;
  const digits = `SUBSTR(${column}, ${prefix.length + 1})`;
  const row = await freshReads(db)
    .prepare(
      `SELECT ${column} FROM ${table} WHERE ${scope ? `${scope.column} = ? AND ` : ""}${column} LIKE ? AND LTRIM(${digits}, '0123456789') = '' ORDER BY LENGTH(LTRIM(${digits}, '0')) DESC, LTRIM(${digits}, '0') DESC LIMIT 1`,
    )
    .bind(...(scope ? [scope.value] : []), `${prefix}%`)
    .first<Record<string, unknown>>();
  // One column was asked for; the adapter may hand it back in camelCase.
  const last = row ? String(row[column] ?? Object.values(row)[0] ?? "") : "";
  const tail = last.startsWith(prefix) ? last.slice(prefix.length) : "";
  return /^\d+$/.test(tail) ? Number(tail) : 0;
}

/** The next free number of the run, padded to at least `digits`. */
export async function nextMonthlyNumber(
  db: D1Database,
  series: NumberSeries,
  prefix: string,
  opts: { digits?: number; scope?: Scope } = {},
): Promise<string> {
  const highest = await highestIssued(db, series, prefix, opts.scope);
  return `${prefix}${String(highest + 1).padStart(opts.digits ?? 3, "0")}`;
}

/**
 * Save under `no`. When another save took that number in the same moment (the
 * table's unique index refuses it), read the next one and save once more.
 * A refusal while the number is still the next free one is about something
 * else, so it passes through unchanged.
 *
 * `alreadyDone`: the save that took the number may have been the SAME job (two
 * people billing one delivery). The number clash is then what stops the second
 * copy, so when it answers true the refusal stands and nothing is saved again.
 * Pass it wherever a one-per-source rule is only checked before the save; its
 * reads must be fresh.
 */
export async function saveWithNumber<T>(
  no: string,
  readNext: () => Promise<string>,
  save: (no: string) => Promise<T>,
  alreadyDone?: () => Promise<boolean>,
): Promise<{ no: string; saved: T }> {
  try {
    return { no, saved: await save(no) };
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    if (await alreadyDone?.()) throw err;
    const next = await readNext();
    if (next === no) throw err;
    return { no: next, saved: await save(next) };
  }
}
