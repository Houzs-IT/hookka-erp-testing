// ---------------------------------------------------------------------------
// fg-completion.ts — what happens when production orders reach COMPLETED: the
// raw material nobody deducted yet, one FG unit per box, one cost lot per
// order, its FG_COMPLETED and WIP_COMPLETED ledger rows, and the Floor default.
//
// Any number of orders, one code path. Every write says "only if it is not
// there yet", so a replay adds nothing and repairs what is missing.
//
// Labour (LABOR_POSTED) is posted per job card before this runs, so the cost
// roll-up below finds it on the ledger.
// ---------------------------------------------------------------------------
import { loadFgOrders, loadFgProducts, planFgUnits, type FgOrder, type FgProduct } from "../routes/fg-units";
import { todayYmdMY } from "../../lib/utils";
import { halves } from "./halves";
import { rackPackingCardsOnFloor } from "./packing-rack-write";
import { canTryAgain, savedWhole, tolerant } from "./saved-whole";
import { loadPartStockOrderIds } from "./work-order-tables";
import { loadDeadStockOrderIds } from "./dead-stock-marks";
import { buildFgUnitBatchStampStatement } from "./fg-batch-link";
import { consumeRawMaterials, genLedgerId, type ConsumeReads, type ConsumeResult } from "./po-cost-cascade";
import { freshAll } from "./worker-penalties";
import { marks, tuples } from "./sql-values";

/** One order. Throws when it could not be finished. */
export async function postProductionOrderCompletion(db: D1Database, poId: string): Promise<void> {
  const { failed } = await postProductionOrdersCompletion(db, [poId]);
  if (failed.has(poId)) throw failed.get(poId);
}

/** By order id: why it could not be finished; the material it was short of; and
 *  why none of its remaining material was taken, though it is finished. */
export type FinishResult = {
  failed: Map<string, unknown>;
  shortages: Map<string, ConsumeResult["shortages"]>;
  notTaken: Map<string, unknown>;
};

/**
 * Post the finished goods of these orders. Nothing of a failed order's boxes,
 * lot or ledger rows is left behind. An order that no longer exists is ignored.
 */
export async function postProductionOrdersCompletion(
  db: D1Database,
  poIds: string[],
  reads?: ConsumeReads,
): Promise<FinishResult> {
  const result: FinishResult = { failed: new Map(), shortages: new Map(), notTaken: new Map() };
  await finishInHalves(db, poIds, reads, result);
  return result;
}

async function finishInHalves(
  db: D1Database,
  poIds: string[],
  reads: ConsumeReads | undefined,
  result: FinishResult,
): Promise<void> {
  if (poIds.length === 0) return;
  try {
    await finishOrders(db, poIds, reads, result);
  } catch (err) {
    if (poIds.length === 1) {
      result.failed.set(poIds[0], err);
      return;
    }
    // No finished goods were written for any of them: in smaller groups, down to the bad one.
    console.error("[postProductionOrdersCompletion] retrying in halves", err);
    for (const half of halves(poIds)) await finishInHalves(db, half, reads, result);
  }
}

async function finishOrders(
  db: D1Database,
  poIds: string[],
  reads: ConsumeReads | undefined,
  result: FinishResult,
): Promise<void> {
  // An extra part made for stock ends at one department: no finished product.
  // Finished dead stock got its pieces and its lot when it was put in (lib/
  // dead-stock-fg.ts): there is no completion to post. Leave both out.
  const [partIds, deadIds] = await Promise.all([loadPartStockOrderIds(db), loadDeadStockOrderIds(db)]);
  const wantedIds = poIds.filter((id) => !partIds.has(id) && !deadIds.has(id));
  const found = wantedIds.length > 0 ? await loadFgOrders(db, wantedIds) : [];
  const products = await loadFgProducts(db, found);
  const { errors } = await planFgUnits(db, found, products);
  for (const [poId, reason] of errors) result.failed.set(poId, reason);
  const rack = (on: D1Database) => rackPackingCardsOnFloor(on, poIds.filter((id) => !result.failed.has(id)));
  const orders = found.filter((po) => !errors.has(po.id));
  if (orders.length === 0) return rack(db);
  const lots = await planLots(db, orders.filter((po) => !po.hasLot), products);

  // Before the lots, which take their material cost from these rows.
  await takeMaterial(db, orders, reads, result);

  // The goods and their Floor place together: an order that has goods is complete, and
  // one cut off before that is found again (finish-left-orders.ts).
  await savedWhole(db, async (tx) => {
    await writeGoods(tx, orders, products, lots);
    await rack(tolerant(tx));
  });
}

