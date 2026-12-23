// ---------------------------------------------------------------------------
// work-order-stock — what happens to the EXTRA pieces of a production order
// (docs/PRODUCTION-ORDER-MODULE.md rules 6, 7).
//
//   finished    → the piece enters spare WIP, then waiting orders are offered it
//   undone      → it comes out again, or the undo is refused when it is used
//
// Both work from the record, not from the event: `work_order_cards.in_spare`
// says whether the piece stands in spare WIP, the job card says whether it is
// finished, and syncStockPiece makes the first follow the second. Calling it
// twice, or again after a crash, changes nothing.
//
// Why the piece is counted once in wip_items: finishing the last step of a
// stock order adds the piece and settles the order in the same call (+1, -1:
// settlePoTerminalWip), so the only +1 left is the spare one.
// ---------------------------------------------------------------------------
import { orderPartOf, loadProductModels } from "./order-part";
import { partFromWipKey, spareFits, spareKey, type SpareSpec } from "./spare-wip";
import {
  allocateSpareToOrder, applySpareAdjustments, ensureSpareWipTables,
  type SpareActor, type SpareUse,
} from "./spare-wip-store";
import { col, ensureWorkOrderTables, loadPartStockOrderIds, num, str, type Row } from "./work-order-tables";
import { isWipDone } from "./wip-expected";
import { invalidateOrderCascadeSnapshots } from "./snapshot";
import { refreshCurrentDepartment } from "./po-current-department";

type StockPieceRow = {
  jobCardId: string; workOrderId: string; orderNo: string; poNo: string; qty: number;
  inSpare: boolean; round: number; done: boolean; by: string; spec: SpareSpec;
};

async function loadStockPiece(db: D1Database, jobCardId: string): Promise<StockPieceRow | null> {
  await ensureWorkOrderTables(db);
  const r = await db
    .prepare(
      `SELECT w.job_card_id, w.work_order_id, w.qty, w.in_spare, w.spare_round, o.order_no, l.spec_json,
              jc.status, jc.pic1_name, po.po_no
         FROM work_order_cards w
         JOIN work_orders o ON o.id = w.work_order_id
         JOIN work_order_lines l ON l.work_order_id = w.work_order_id AND l.line_no = w.line_no
         JOIN job_cards jc ON jc.id = w.job_card_id
         JOIN production_orders po ON po.id = w.production_order_id
        WHERE w.is_stock = 1 AND w.job_card_id = ?`,
    )
    .bind(jobCardId)
    .first<Row>();
  if (!r || !str(col(r, "spec_json"))) return null;
  return {
    jobCardId,
    workOrderId: str(col(r, "work_order_id")),
    orderNo: str(col(r, "order_no")),
    poNo: str(col(r, "po_no")),
    qty: num(r.qty),
    inSpare: num(col(r, "in_spare")) === 1,
    round: num(col(r, "spare_round")),
    done: isWipDone(str(r.status)),
    by: str(col(r, "pic1_name")),
    spec: JSON.parse(str(col(r, "spec_json"))) as SpareSpec,
  };
}

/** The same request for every retry of one move, so it is booked once. */
const move = (p: StockPieceRow, orgId: string, actor: SpareActor, direction: "IN" | "OUT") => ({
  orgId,
  actor,
  requestId: `wo:${p.jobCardId}:${p.round}:${direction.toLowerCase()}`,
  source: { type: "PRODUCTION_ORDER", ref: `${p.orderNo} / ${p.poNo}` },
  specs: [p.spec],
  lines: [{
    direction,
    qty: p.qty,
    reason: "OTHER",
    notes: direction === "IN" ? `Extra piece finished on ${p.orderNo}` : `Completion undone on ${p.orderNo}`,
  }],
});

/** Take the finished extra piece out of spare WIP before its completion is
 *  undone. `ok` when there is nothing to take. */
