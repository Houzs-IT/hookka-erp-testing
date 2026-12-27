// ---------------------------------------------------------------------------
// material-used-in — which products' bills of material name a raw material, and
// how much of it one finished piece takes.
//
// The bills in use are bom_templates (ACTIVE), walked by the product costing
// engine: quantities are per finished piece at the bill's base size, wastage and
// sheet cut sizes included. Fabric and legs picked on the order ("from order")
// name no material, so they are not counted.
// ---------------------------------------------------------------------------
import { computeCosting, type BomIn, type RawMaterialIn } from "../../lib/product-costing";

export type ProductUsingMaterial = {
  productCode: string;
  productName: string;
  category: string;
  qtyPerUnit: number;
  unit: string;
};

function parse<T>(raw: unknown, fallback: T): T {
  if (raw == null) return fallback;
  if (typeof raw !== "string") return raw as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** kv variants-config sheetDefaults, keyed by item group (upper-case). */
export async function loadSheetDefaults(db: D1Database): Promise<Record<string, { length: number; width: number }>> {
  const out: Record<string, { length: number; width: number }> = {};
  const row = await db
    .prepare("SELECT value FROM kv_config WHERE key = ?")
    .bind("variants-config")
    .first<{ value: string }>()
    .catch(() => null);
  const sd = parse<{ sheetDefaults?: Record<string, { length?: unknown; width?: unknown }> }>(row?.value ?? null, {})
    ?.sheetDefaults;
  if (sd && typeof sd === "object") {
    for (const [k, v] of Object.entries(sd)) {
      const l = Number(v?.length);
      const w = Number(v?.width);
      if (l > 0 && w > 0) out[k.toUpperCase()] = { length: l, width: w };
    }
  }
  return out;
}

/** `nameHas` also takes a line whose typed name contains it (the assistant's fabric search). */
export async function productsUsingMaterial(
  db: D1Database,
  orgId: string,
  itemCode: string,
  opts: { nameHas?: string; limit?: number } = {},
): Promise<ProductUsingMaterial[]> {
  const [bomRes, rmRes, sheetDefaults] = await Promise.all([
    db
      .prepare(
        `SELECT b.*, p.code AS "usedCode", p.name AS "usedName", p.category AS "usedCategory"
           FROM bom_templates b
           JOIN products p ON p.code = b.productCode
          WHERE p.orgId = ? AND COALESCE(b.orgId, p.orgId) = p.orgId AND b.versionStatus = 'ACTIVE'
          ORDER BY p.code, b.effectiveFrom DESC`,
      )
      .bind(orgId)
      .all<Record<string, unknown>>(),
    db.prepare("SELECT * FROM raw_materials WHERE orgId = ?").bind(orgId).all<Record<string, unknown>>(),
    loadSheetDefaults(db),
  ]);
  const rawMaterials: RawMaterialIn[] = (rmRes.results ?? []).map((r) => ({
    itemCode: String(r.itemCode ?? r.item_code ?? ""),
    description: (r.description ?? null) as string | null,
    baseUOM: (r.baseUOM ?? r.base_uom ?? null) as string | null,
    itemGroup: (r.itemGroup ?? r.item_group ?? null) as string | null,
    sheetLengthIn: (r.sheet_length_in ?? r.sheetLengthIn ?? null) as number | null,
    sheetWidthIn: (r.sheet_width_in ?? r.sheetWidthIn ?? null) as number | null,
  }));

  const code = itemCode.trim().toUpperCase();
  const nameHas = opts.nameHas?.trim().toLowerCase();
  const limit = opts.limit ?? Infinity;
  const seen = new Set<string>();
  const out: ProductUsingMaterial[] = [];
  for (const t of bomRes.results ?? []) {
    const productCode = String(t.usedCode ?? "");
    if (seen.has(productCode)) continue;
    seen.add(productCode);
    const wips = parse<unknown>(t.wipComponents ?? t.wip_components, []);
    const list = Array.isArray(wips) ? wips : (wips as { components?: unknown } | null)?.components;
    const bom: BomIn = {
      l1Materials: parse(t.l1_materials ?? t.l1Materials, []),
      wipComponents: Array.isArray(list) ? list : [],
    };
    let qty = 0;
    let unit: string | null = null;
    for (const node of computeCosting({ bom, rawMaterials, bindings: [], sheetDefaults }).nodes) {
      for (const m of node.materials) {
        if (m.status === "fabric-tier" || m.status === "from-order") continue;
        if (m.code.toUpperCase() !== code && !(nameHas && m.name.toLowerCase().includes(nameHas))) continue;
        qty += m.qty;
        unit ??= m.unit || m.priceUnit;
      }
    }
    if (unit === null) continue;
    out.push({
      productCode,
      productName: String(t.usedName ?? ""),
      category: String(t.usedCategory ?? ""),
      qtyPerUnit: Math.round(qty * 10_000) / 10_000,
      unit,
    });
    if (out.length >= limit) break;
  }
  return out;
}
