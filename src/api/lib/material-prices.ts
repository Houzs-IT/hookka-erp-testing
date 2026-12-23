// Supplier prices of every material as they stand TODAY: a saved future price
// has not started yet (effective-dated, like customer prices). Shared by the
// product costing and the WIP cost so both read one price.
import { todayYmdMY } from "../../lib/utils";
import { pickPrice, priceInEffect, type BindingIn, type PriceHistoryIn } from "../../lib/product-costing";

export async function loadBindingsInEffect(db: D1Database): Promise<BindingIn[]> {
  const [bindRes, histRes] = await Promise.all([
    db
      .prepare(
        `SELECT b.id AS "id", b.materialCode AS "materialCode", b.unitPrice AS "unitPrice", b.currency AS "currency",
                b.isMainSupplier AS "isMainSupplier", COALESCE(b.effectiveFrom, b.priceValidFrom) AS "effectiveFrom",
                s.name AS "supplierName"
           FROM supplier_material_bindings b
           LEFT JOIN suppliers s ON s.id = b.supplierId`,
      )
      .all<BindingIn & { id: string }>(),
    db
      .prepare(
        `SELECT bindingId AS "bindingId", oldPrice AS "oldPrice", newPrice AS "newPrice",
                COALESCE(effectiveFrom, changedDate) AS "effectiveFrom", changedDate AS "changedDate"
           FROM price_histories`,
      )
      .all<PriceHistoryIn & { bindingId: string }>()
      .catch(() => ({ results: [] as (PriceHistoryIn & { bindingId: string })[] })),
  ]);
  const today = todayYmdMY();
  const historyBy = new Map<string, PriceHistoryIn[]>();
  for (const h of histRes.results ?? []) {
    const list = historyBy.get(h.bindingId) ?? [];
    list.push(h);
    historyBy.set(h.bindingId, list);
  }
  const bindings: BindingIn[] = [];
  for (const b of bindRes.results ?? []) {
    const now = priceInEffect(b, historyBy.get(b.id) ?? [], today);
    if (now) bindings.push({ ...b, unitPrice: now.priceSen, effectiveFrom: now.effectiveFrom || b.effectiveFrom });
  }
  return bindings;
}

/** Material code (upper-case) -> sen per base unit. No usable price = absent. */
export function priceByMaterial(bindings: readonly BindingIn[]): Map<string, number> {
  const byCode = new Map<string, BindingIn[]>();
  for (const b of bindings) {
    const code = String(b.materialCode ?? "").trim().toUpperCase();
    byCode.set(code, [...(byCode.get(code) ?? []), b]);
  }
  const out = new Map<string, number>();
  for (const [code, list] of byCode) {
    const price = pickPrice(list);
    if (price) out.set(code, price.priceSen);
  }
  return out;
}
