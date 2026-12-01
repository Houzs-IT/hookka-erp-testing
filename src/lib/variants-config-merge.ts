// ---------------------------------------------------------------------------
// variants-config-merge — the ONE merge of the master Maintenance config
// (kv_config 'variants-config') with a customer's own copy
// (kv_config 'variants-config:<customerId>').
//
// Extracted from sales/create.tsx (read-time merge, 2026-05-06) so the CO
// screens (BUG-2026-11-30-642) and the server-side surcharge derivation
// (BUG-2026-11-30-643) apply the customer's own surcharges exactly the way the
// Sales Order screen always has:
//   * array-of-{value} categories merge per `value`: the customer's entry wins
//     (custom pricing), master order first, customer-only entries appended;
//   * plain arrays (e.g. gaps) union, master order first;
//   * non-array categories: customer wins if present, else master.
// Pure — no fetch, no React.
// ---------------------------------------------------------------------------

type CfgItem = { value?: unknown } & Record<string, unknown>;

export function mergeVariantsConfig(
  master: Record<string, unknown> | null | undefined,
  customer: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!master && !customer) return null;
  const out: Record<string, unknown> = {};
  const keys = new Set([...Object.keys(master ?? {}), ...Object.keys(customer ?? {})]);
  for (const k of keys) {
    const m = master?.[k];
    const c = customer?.[k];
    if (Array.isArray(m) && Array.isArray(c)) {
      const cByValue = new Map<string, CfgItem>();
      for (const it of c as CfgItem[]) {
        if (it && typeof it.value === "string") cByValue.set(it.value, it);
      }
      const merged: unknown[] = [];
      const seen = new Set<string>();
      for (const it of m as CfgItem[]) {
        if (!it || typeof it.value !== "string") {
          merged.push(it);
          continue;
        }
        merged.push(cByValue.get(it.value) ?? it);
        seen.add(it.value);
      }
      for (const it of c as CfgItem[]) {
        if (it && typeof it.value === "string" && !seen.has(it.value)) merged.push(it);
      }
      out[k] = merged;
      continue;
    }
    if (Array.isArray(m) || Array.isArray(c)) {
      const seen = new Set<string>();
      const merged: unknown[] = [];
      for (const arr of [m, c]) {
        if (!Array.isArray(arr)) continue;
        for (const v of arr) {
          const key = typeof v === "string" ? v : JSON.stringify(v);
          if (seen.has(key)) continue;
          seen.add(key);
          merged.push(v);
        }
      }
      out[k] = merged;
      continue;
    }
    out[k] = c ?? m;
  }
  return out;
}
