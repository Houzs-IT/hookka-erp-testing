// ---------------------------------------------------------------------------
// so-price-writeback.ts — the DB side of an SO line re-price, shared by the SO
// price edit (PATCH /api/sales-orders/:id/prices, HK-0156) and the invoice
// price edit write-back (PUT /api/invoices/:id { priceEdits }, HK-0221).
// The price rule itself is pure, in so-price-edit.ts.
// ---------------------------------------------------------------------------
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import { repriceSoItems, type PriceChange, type StoredPriceItem } from "./so-price-edit";
import { ensureInvoiceSoItemLinkColumn, resolveSoItemIdsForPoIds } from "./invoice-so-item-link";
import { genOverrideId } from "../routes/sales-orders/_helpers";

/** A non-cancelled invoice billing one SO (direct, by SO number, or via its DOs). Values: `liveInvoiceBinds`. */
export const LIVE_INVOICE_SQL = `SELECT id FROM invoices
        WHERE (salesOrderId = ? OR companySOId = ?
               OR deliveryOrderId IN (SELECT id FROM delivery_orders WHERE salesOrderId = ?)
               -- a DO shared with another order: the bill is headed by that one
               OR deliveryOrderId IN (SELECT di.deliveryOrderId FROM delivery_order_items di
                                        JOIN production_orders po ON po.id = di.productionOrderId
                                       WHERE po.salesOrderId = ?))
          AND status <> 'CANCELLED'`;

export const liveInvoiceBinds = (so: { id: string; companySOId?: string | null }): string[] =>
  [so.id, so.companySOId ?? "", so.id, so.id];

export async function soHasLiveInvoice(
  db: D1Database,
  so: { id: string; companySOId?: string | null },
): Promise<boolean> {
  const row = await db.prepare(`${LIVE_INVOICE_SQL} LIMIT 1`).bind(...liveInvoiceBinds(so)).first<{ id: string }>();
  return !!row;
}