export async function takeStockPieceBack(
  db: D1Database, orgId: string, jobCardId: string, actor: SpareActor,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const p = await loadStockPiece(db, jobCardId);
  if (!p || !p.inSpare) return { ok: true };
  const out = await applySpareAdjustments(db, move(p, orgId, actor, "OUT"));
  if (!out.ok) {
    const users = await db
      .prepare(
        `SELECT DISTINCT u.po_no FROM spare_wip_uses u JOIN spare_wip s ON s.id = u.spare_id
          WHERE u.active = 1 AND s.org_id = ? AND s.spare_key = ? ORDER BY u.po_no`,
      )
      .bind(orgId, spareKey(p.spec))
      .all<Row>();
    const orders = (users.results ?? []).map((r) => str(col(r, "po_no"))).filter(Boolean);
    return {
      ok: false,
      error: orders.length > 0
        ? `This extra piece (${p.spec.wipCode}) is already used on ${orders.slice(0, 5).join(", ")}. Undo it on that order first.`
        : `This extra piece (${p.spec.wipCode}) is no longer in stock, so its completion cannot be undone.`,
    };
  }
  await db
    .prepare(
      `UPDATE work_order_cards SET in_spare = 0, spare_round = spare_round + 1, adjustment_id = NULL
        WHERE is_stock = 1 AND job_card_id = ? AND spare_round = ? AND in_spare = 1`,
    )
    .bind(jobCardId, p.round)
    .run();
  return { ok: true };
}

/** Make spare WIP follow the job card of an extra piece. Never throws: the
 *  completion itself is saved, and settleStockPieces picks up what failed. */
export async function syncStockPiece(db: D1Database, orgId: string, jobCardId: string): Promise<SpareUse[]> {
  try {
    const p = await loadStockPiece(db, jobCardId);
    if (!p || p.done === p.inSpare) return [];
    const actor: SpareActor = { id: null, name: p.by || "Production" };
    if (!p.done) {
      const back = await takeStockPieceBack(db, orgId, jobCardId, actor);
      if (!back.ok) console.error(`[work-order] ${p.poNo} reopened but its piece is gone: ${back.error}`);
      return [];
    }
    const put = await applySpareAdjustments(db, move(p, orgId, actor, "IN"));
    if (!put.ok) throw new Error(`${put.error} ${put.errors.map((e) => e.message).join(" ")}`);
    await db
      .prepare(
        `UPDATE work_order_cards SET in_spare = 1, adjustment_id = ?
          WHERE is_stock = 1 AND job_card_id = ? AND spare_round = ? AND in_spare = 0`,
      )
      .bind(put.saved[0].id, jobCardId, p.round)
      .run();
    return await offerSpare(db, orgId, p.spec, actor);
  } catch (e) {
    console.error(`[work-order] extra piece ${jobCardId} was not booked into spare WIP`, e);
    return [];
  }
}

/** Finished extra pieces that did not reach spare WIP (a crash in between). */
export async function settleStockPieces(db: D1Database, orgId: string): Promise<void> {
  const res = await db
    .prepare(
      `SELECT w.job_card_id FROM work_order_cards w
         JOIN work_orders o ON o.id = w.work_order_id
         JOIN job_cards jc ON jc.id = w.job_card_id
        WHERE o.org_id = ? AND w.is_stock = 1 AND w.in_spare = 0 AND jc.status IN ('COMPLETED', 'TRANSFERRED')
        LIMIT 50`,
    )
    .bind(orgId)
    .all<Row>();
  for (const r of res.results ?? []) await syncStockPiece(db, orgId, str(col(r, "job_card_id")));
}

/**
 * Offer a piece that just entered spare WIP to the orders waiting for it:
 * customer orders by delivery date, then the earlier steps of extra pieces.
 * allocateSpareToOrder decides and writes; this only picks the order of asking.
 */
