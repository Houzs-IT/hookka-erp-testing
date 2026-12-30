// ---------------------------------------------------------------------------
// do-all-returned — which delivery orders have nothing left to bill because
// everything on them came back on a delivery return (owner 2026-12-27: no need
// to collect money). The invoice, its refusals and every "delivered, not
// invoiced" list ask here, so they agree.
//
// A cancelled return never happened. A REDELIVERED one is with the customer
// again (repaired), so the delivery can be billed.
// ---------------------------------------------------------------------------
import { everythingCameBack, returnableByLine, returnedQtyByPo, type ReturnedLine } from "../../lib/delivery-return-qty";
import { inChunks } from "./in-chunks";

type Db = {
  prepare(sql: string): {
    bind(...args: unknown[]): { all<T = unknown>(): Promise<{ results?: T[] }> };
  };
};
export type DoReturnedLine = ReturnedLine & { doId: string; redelivered: boolean };

/** The lines of every return on these delivery orders that was not cancelled. */
export async function loadReturnedLines(db: Db, doIds: string[]): Promise<DoReturnedLine[]> {
  try {
    const rows = await inChunks(doIds, async (ids, ph) => {
      const res = await db
        .prepare(
          `SELECT dr.delivery_order_id AS "doId", dr.status AS "status",
                  dri.production_order_id AS "poId", dri.product_code AS "productCode",
                  dri.quantity AS qty
             FROM delivery_return_items dri
             JOIN delivery_returns dr ON dr.id = dri.delivery_return_id
            WHERE dr.delivery_order_id IN (${ph}) AND dr.status <> 'CANCELLED'`,
        )
        .bind(...ids)
        .all<{ doId: string; status: string; poId: string | null; productCode: string | null; qty: number }>();
      return res.results ?? [];
    });
    return rows.map((r) => ({
      doId: r.doId,
      redelivered: r.status === "REDELIVERED",
      productionOrderId: r.poId || null,
      productCode: r.productCode ?? "",
      quantity: Number(r.qty) || 0,
    }));
  } catch (err) {
    // The tables are made by the first return. Any other failure must be heard:
    // read as "no returns" it would bill goods that came back.
    if (/does not exist|no such table/i.test(err instanceof Error ? err.message : String(err))) return [];
    throw err;
  }
}

/**
 * What of each line is with the customer now, so may be billed: the delivered
 * quantity less what came back and was not re-delivered. The invoice dialog and
 * the invoice itself both ask here.
 */
export async function loadStayedQty(
  db: Db,
  doId: string,
  lines: { productionOrderId?: string | null; productCode?: string | null; quantity?: number | null }[],
): Promise<{ stayed: number[]; someAway: boolean; allAway: boolean }> {
  const away = (await loadReturnedLines(db, [doId])).filter((r) => !r.redelivered);
  return {
    stayed: returnableByLine(lines, returnedQtyByPo(away)),
    someAway: away.length > 0,
    allAway: everythingCameBack(lines, away),
  };
}

/** Of these delivery orders, the ones with nothing to bill. */
export async function loadDosAllReturned(db: Db, doIds: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  const returned = (await loadReturnedLines(db, doIds)).filter((r) => !r.redelivered);
  if (returned.length === 0) return out;
  const lines = await inChunks([...new Set(returned.map((r) => r.doId))], async (ids, ph) => {
    const res = await db
      .prepare(
        `SELECT deliveryOrderId AS "doId", productionOrderId AS "productionOrderId",
                productCode AS "productCode", quantity AS "quantity"
           FROM delivery_order_items WHERE deliveryOrderId IN (${ph}) ORDER BY id`,
      )
      .bind(...ids)
      .all<{ doId: string; productionOrderId: string | null; productCode: string | null; quantity: number }>();
    return res.results ?? [];
  });
  for (const id of new Set(returned.map((r) => r.doId))) {
    if (everythingCameBack(lines.filter((l) => l.doId === id), returned.filter((r) => r.doId === id))) out.add(id);
  }
  return out;
}

/** Marks the delivered, unbilled rows of a list that have nothing to bill. */
export async function markNothingToInvoice(
  db: Db,
  rows: Record<string, unknown>[],
): Promise<void> {
  const open = rows.filter((r) => ["DELIVERED", "SIGNED"].includes(String(r.status)) && !r.invoiceNo);
  if (open.length === 0) return;
  const back = await loadDosAllReturned(db, open.map((r) => String(r.id)));
  for (const r of open) if (back.has(String(r.id))) r.nothingToInvoice = true;
}
