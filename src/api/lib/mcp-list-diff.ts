// ---------------------------------------------------------------------------
// mcp-list-diff.ts — what changed INSIDE a list (a BOM's WIPs, an order's
// lines), one line per value, for the approval (owner 2026-12-22). A change of
// one minute in a BOM used to show as two walls of the same code.
//
// Every difference is listed; nothing is left out silently: a value that
// moved, a line added or removed, a changed order, and the fields the change
// does not send. The exact body stays under "Exactly what runs".
// ---------------------------------------------------------------------------
type Obj = Record<string, unknown>;
export type ListChange = { field: string; key: string; before: unknown; after: unknown };

const isPlain = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const s = (v: unknown): string => (v === undefined || v === null ? "" : String(v));
const eq = (a: unknown, b: unknown): boolean => {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => eq(x, b[i]));
  if (isPlain(a) && isPlain(b)) {
    const ks = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...ks].every((k) => eq(a[k], b[k]));
  }
  return (a ?? null) === (b ?? null);
};
const isLines = (v: unknown): v is Obj[] => Array.isArray(v) && v.length > 0 && v.every(isPlain);

/** Fields that tell lines apart, best first. */
const KEYS = ["id", "productionOrderId", "invoiceId", "productCode", "materialCode", "itemCode", "code", "deptCode", "accountCode", "name"];
/** What a person calls a line. */
const NAMES = ["wipCode", "productCode", "materialCode", "itemCode", "code", "deptCode", "accountCode", "name", "lineNo", "id"];
const nameOf = (r: Obj, i: number): string => s(NAMES.map((k) => r[k]).find((v) => s(v))) || `line ${i + 1}`;

function keyFor(a: Obj[], b: Obj[]): string | null {
  const uniq = (rows: Obj[], k: string) => rows.every((r) => s(r[k])) && new Set(rows.map((r) => s(r[k]))).size === rows.length;
  return KEYS.find((k) => uniq(a, k) && uniq(b, k)) ?? null;
}

/** null = not two lists of lines (or a value that was never read): show the value itself. */
export function listChanges(label: string, before: unknown, after: unknown, upsertKey?: string): ListChange[] | null {
  if (!isLines(before) || !isLines(after)) return null;
  const out: ListChange[] = [];
  // A list the ERP only adds to or updates (a month's stock-take values, outsource rates): only the rows sent change,
  // matched on their key; the rows not sent stay as they are and are not listed (2026-12-22: shown as "removed").
  if (upsertKey) {
    for (const [i, r] of after.entries()) {
      const was = before.find((x) => s(x[upsertKey]) === s(r[upsertKey]));
      const here = `${label} › ${s(r[upsertKey]) || nameOf(r, i)}`;
      if (!was) out.push({ field: here, key: label, before: "(none)", after: r });
      else for (const k of Object.keys(r)) if (k !== upsertKey && !eq(was[k], r[k])) out.push({ field: `${here} › ${k}`, key: k, before: was[k], after: r[k] });
    }
    return out;
  }
  const notSent = new Set<string>();
  const walk = (b: unknown, a: unknown, path: string, key: string, depth: number): void => {
    if (eq(b, a)) return;
    if (depth < 16 && Array.isArray(b) && Array.isArray(a) && [...b, ...a].every(isPlain)) {
      const was = b as Obj[];
      const now = a as Obj[];
      const k = keyFor(was, now);
      const at = (r: Obj, i: number) => (k ? was.findIndex((x) => s(x[k]) === s(r[k])) : i < was.length ? i : -1);
      const found = now.map(at);
      now.forEach((r, i) => {
        const here = `${path} › ${nameOf(r, i)}`;
        if (found[i] < 0) out.push({ field: here, key, before: "(none)", after: r });
        else walk(was[found[i]], r, here, key, depth + 1);
      });
      was.forEach((r, i) => {
        if (!found.includes(i)) out.push({ field: `${path} › ${nameOf(r, i)}`, key, before: r, after: "(removed)" });
      });
      const order = found.filter((i) => i >= 0);
      if (order.some((x, i) => i > 0 && x < order[i - 1])) out.push({ field: `${path} › order of the lines`, key, before: "as now", after: "changed" });
      return;
    }
    if (depth < 16 && isPlain(b) && isPlain(a)) {
      for (const k of Object.keys(a)) walk(b[k], a[k], `${path} › ${k}`, k, depth + 1);
      for (const k of Object.keys(b)) if (!(k in a) && s(b[k])) notSent.add(k);
      return;
    }
    out.push({ field: path, key, before: b, after: a });
  };
  walk(before, after, label, label, 0);
  if (notSent.size) out.push({ field: `${label} › fields not sent`, key: label, before: [...notSent].sort().join(", "), after: "(left to the ERP)" });
  return out;
}