export async function offerSpare(
  db: D1Database, orgId: string, spec: SpareSpec, actor: SpareActor,
): Promise<SpareUse[]> {
  if (!spec.autoMatch) return [];
  const res = await db
    .prepare(
      `SELECT po.*, jc.wip_key AS card_wip_key
         FROM job_cards jc
         JOIN production_orders po ON po.id = jc.production_order_id
         JOIN sales_orders so ON so.id = po.sales_order_id
        WHERE jc.department_code = ? AND jc.status = 'WAITING' AND COALESCE(jc.distributed_at, '') = ''
          AND po.status IN ('PENDING', 'IN_PROGRESS') AND so.status NOT IN ('CANCELLED', 'ON_HOLD')
          AND NOT EXISTS (SELECT 1 FROM work_order_cards w WHERE w.active = 1 AND w.job_card_id = jc.id)
          AND NOT EXISTS (SELECT 1 FROM job_cards j2
                           WHERE j2.production_order_id = jc.production_order_id AND j2.wip_key = jc.wip_key
                             AND j2.status <> 'WAITING')`,
    )
    .bind(spec.deptCode)
    .all<Row>();
  const rows = res.results ?? [];
  if (rows.length === 0) return [];
  const [models, partStock] = await Promise.all([loadProductModels(db, orgId), loadPartStockOrderIds(db)]);
  const waiting: { soId: string; last: boolean; due: string; poNo: string }[] = [];
  for (const po of rows) {
    const extra = partStock.has(str(po.id));
    if (isOldStockOrder(po, extra)) continue;
    const code = str(col(po, "product_code"));
    const model = models.get(code) ?? code;
    const part = partFromWipKey(str(col(po, "card_wip_key")), model);
    if (!part || !spareFits(spec, orderPartOf(po, part, model, spec.deptCode))) continue;
    waiting.push({
      soId: str(col(po, "sales_order_id")), last: extra,
      due: str(col(po, "target_end_date")) || "9999", poNo: str(col(po, "po_no")),
    });
  }
  waiting.sort((a, b) => Number(a.last) - Number(b.last) || a.due.localeCompare(b.due) || a.poNo.localeCompare(b.poNo));

  // Loaded here because production-orders/_helpers.ts uses this file too.
  const { recomputePoStatusAndProgress } = await import("../routes/production-orders/_helpers");
  const used: SpareUse[] = [];
  for (const salesOrderId of new Set(waiting.map((w) => w.soId))) {
    const left = await db
      .prepare("SELECT qty FROM spare_wip WHERE org_id = ? AND spare_key = ?")
      .bind(orgId, spareKey(spec))
      .first<Row>();
    if (num(left?.qty) <= 0) break;
    const given = await allocateSpareToOrder(db, {
      orgId, salesOrderId, actor,
      afterPo: async (poId) => {
        await recomputePoStatusAndProgress(db, poId);
        await refreshCurrentDepartment(db, poId, new Date().toISOString());
      },
    });
    for (const f of given.failures) console.error(`[work-order] ${f}`);
    used.push(...given.used);
  }
  if (used.length > 0) await invalidateOrderCascadeSnapshots(db, orgId, "sales");
  return used;
}

/** A stock order from Create Stock PO, still unallocated: its goods are finished
 *  stock, so this module leaves it alone. */
export function isOldStockOrder(po: Row, isExtra: boolean): boolean {
  const flag = col(po, "is_stock");
  if (isExtra || !(flag === true || num(flag) === 1)) return false;
  const home = str(col(po, "stock_origin_so_id"));
  return !home || home === str(col(po, "sales_order_id"));
}

// ---------------------------------------------------------------------------
// Who made the piece an order took from stock (rule 7)
// ---------------------------------------------------------------------------
type MoveRow = { kind: string; qty: number; adjustmentId: string; useId: string; ref: string };

/** First in, first out over one piece's history: use id → the adjustments its
 *  pieces came in with. `moves` in time order. */