/** SO line updates + one price_overrides row per changed line + the SO total. */
export function soRepriceStatements(
  db: D1Database,
  so: { id: string; companySOId?: string | null },
  changed: PriceChange[],
  subtotalSen: number,
  reason: string,
  actor: string,
  now: string,
): D1PreparedStatement[] {
  const statements: D1PreparedStatement[] = [];
  for (const ch of changed) {
    statements.push(
      db
        .prepare(
          `UPDATE sales_order_items
              SET basePriceSen = ?, unitPriceSen = ?, lineTotalSen = ?
            WHERE id = ? AND salesOrderId = ?`,
        )
        .bind(ch.basePriceSen, ch.unitPriceSen, ch.lineTotalSen, ch.id, so.id),
      db
        .prepare(
          `INSERT INTO price_overrides
             (id, soId, soNumber, lineIndex, originalPrice, overridePrice,
              reason, approvedBy, timestamp)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(genOverrideId(), so.id, so.companySOId ?? "", ch.lineIndex,
          ch.oldUnitPriceSen, ch.unitPriceSen, reason, actor, now),
    );
  }
  statements.push(
    db
      .prepare("UPDATE sales_orders SET subtotalSen = ?, totalSen = ?, updated_at = ? WHERE id = ?")
      .bind(subtotalSen, subtotalSen, now, so.id),
  );
  return statements;
}

const n = (v: unknown) => Number(v) || 0;

/**
 * HK-0221: put each edited invoice line's unit price onto the SO line it
 * bills. The SO keeps its surcharges, qty and discount (same rule as the SO
 * price edit), so base = invoice unit − SO surcharges. One SO line is often
 * billed by several invoice lines (one per piece); it is written only when all
 * of this invoice's lines for it carry the same unit. A line with no unique SO
 * line, a CLOSED / CANCELLED SO, or an SO the new price cannot be expressed on,
 * is skipped and named.
 */
export async function soBackfillFromInvoicePrices(
  db: D1Database,
  /** Every line of the invoice after the edit; `edited` marks the ones this save changed. */
  lines: { invoiceItemId: string; unitPriceSen: number; edited: boolean }[],
  reason: string,
  actor: string,
  now: string,
): Promise<{ statements: D1PreparedStatement[]; skipped: string[] }> {
  const statements: D1PreparedStatement[] = [];
  const skipped: string[] = [];
  if (!lines.some((l) => l.edited)) return { statements, skipped };

  await ensureInvoiceSoItemLinkColumn(db);
  const linkRes = await db
    .prepare(
      `SELECT id, so_item_id AS "soItemId", production_order_id AS "productionOrderId"
         FROM invoice_items WHERE id IN (${lines.map(() => "?").join(",")})`,
    )
    .bind(...lines.map((l) => l.invoiceItemId))
    .all<{ id: string; soItemId: string | null; productionOrderId: string | null }>();
  const links = linkRes.results ?? [];
  const byPo = await resolveSoItemIdsForPoIds(
    db,
    links.filter((r) => !r.soItemId && r.productionOrderId).map((r) => r.productionOrderId as string),
  );
  const unitsBySoItem = new Map<string, { units: Set<number>; edited: boolean }>();
  for (const l of lines) {
    const link = links.find((r) => r.id === l.invoiceItemId);
    const soItemId = link?.soItemId || byPo.get(link?.productionOrderId ?? "")?.soItemId;
    if (!soItemId) {
      if (l.edited) skipped.push(`Invoice line ${l.invoiceItemId}: no unique sales order line`);
      continue;
    }
    const g = unitsBySoItem.get(soItemId) ?? { units: new Set<number>(), edited: false };
    g.units.add(l.unitPriceSen);
    g.edited ||= l.edited;
    unitsBySoItem.set(soItemId, g);
  }
  const unitBySoItem = new Map<string, number>();
  for (const [soItemId, g] of unitsBySoItem) {
    if (!g.edited) continue;
    if (g.units.size === 1) unitBySoItem.set(soItemId, [...g.units][0]);
    else skipped.push(`Sales order line ${soItemId}: this invoice bills it at ${[...g.units].join(" / ")} sen`);
  }
  if (unitBySoItem.size === 0) return { statements, skipped };

  const soIdRes = await db
    .prepare(
      `SELECT DISTINCT salesOrderId FROM sales_order_items
        WHERE id IN (${[...unitBySoItem.keys()].map(() => "?").join(",")})`,
    )
    .bind(...unitBySoItem.keys())
    .all<{ salesOrderId: string }>();
  for (const { salesOrderId } of soIdRes.results ?? []) {
    const so = await db
      .prepare("SELECT id, companySOId, status FROM sales_orders WHERE id = ?")
      .bind(salesOrderId)
      .first<{ id: string; companySOId: string | null; status: string }>();
    if (!so) continue;
    if (so.status === "CLOSED" || so.status === "CANCELLED") {
      skipped.push(`${so.companySOId ?? so.id}: order is ${so.status}`);
      continue;
    }
    const itemsRes = await db
      .prepare("SELECT * FROM sales_order_items WHERE salesOrderId = ? ORDER BY lineNo ASC")
      .bind(so.id)
      .all<StoredPriceItem>();
    const stored = itemsRes.results ?? [];
    const edits = stored
      .filter((s) => unitBySoItem.has(s.id))
      .map((s) => ({
        id: s.id,
        basePriceSen:
          (unitBySoItem.get(s.id) ?? 0) -
          n(s.divanPriceSen) - n(s.legPriceSen) - n(s.totalHeightPriceSen) - n(s.specialOrderPriceSen),
      }));
    const priced = repriceSoItems(stored, edits);
    if (!priced.ok) {
      skipped.push(`${so.companySOId ?? so.id}: ${priced.error}`);
      continue;
    }
    if (priced.changed.length === 0) continue;
    statements.push(...soRepriceStatements(db, so, priced.changed, priced.subtotalSen, reason, actor, now));
  }
  return { statements, skipped };
}
