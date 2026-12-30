// The driver hands columns back in camelCase (`estValueSen`); a page written against the
// table reads `est_value_sen` and finds nothing (BUG-2026-12-30-015310). For a route that
// answers whole rows (SELECT *): the same row under both names.
export function bothNames<T extends object>(row: T): T & Record<string, unknown> {
  const out = { ...row } as Record<string, unknown>;
  for (const [key, value] of Object.entries(row)) {
    const snake = key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
    if (!(snake in out)) out[snake] = value;
  }
  return out as T & Record<string, unknown>;
}
