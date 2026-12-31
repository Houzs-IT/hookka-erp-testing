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

/** The lists whose entries carry a price ({ value, priceSen }). */
export const PRICED_OPTION_LISTS = [
  "divanHeights",
  "totalHeights",
  "legHeights",
  "specials",
  "sofaLegHeights",
  "sofaSpecials",
] as const;
const PLAIN_OPTION_LISTS = ["gaps", "sofaSizes"] as const;

type Config = Record<string, unknown>;
const listOf = (cfg: Config | null | undefined, key: string): unknown[] => {
  const v = cfg?.[key];
  return Array.isArray(v) ? v : [];
};
const nameOf = (it: unknown): string => {
  const v = it && typeof it === "object" ? (it as CfgItem).value : it;
  return typeof v === "string" ? v : "";
};

/**
 * The customer's own lists plus every option only the company has, at the
 * company's price. What the customer already has is never touched, so
 * mergeVariantsConfig prices an order the same before and after.
 */
export function addMissingOptions(own: Config | null | undefined, company: Config | null | undefined): Config {
  const out: Config = { ...own };
  for (const key of [...PRICED_OPTION_LISTS, ...PLAIN_OPTION_LISTS]) {
    const mine = listOf(own, key);
    const has = new Set(mine.map(nameOf));
    const missing = listOf(company, key).filter((it) => nameOf(it) && !has.has(nameOf(it)));
    if (missing.length > 0) out[key] = [...mine, ...missing];
  }
  return out;
}

/** Whether an option of `before` has another price in `after`, or is gone from it. */
export function optionPriceMoves(before: Config | null | undefined, after: Config | null | undefined): boolean {
  return PRICED_OPTION_LISTS.some((key) => {
    const now = new Map(listOf(after, key).map((it) => [nameOf(it), (it as CfgItem | null)?.priceSen]));
    return listOf(before, key).some((it) => nameOf(it) && (!now.has(nameOf(it)) || now.get(nameOf(it)) !== (it as CfgItem).priceSen));
  });
}
