// Overview-only helper (kept out of m-finance-lib.ts, which the Aging / Receivable screens share).
import type { AgingBucketKey, AgingRowLike } from "./m-finance-lib";

/** The parties with money in one aging bucket, largest first (zero buckets left out). */
export function agingPartiesInBucket(
  rows: readonly (AgingRowLike & { customerId?: string; customerName?: string; supplierId?: string; supplierName?: string })[],
  key: AgingBucketKey,
): { id: string; name: string; sen: number }[] {
  return rows
    .map((r, i) => ({ id: r.customerId ?? r.supplierId ?? String(i), name: r.customerName ?? r.supplierName ?? "—", sen: r[key] ?? 0 }))
    .filter((x) => x.sen !== 0)
    .sort((a, b) => Math.abs(b.sen) - Math.abs(a.sen));
}
