// A finance read that fails may count as "not set" only when the table or
// column does not exist yet. A lost connection must fail the report: a default
// in its place gives a wrong figure, and the report would be stored as good.
export function isAbsentSchema(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  if (code === "42P01" || code === "42703") return true;
  return /no such (table|column)|(relation|table|column) .* does not exist/i.test(e instanceof Error ? e.message : String(e));
}

/** `.catch(ifAbsent(fallback))`: the fallback for a missing table / column, else the error. */
export const ifAbsent = <T>(fallback: T) => (e: unknown): T => {
  if (isAbsentSchema(e)) return fallback;
  throw e;
};
