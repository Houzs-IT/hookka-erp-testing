// ---------------------------------------------------------------------------
// Owner 2026-12-26: 「以前旧卡 scan 到一半了，你帮我全部 mark complete 掉，
// 就不需要 office 去弄」。
//
// Every job card someone DID scan (a piece holds a PIC1) but that never
// completed under the old every-piece rule is completed the way the scan
// itself now would: the date is BORROWED from the earliest scanned piece —
// never today — the same rollup + WIP / labour / material cascade runs, and
// pieces nobody scanned keep blank records. A card with NO scanned piece is
// left alone and listed: this backfills records, it does not invent them
// (backfill-skipped-completions' rule). Cancelled / on-hold orders are
// skipped and listed. Dry-run by default; POST {"apply":true} to write.
//
// After its cards the ORDER is brought up to date, as after a scan: status and
// progress, the sales order or consignment, and the finished goods. An order
// whose goods already left only gets its status: they are no longer in stock.
// ---------------------------------------------------------------------------
import { rollupScannedCard } from "./scan-piece-claim";
import { recordScanEvents } from "./job-card-events";
import {
  applyWipInventoryChange,
  cascadePoCompletionToCO,
  cascadePoCompletionToSO,
  cascadeUpholsteryToCO,
  cascadeUpholsteryToSO,
  recomputePoStatusAndProgress,
  type JobCardRow,
  type ProductionOrderRow,
} from "../routes/production-orders/_helpers";
import { postJobCardLabor } from "./po-cost-cascade";
import { consumeRmForScannedJc } from "../routes/production-orders";
import { finishFibreWithPacking } from "./fibre-with-packing";
import { finishOrdersLeft } from "./finish-left-orders";
import { refreshCurrentDepartment } from "./po-current-department";
import { freshReads } from "./db-reads";

type PartialRow = {
  jobCardId: string;
  departmentCode: string | null;
  wipLabel: string | null;
  status: string | null;
  productionOrderId: string;
  poNo: string | null;
  poStatus: string | null;
  /** Lives on the SALES order (attachCustomerSO merges it into PO payloads) — production_orders has no such column. */
  holdReason: string | null;
  firstScanAt: string | null;
  firstScanBy: string | null;
};

/** ISO instant → the Malaysia calendar day it happened on. */
export function mytYmdOf(iso: string): string {
  const t = new Date(new Date(iso).getTime() + 8 * 60 * 60 * 1000);
  return t.toISOString().slice(0, 10);
}

export async function listPartialScans(db: D1Database): Promise<PartialRow[]> {
  const res = await freshReads(db)
    .prepare(
      `SELECT jc.id AS jobCardId, jc.departmentCode, jc.wipLabel, jc.status,
              jc.productionOrderId, jc.sequence,
              po.poNo, po.status AS poStatus, so.hold_reason,
              (SELECT MIN(pp.completedAt) FROM piece_pics pp
                WHERE pp.jobCardId = jc.id AND pp.pic1Id IS NOT NULL AND pp.pic1Id <> '') AS first_scan_at,
              (SELECT pp2.pic1Name FROM piece_pics pp2
                WHERE pp2.jobCardId = jc.id AND pp2.pic1Id IS NOT NULL AND pp2.pic1Id <> ''
                ORDER BY pp2.completedAt ASC LIMIT 1) AS first_scan_by
         FROM job_cards jc
         JOIN production_orders po ON po.id = jc.productionOrderId
         LEFT JOIN sales_orders so ON so.id = po.salesOrderId
        WHERE jc.status NOT IN ('COMPLETED','TRANSFERRED','CANCELLED')
          AND EXISTS (SELECT 1 FROM piece_pics pp
                       WHERE pp.jobCardId = jc.id AND pp.pic1Id IS NOT NULL AND pp.pic1Id <> '')
        ORDER BY po.poNo, jc.sequence`,
    )
    .all<PartialRow & { sequence: number }>();
  return res.results ?? [];
}

export type PartialOutcome = {
  dryRun: boolean;
  count: number;
  items: Array<{ po: string; dept: string; wip: string; scannedAt: string; by: string }>;
  completed: string[];
  /** Orders this finished, and of how many the goods went into stock. */
  finishedOrders: string[];
  goodsPosted: number;
  skipped: Array<{ po: string; dept: string; why: string }>;
};

