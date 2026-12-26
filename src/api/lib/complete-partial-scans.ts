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
// ---------------------------------------------------------------------------
import { rollupScannedCard } from "./scan-piece-claim";
import { bumpWorkerPackVer } from "./worker-perf";
import { recordScanEvents } from "./job-card-events";
import { applyWipInventoryChange } from "../routes/production-orders/_helpers";
import { postJobCardLabor } from "./po-cost-cascade";
import { consumeRmForScannedJc } from "../routes/production-orders";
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

const PO_DEAD = new Set(["CANCELLED"]);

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
    skipped: [],
  };
  if (!apply) return out;
  // Per-PO: the PO row and siblings once; cards in sequence order so an
  // upstream card completes before the one behind it (the list is ordered).
  const poCache = new Map<string, { po: Record<string, unknown>; siblings: Record<string, unknown>[] }>();
  for (const r of rows) {
    const label = { po: r.poNo ?? r.productionOrderId, dept: r.departmentCode ?? "", why: "" };
    if (PO_DEAD.has((r.poStatus ?? "").toUpperCase())) {
      out.skipped.push({ ...label, why: "order cancelled" });
      continue;
    }
    if ((r.holdReason ?? "") !== "") {
      out.skipped.push({ ...label, why: "order on hold" });
      continue;
    }
    if (!r.firstScanAt) {
      out.skipped.push({ ...label, why: "no scanned piece" });
      continue;
    }
    let ctx = poCache.get(r.productionOrderId);
    if (!ctx) {
      const po = await db.prepare("SELECT * FROM production_orders WHERE id = ?").bind(r.productionOrderId).first<Record<string, unknown>>();
      const sib = await db.prepare("SELECT * FROM job_cards WHERE productionOrderId = ?").bind(r.productionOrderId).all<Record<string, unknown>>();
      if (!po) { out.skipped.push({ ...label, why: "order row missing" }); continue; }
      ctx = { po, siblings: sib.results ?? [] };
      poCache.set(r.productionOrderId, ctx);
    }
    const jc = ctx.siblings.find((s) => s.id === r.jobCardId);
    if (!jc) { out.skipped.push({ ...label, why: "card row missing" }); continue; }
    const borrowedIso = r.firstScanAt;
    const borrowedYmd = mytYmdOf(borrowedIso);
    // The scan's own completion machinery, dated the day the scan happened.
    const roll = await rollupScannedCard(db, jc as never, {
      nowIso: borrowedIso,
      today: borrowedYmd,
      startCard: false,
    });
    await recordScanEvents(db, roll.eventsBefore, roll.mergedJc, {
      workerName: r.firstScanBy ?? "backfill",
      sessionUserId: null,
    });
    if (roll.jcJustCompleted) {
      await applyWipInventoryChange(db, ctx.po as never, roll.mergedJc, "COMPLETED", ctx.siblings as never, String(jc.status ?? ""), { orgId, source: "SCAN" });
      await postJobCardLabor(db, roll.mergedJc.id, r.productionOrderId);
      await consumeRmForScannedJc(db, r.productionOrderId, roll.mergedJc);
      (jc as Record<string, unknown>).status = "COMPLETED";
      // The borrowed completion lands on the scanners' own My Pay / History.
      const picIds = Object.values(((roll.mergedJc as unknown as { piecePics?: Record<string, unknown> }).piecePics ?? {})).flatMap(
        (slot) => [(slot as { pic1Id?: string }).pic1Id, (slot as { pic2Id?: string }).pic2Id],
      );
      await bumpWorkerPackVer(db, orgId, picIds);
      out.completed.push(r.jobCardId);
    } else {
      out.skipped.push({ ...label, why: "already completed by a racing write" });
    }
  }
  return out;
}