async function writeGoods(
  db: D1Database,
  orders: FgOrder[],
  products: Map<string, FgProduct>,
  lots: string[][],
): Promise<void> {
  const ids = orders.map((po) => po.id);
  const boxes = await planFgUnits(db, orders, products);
  await db.batch([
    // Two saves can finish one order at once: the second waits here, then sees
    // the first one's lot and ledger rows. Sorted, so they cannot deadlock.
    db.prepare(`SELECT id FROM production_orders WHERE id IN (${marks(ids)}) ORDER BY id FOR UPDATE`).bind(...ids),
    ...boxes.statements,
    ...(lots.length > 0 ? [insertLots(db, lots)] : []),
    buildFgUnitBatchStampStatement(db, ids),
    ...postLotCosts(db, ids),
    markWipCompleted(db, ids),
  ]);
}

/** Raw material is deducted per WIP at each job-card completion; this takes only
 *  the slices nobody took yet, e.g. a department with no job card.
 *
 *  The goods are made whether or not their material can be worked out, so a
 *  failure here never holds back boxes, lot or Floor place: it is noted against
 *  the order at fault (BUG-2026-12-27-060015). What could work a moment later
 *  (a lost connection, a statement that took too long) still stops the finish, and
 *  a replay makes it whole. */
async function takeMaterial(
  db: D1Database,
  orders: FgOrder[],
  reads: ConsumeReads | undefined,
  result: FinishResult,
): Promise<void> {
  try {
    const consumed = await consumeRawMaterials(
      db,
      orders.map((po) => ({ poId: po.id, jobCard: null })),
      { reads: reads && { ...reads, orders: new Map(orders.map((po) => [po.id, po])) } },
    );
    // Noted now: this is committed, so a retry of what follows finds nothing left to take.
    for (const [i, { shortages }] of consumed.entries()) {
      if (shortages.length > 0) result.shortages.set(orders[i].id, shortages);
    }
  } catch (err) {
    if (canTryAgain(err)) throw err;
    if (orders.length === 1) {
      console.error("[postProductionOrdersCompletion] raw material not taken", orders[0].id, err);
      result.notTaken.set(orders[0].id, err);
      return;
    }
    // Nothing was taken for any of them: in smaller groups, down to the one at fault.
    for (const half of halves(orders)) await takeMaterial(db, half, reads, result);
  }
}

/** A lot row per order: id, product, order, day, created_at. An order whose
 *  product is unknown gets none, because a lot must name one. */
async function planLots(
  db: D1Database,
  orders: FgOrder[],
  products: Map<string, FgProduct>,
): Promise<string[][]> {
  const planned = orders.flatMap((po) => {
    const productId = po.productId || products.get(po.id)?.id;
    return productId ? [{ poId: po.id, productId, day: po.completedDate || todayYmdMY() }] : [];
  });
  if (planned.length === 0) return [];
  const days = [...new Set(planned.map((lot) => lot.day))];
  const counts = await freshAll<{ day: string; n: number }>(
    db,
    db
      .prepare(
        `SELECT substr(completedDate, 1, 10) AS "day", COUNT(*) AS n FROM fg_batches
          WHERE substr(completedDate, 1, 10) IN (${marks(days)}) GROUP BY substr(completedDate, 1, 10)`,
      )
      .bind(...days),
  );
  const lotsOfDay = new Map(counts.map(({ day, n }) => [day, Number(n)]));
  const now = new Date().toISOString();
  return planned.map(({ poId, productId, day }) => {
    const n = (lotsOfDay.get(day) ?? 0) + 1;
    lotsOfDay.set(day, n);
    // FGB-<YYMMDD>-<NN>-<random>: NN counts the day's lots.
    const id = `FGB-${day.replace(/-/g, "").slice(2)}-${String(n).padStart(2, "0")}-${crypto.randomUUID().slice(0, 6)}`;
    return [id, productId, poId, day, now];
  });
}

/** As many pieces as the order has boxes; costs follow in postLotCosts. */
function insertLots(db: D1Database, lots: string[][]): D1PreparedStatement {
  const ids = lots.map(([, , poId]) => poId);
  return db
    .prepare(
      `INSERT INTO fg_batches
         (id, productId, productionOrderId, completedDate, originalQty,
          remainingQty, unitCostSen, materialCostSen, laborCostSen,
          overheadCostSen, created_at)
       SELECT v.column1, v.column2, v.column3, v.column4, u.qty, u.qty, 0, 0, 0, 0, v.column5
         FROM (VALUES ${tuples(lots)}) AS v
         JOIN (SELECT poId AS po, COUNT(*) AS qty FROM fg_units WHERE poId IN (${marks(ids)}) GROUP BY poId) AS u
           ON u.po = v.column3
        WHERE NOT EXISTS (SELECT 1 FROM fg_batches b WHERE b.productionOrderId = v.column3)`,
    )
    .bind(...lots.flat(), ...ids);
}

