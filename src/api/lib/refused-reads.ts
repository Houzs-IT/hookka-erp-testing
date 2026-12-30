// ---------------------------------------------------------------------------
// refused-reads — "the database did not answer" is not "there is nothing".
//
// Many loaders catch a failed read and go on with nothing, so that a table which
// does not exist yet cannot take a page down. A database that is too busy to answer
// looks the same to them: payroll then runs without advances, penalties or KPI pay,
// and My Pay is worked out with the built-in pay rules (BUG-2026-12-28-054844).
//
// The adapter notes every read the database refused (SupabaseAdapter.refused). Who is
// about to store or pay looks here first, so no loader can hide it.
// ---------------------------------------------------------------------------

/** What the database refused to answer since this request began; empty for a test stub. */
export const refusedReads = (db: object): readonly unknown[] => (db as { refused?: unknown[] }).refused ?? [];

/** Throws the first refusal after the `before` ones known already: "try again" (503), not a wrong figure. */
export function stopIfRefused(db: object, before = 0): void {
  const refused = refusedReads(db);
  if (refused.length > before) throw refused[before];
}

/** A figure worked out from many reads: without one of them it is another figure, then none at all. */
export async function whole<T>(db: object, work: () => Promise<T>): Promise<T> {
  const before = refusedReads(db).length;
  const out = await work();
  stopIfRefused(db, before);
  return out;
}

/** The same question is being asked again: only that answer counts. */
export function askedAgain(db: object, e: unknown): void {
  const refused = (db as { refused?: unknown[] }).refused;
  const at = refused?.lastIndexOf(e) ?? -1;
  if (at >= 0) refused!.splice(at, 1);
}