export async function completePartialScans(
  db: D1Database,
  orgId: string,
  apply: boolean,
): Promise<PartialOutcome> {
  const rows = await listPartialScans(db);
  const out: PartialOutcome = {
    dryRun: !apply,
    count: rows.length,
    items: rows.map((r) => ({
      po: r.poNo ?? r.productionOrderId,
      dept: r.departmentCode ?? "",
      wip: (r.wipLabel ?? "").slice(0, 60),
      scannedAt: r.firstScanAt ?? "",
      by: r.firstScanBy ?? "",
    })),
    completed: [],
    finishedOrders: [],
    goodsPosted: 0,
    skipped: [],
  };
  if (!apply) return out;
  // Order by order; its cards in sequence, so an upstream card completes before
  // the one behind it (the list is ordered).
  const byOrder = new Map<string, PartialRow[]>();
  for (const r of rows) byOrder.set(r.productionOrderId, [...(byOrder.get(r.productionOrderId) ?? []), r]);
  for (const [poId, cards] of byOrder) {
    const done = out.completed.length;
    for (const r of cards) {
      const why = await completeCard(db, orgId, r);
      if (why) out.skipped.push({ po: r.poNo ?? poId, dept: r.departmentCode ?? "", why });
      else out.completed.push(r.jobCardId);
    }
    if (out.completed.length === done) continue;
    if (cards.some((r) => r.departmentCode === "PACKING")) await finishFibreWithPacking(db, [poId]);
    const { finished, goodsPosted } = await settleOrder(db, poId);
    if (finished) out.finishedOrders.push(poId);
    out.goodsPosted += goodsPosted;
  }
  return out;
}

/** Completes one card as its scan would now, dated by that scan. Answers why it
 *  did not, or null. */
async function completeCard(db: D1Database, orgId: string, r: PartialRow): Promise<string | null> {
  if (r.poStatus === "CANCELLED") return "order cancelled";
  if (r.poStatus === "ON_HOLD" || r.holdReason) return "order on hold";
  if (!r.firstScanAt) return "no scanned piece";
  const read = freshReads(db);
  const [po, jc] = await Promise.all([
    read.prepare("SELECT * FROM production_orders WHERE id = ?").bind(r.productionOrderId).first<ProductionOrderRow>(),
    read.prepare("SELECT * FROM job_cards WHERE id = ?").bind(r.jobCardId).first<JobCardRow>(),
  ]);
  if (!po) return "order row missing";
  if (!jc) return "card row missing";
  const { jcJustCompleted, mergedJc, eventsBefore } = await rollupScannedCard(db, jc, {
    nowIso: r.firstScanAt,
    today: mytYmdOf(r.firstScanAt),
    startCard: false,
  });
  await recordScanEvents(db, eventsBefore, mergedJc, {
    workerName: r.firstScanBy ?? "backfill",
    sessionUserId: null,
  });
  if (!jcJustCompleted) return "already completed by a racing write";
  const siblings = await freshReads(db)
    .prepare("SELECT * FROM job_cards WHERE productionOrderId = ?")
    .bind(po.id)
    .all<JobCardRow>();
  await applyWipInventoryChange(db, po, mergedJc, "COMPLETED", siblings.results ?? [], jc.status, { orgId, source: "SCAN" });
  await postJobCardLabor(db, mergedJc.id, po.id);
  await consumeRmForScannedJc(db, po.id, mergedJc);
  return null;
}

/** What a scan does to the order after its card: department, status, finished
 *  goods, sales order or consignment. */
export async function settleOrder(db: D1Database, poId: string): Promise<{ finished: boolean; goodsPosted: number }> {
  await refreshCurrentDepartment(db, poId, new Date().toISOString());
  const finished = (await recomputePoStatusAndProgress(db, poId)).after?.status === "COMPLETED";
  let goodsPosted = 0;
  if (finished) {
    // Not for goods that already left: those only get their status.
    goodsPosted = (await finishOrdersLeft(db, [poId])).done;
    const po = await db
      .prepare("SELECT salesOrderId, consignmentOrderId FROM production_orders WHERE id = ?")
      .bind(poId)
      .first<{ salesOrderId: string | null; consignmentOrderId: string | null }>();
    await cascadePoCompletionToSO(db, [po?.salesOrderId ?? null]);
    await cascadePoCompletionToCO(db, [po?.consignmentOrderId ?? null]);
  }
  await cascadeUpholsteryToSO(db, poId);
  await cascadeUpholsteryToCO(db, poId);
  return { finished, goodsPosted };
}