export function traceSpareUses(moves: MoveRow[]): Map<string, string[]> {
  type Lot = { adjustmentId: string; ref: string; qty: number };
  let shelf: Lot[] = [];
  const taken = new Map<string, Lot[]>();
  const take = (qty: number): Lot[] => {
    const out: Lot[] = [];
    while (qty > 0 && shelf.length > 0) {
      const n = Math.min(qty, shelf[0].qty);
      out.push({ ...shelf[0], qty: n });
      shelf[0].qty -= n;
      qty -= n;
      if (shelf[0].qty === 0) shelf.shift();
    }
    return out;
  };
  for (const m of moves) {
    if (m.kind === "IN") shelf.push({ adjustmentId: m.adjustmentId, ref: m.ref, qty: m.qty });
    else if (m.kind === "OUT") {
      // An undone completion takes its own piece off, if it is still there.
      const own = shelf.findIndex((l) => l.ref !== "" && l.ref === m.ref && l.qty === m.qty);
      if (own >= 0) shelf.splice(own, 1);
      else take(m.qty);
    } else if (m.kind === "USE") taken.set(m.useId, take(m.qty));
    else if (m.kind === "RETURN") shelf = [...(taken.get(m.useId) ?? []).map((l) => ({ ...l })), ...shelf];
  }
  return new Map([...taken].map(([useId, lots]) => [useId, [...new Set(lots.map((l) => l.adjustmentId))]]));
}

/** Use id → who made that piece and when, for pieces made on a production order. */
export async function loadSpareMakers(
  db: D1Database, uses: { useId: string; spareId: string }[],
): Promise<Map<string, { name: string; date: string }>> {
  const out = new Map<string, { name: string; date: string }>();
  if (uses.length === 0) return out;
  await ensureSpareWipTables(db);
  await ensureWorkOrderTables(db);
  const makers = new Map<string, { name: string; date: string }>();
  const made = await db
    .prepare(
      `SELECT w.adjustment_id, jc.pic1_name, jc.pic2_name, jc.completed_date
         FROM work_order_cards w JOIN job_cards jc ON jc.id = w.job_card_id
        WHERE w.is_stock = 1 AND w.adjustment_id IS NOT NULL`,
    )
    .all<Row>();
  for (const r of made.results ?? []) {
    makers.set(str(col(r, "adjustment_id")), {
      name: [str(col(r, "pic1_name")), str(col(r, "pic2_name"))].filter(Boolean).join(" / "),
      date: str(col(r, "completed_date")),
    });
  }
  if (makers.size === 0) return out;
  const wanted = new Set(uses.map((u) => u.useId));
  const spareIds = [...new Set(uses.map((u) => u.spareId))];
  for (let i = 0; i < spareIds.length; i += 100) {
    const ids = spareIds.slice(i, i + 100);
    const res = await db
      .prepare(
        `SELECT spare_id, kind, qty, adjustment_id, use_id, source_ref FROM spare_wip_moves
          WHERE spare_id IN (${ids.map(() => "?").join(",")})
          ORDER BY created_at, CASE WHEN kind = 'IN' THEN 0 ELSE 1 END, id`,
      )
      .bind(...ids)
      .all<Row>();
    for (const spareId of ids) {
      const moves = (res.results ?? []).filter((r) => str(col(r, "spare_id")) === spareId).map((r) => ({
        kind: str(r.kind), qty: num(r.qty), adjustmentId: str(col(r, "adjustment_id")),
        useId: str(col(r, "use_id")), ref: str(col(r, "source_ref")),
      }));
      for (const [useId, adjustments] of traceSpareUses(moves)) {
        const found = adjustments.map((a) => makers.get(a)).filter((m): m is { name: string; date: string } => !!m);
        if (!wanted.has(useId) || found.length === 0) continue;
        out.set(useId, {
          name: [...new Set(found.map((m) => m.name).filter(Boolean))].join(", "),
          date: found.map((m) => m.date).sort().at(-1) ?? "",
        });
      }
    }
  }
  return out;
}
