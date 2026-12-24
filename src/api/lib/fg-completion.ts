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
import { applyPackingRack } from "./packing-rack-write";
import { buildFgUnitBatchStampStatement } from "./fg-batch-link";
import { consumeRawMaterials, genLedgerId, type ConsumeReads } from "./po-cost-cascade";
import { freshAll } from "./worker-penalties";

// Default packing → Floor (owner 2026-07-11): once a PO is fully produced,
// every PACKING card that hasn't been assigned a rack lands on the "Floor"
// staging location by default so the packed goods appear in the warehouse
// straight away; the operator reassigns to a specific rack afterward. Runs
// through applyPackingRack (the ONE validated + idempotent rack writer) so the
// rack_items occupancy mirror is written exactly like a manual pick. Only
// touches cards whose rackingNumber is still blank, so it NEVER overrides a
// manual pick (or a Floor default already applied) and is safe to replay with
// postProductionOrderCompletion. Best-effort: a warehouse hiccup must never
// block the completion cascade.
async function defaultUnrackedPackingCardsToFloor(
  db: D1Database,
  poId: string,
): Promise<void> {
  try {
    const floor = await db
      .prepare("SELECT rack FROM rack_locations WHERE LOWER(rack) = 'floor' LIMIT 1")
      .first<{ rack: string }>();
    if (!floor?.rack) return; // no Floor location configured → nothing to default to
    const unracked = await db
      .prepare(
        `SELECT id FROM job_cards
           WHERE productionOrderId = ? AND departmentCode = 'PACKING'
             AND (rackingNumber IS NULL OR rackingNumber = '')`,
      )
      .bind(poId)
      .all<{ id: string }>();
    for (const card of unracked.results ?? []) {
      try {
        await applyPackingRack(db, card.id, floor.rack);
      } catch (e) {
        console.warn(
          "[postProductionOrderCompletion] Floor default skipped for card",
          card.id,
          e,
        );
      }
    }
  } catch (e) {
    console.warn("[postProductionOrderCompletion] Floor default step skipped", e);
  }
}

const marks = (values: unknown[]): string => values.map(() => "?").join(", ");
const tuples = (rows: unknown[][]): string => rows.map((row) => `(${marks(row)})`).join(", ");

/** One order. Throws when it could not be finished. */
export async function postProductionOrderCompletion(db: D1Database, poId: string): Promise<void> {
  const failed = await postProductionOrdersCompletion(db, [poId]);
  if (failed.has(poId)) throw failed.get(poId);
}

/**
 * Post the finished goods of these orders. Answers the ones that failed, with
 * why; nothing of a failed order's boxes, lot or ledger rows is left behind.
 * An order that no longer exists is ignored.
 */
export async function postProductionOrdersCompletion(
  db: D1Database,
  poIds: string[],
  reads?: ConsumeReads,
): Promise<Map<string, unknown>> {
  if (poIds.length === 0) return new Map();
  let failed: Map<string, unknown>;
  try {
    failed = await finishOrders(db, poIds, reads);
  } catch (err) {
    if (poIds.length === 1) return new Map([[poIds[0], err]]);
    // Nothing was written for any of them: order by order, so only the bad one fails.
    console.error("[postProductionOrdersCompletion] retrying order by order", err);
    failed = new Map();
    for (const id of poIds) {
      for (const [poId, reason] of await postProductionOrdersCompletion(db, [id], reads)) failed.set(poId, reason);
    }
    return failed;
  }
  for (const id of poIds) {
    if (!failed.has(id)) await defaultUnrackedPackingCardsToFloor(db, id);
  }
  return failed;
}

async function finishOrders(
  db: D1Database,
  poIds: string[],
  reads: ConsumeReads | undefined,
): Promise<Map<string, unknown>> {
  const found = await loadFgOrders(db, poIds);
  const products = await loadFgProducts(db, found);
  const boxes = await planFgUnits(db, found, products);
  const orders = found.filter((po) => !boxes.errors.has(po.id));
  if (orders.length === 0) return boxes.errors;
  const ids = orders.map((po) => po.id);
  const lots = await planLots(db, orders.filter((po) => !po.hasLot), products);

  // Before the lots, which take their material cost from these rows. Raw
  // material is deducted per WIP at each job-card completion; this takes only
  // the slices nobody took yet, e.g. a department with no job card.
  await consumeRawMaterials(
    db,
    ids.map((poId) => ({ poId, jobCard: null })),
    { reads: reads && { ...reads, orders: new Map(orders.map((po) => [po.id, po])) } },
  );

  await db.batch([
    ...boxes.statements,
    ...(lots.length > 0 ? [insertLots(db, lots)] : []),
    buildFgUnitBatchStampStatement(db, ids),
    ...postLotCosts(db, ids),
    markWipCompleted(db, ids),
  ]);
  return boxes.errors;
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
                          WHERE jc.productionOrderId = b.productionOrderId) AS labor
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
