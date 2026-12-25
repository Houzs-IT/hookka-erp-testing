// Child rows as single fields ("Line 2 ABC.unitPriceSen"), so a history entry shows WHICH line changed
// instead of one long list. Feed the result into emitAudit's before / after. Pure.
type Row = Record<string, unknown>;
export function lineFields(rows: readonly Row[], labelOf: (r: Row) => string, fields: readonly string[]): Row {
  const out: Row = {};
  const seen = new Map<string, number>();
  for (const r of rows) {
    const base = labelOf(r).replace(/\./g, " ").trim() || "Line";
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    const label = n > 1 ? `${base} (${n})` : base;
    for (const f of fields) if (r[f] !== undefined && r[f] !== null && r[f] !== "") out[`${label}.${f}`] = r[f];
  }
  return out;
}
