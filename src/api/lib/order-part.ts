// order-part — an order line's part, in the fields spareFits compares.
import { partFromWipKey, spareModelOf, type OrderPart, type SpareBom, type SpareProduct } from "./spare-wip";
import { num, str, type Row } from "./work-order-tables";

const field = (p: Row, camel: string): unknown =>
  p[camel] ?? p[camel.replace(/[A-Z]/g, (ch) => `_${ch.toLowerCase()}`)];

/** `po` is a production_orders row. */
export function orderPartOf(
  po: Row,
  part: { wipType: string; partName: string },
  model: string,
  deptCode: string,
): OrderPart {
  const divan = num(field(po, "divanHeightInches"));
  return {
    category: str(field(po, "itemCategory")).toUpperCase(),
    model,
    productCode: str(field(po, "productCode")),
    wipType: part.wipType,
    partName: part.partName,
    deptCode,
    sizeCode: str(field(po, "sizeCode")),
    sizeLabel: str(field(po, "sizeLabel")),
    specialOrder: str(field(po, "specialOrder")),
    fabricCode: str(field(po, "fabricCode")),
    divanHeightInches: divan || null,
    totalHeightInches: num(field(po, "gapInches")) + divan + num(field(po, "legHeightInches")) || null,
  };
}

/** Product code → the model its parts are named by (its active BOM's, else its
 *  own). Reads names only, never the BOM trees. */
export async function loadProductModels(db: D1Database, orgId: string): Promise<Map<string, string>> {
  const [products, boms] = await Promise.all([
    db.prepare("SELECT code, base_model FROM products WHERE org_id = ?").bind(orgId).all<Row>(),
    db
      .prepare(
        `SELECT product_code, base_model FROM bom_templates
          WHERE version_status = 'ACTIVE' ORDER BY effective_from DESC`,
      )
      .all<Row>(),
  ]);
  const bomOf = new Map<string, SpareBom>();
  for (const b of boms.results ?? []) {
    const code = str(field(b, "productCode"));
    if (!bomOf.has(code)) {
      bomOf.set(code, { productCode: code, baseModel: str(field(b, "baseModel")) || null, wipComponents: null, l1Processes: null });
    }
  }
  const out = new Map<string, string>();
  for (const p of products.results ?? []) {
    const code = str(p.code);
    if (!code) continue;
    const product: SpareProduct = { code, category: "", baseModel: str(field(p, "baseModel")) || null, sizeCode: null, sizeLabel: null };
    out.set(code, spareModelOf(product, bomOf.get(code)));
  }
  return out;
}

export { partFromWipKey };