/** Roll the order's material and labour into its lot (the first, when a replay
 *  once left several) and post FG_COMPLETED. An order that has that row is done. */
function postLotCosts(db: D1Database, poIds: string[]): D1PreparedStatement[] {
  const isOpenLot = `b.originalQty > 0
    AND b.id = (SELECT MIN(f.id) FROM fg_batches f WHERE f.productionOrderId = b.productionOrderId)
    AND NOT EXISTS (SELECT 1 FROM cost_ledger cl WHERE cl.type = 'FG_COMPLETED'
                       AND cl.refType = 'PRODUCTION_ORDER' AND cl.refId = b.productionOrderId)`;
  const ledgerIds = poIds.map((poId) => [genLedgerId("fgc"), poId]);
  return [
    db
      .prepare(
        // (2t + q) / 2q in whole numbers is t / q rounded half up, as Math.round does.
        `UPDATE fg_batches
            SET materialCostSen = c.material, laborCostSen = c.labor, overheadCostSen = 0,
                unitCostSen = (2 * (c.material + c.labor) + c.qty) / (2 * c.qty)
           FROM (SELECT b.id AS id, b.originalQty AS qty,
                        (SELECT COALESCE(SUM(m.totalCostSen), 0) FROM cost_ledger m
                          WHERE m.type = 'RM_ISSUE' AND m.refType = 'PRODUCTION_ORDER'
                            AND m.refId = b.productionOrderId) AS material,
                        (SELECT COALESCE(SUM(l.totalCostSen), 0) FROM job_cards jc
                           JOIN cost_ledger l ON l.refId = jc.id AND l.refType = 'JOB_CARD' AND l.type = 'LABOR_POSTED'
                          WHERE jc.productionOrderId = b.productionOrderId)
                        -- A piece written off and made again (order-pieces.ts): its labour stays on the order, as its material does.
                        + (SELECT COALESCE(SUM(d.totalCostSen), 0) FROM cost_ledger d
                            WHERE d.itemId = b.productionOrderId AND d.type = 'LABOR_POSTED'
                              AND d.refType = 'JOB_CARD' AND d.refId LIKE 'damaged:%') AS labor
                   FROM fg_batches b
                  WHERE b.productionOrderId IN (${marks(poIds)}) AND ${isOpenLot}) AS c
          WHERE fg_batches.id = c.id`,
      )
      .bind(...poIds),
    db
      .prepare(
        `INSERT INTO cost_ledger
           (id, date, type, itemType, itemId, batchId, qty, direction,
            unitCostSen, totalCostSen, refType, refId, notes)
         SELECT v.column1, b.completedDate || 'T12:00:00.000Z', 'FG_COMPLETED', 'FG', b.productId, b.id, b.originalQty, 'IN',
                b.unitCostSen, b.materialCostSen + b.laborCostSen, 'PRODUCTION_ORDER', b.productionOrderId,
                'FG completion for PO ' || b.productionOrderId
           FROM (VALUES ${tuples(ledgerIds)}) AS v
           JOIN fg_batches b ON b.productionOrderId = v.column2
          WHERE ${isOpenLot}`,
      )
      .bind(...ledgerIds.flat()),
  ];
}

/** One summary marker per order so month-end views see it. Older rows carry it
 *  as an ADJUSTMENT. TODO(wip-phase-2): full WIP layer tracking. */
function markWipCompleted(db: D1Database, poIds: string[]): D1PreparedStatement {
  const now = new Date().toISOString();
  const rows = poIds.map((poId) => [genLedgerId("wip"), now, poId]);
  return db
    .prepare(
      `INSERT INTO cost_ledger
         (id, date, type, itemType, itemId, batchId, qty, direction,
          unitCostSen, totalCostSen, refType, refId, notes)
       SELECT v.column1, v.column2, 'WIP_COMPLETED', 'WIP', v.column3, NULL, u.qty, 'IN', 0, 0, 'PRODUCTION_ORDER', v.column3,
              'WIP_COMPLETED — ' || u.qty || ' FG from PO ' || v.column3 || '. TODO(wip-phase-2): full WIP layer tracking.'
         FROM (VALUES ${tuples(rows)}) AS v
         JOIN (SELECT poId AS po, COUNT(*) AS qty FROM fg_units WHERE poId IN (${marks(poIds)}) GROUP BY poId) AS u
           ON u.po = v.column3
        WHERE NOT EXISTS (SELECT 1 FROM cost_ledger cl
                           WHERE cl.refType = 'PRODUCTION_ORDER' AND cl.refId = v.column3
                             AND (cl.type = 'WIP_COMPLETED' OR (cl.type = 'ADJUSTMENT' AND cl.notes LIKE 'WIP_COMPLETED%')))`,
    )
    .bind(...rows.flat(), ...poIds);
}
