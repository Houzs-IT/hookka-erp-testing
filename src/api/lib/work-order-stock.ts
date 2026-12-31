// ---------------------------------------------------------------------------
// work-order-stock — what happens to the EXTRA pieces of a production order
// (docs/PRODUCTION-ORDER-MODULE.md rules 6, 7).
//
//   finished    → the piece enters spare WIP, then waiting orders are offered it
//   undone      → it comes out again, or the undo is refused when it is used
//   cancelled   → the steps already finished go into spare WIP
//
// It also offers spare WIP that came from anywhere else (offerStock).
//
// The first two work from the record, not from the event: `work_order_cards.in_spare`
// says whether the piece stands in spare WIP, the job card says whether it is
// finished, and syncStockPieces makes the first follow the second. Calling it
// twice, or again after a crash, changes nothing.
//
// Why the piece is counted once in wip_items: finishing the last step of a
// stock order adds the piece and settles the order in the same call (+1, -1:
// settlePoTerminalWip), so the only +1 left is the spare one.
// ---------------------------------------------------------------------------
import { freshReads } from "./db-reads";
import { orderPartOf, loadProductModels } from "./order-part";
import { refreshCurrentDepartment } from "./po-current-department";
import { invalidateOrderCascadeSnapshots } from "./snapshot";
import {
  cardsCoveredBy, partFromWipKey, resolveSpareLine, spareDeptName, spareFits, spareKey, spareModelOf,
  type OrderPart, type SpareSpec,
} from "./spare-wip";
import {
  allocateSpareToOrder, applySpareAdjustments, ensureSpareWipTables, loadSpareCatalog, loadSpareRows,
  loadSpareVariantConfig, modelOptions, wipDeltas,
  type SpareActor, type SpareAllocation, type SpareCatalog, type SpareUse, type SpareVariantConfig,
} from "./spare-wip-store";
import { isWipDone, poWipStanding, wipCardQty } from "./wip-expected";
import { abortIf, col, ensureWorkOrderTables, loadPartStockOrderIds, num, str, type Row } from "./work-order-tables";

const marks = (list: unknown[]): string => list.map(() => "?").join(", ");

type StockPieceRow = {
  jobCardId: string; workOrderId: string; orderNo: string; poNo: string; qty: number;
  inSpare: boolean; round: number; done: boolean; by: string; spec: SpareSpec;
};

async function loadStockPieces(db: D1Database, jobCardIds: string[]): Promise<StockPieceRow[]> {
  if (jobCardIds.length === 0) return [];
  await ensureWorkOrderTables(db);
  const res = await db
    .prepare(
      `SELECT w.job_card_id, w.work_order_id, w.qty, w.in_spare, w.spare_round, o.order_no, l.spec_json,
              jc.status, jc.pic1_name, po.po_no
         FROM work_order_cards w
         JOIN work_orders o ON o.id = w.work_order_id
         JOIN work_order_lines l ON l.work_order_id = w.work_order_id AND l.line_no = w.line_no
         JOIN job_cards jc ON jc.id = w.job_card_id
         JOIN production_orders po ON po.id = w.production_order_id
        WHERE w.is_stock = 1 AND w.job_card_id IN (${marks(jobCardIds)})
        ORDER BY po.po_no`,
    )
    .bind(...jobCardIds)
    .all<Row>();
  return (res.results ?? []).filter((r) => str(col(r, "spec_json"))).map((r) => ({
    jobCardId: str(col(r, "job_card_id")),
    workOrderId: str(col(r, "work_order_id")),
    orderNo: str(col(r, "order_no")),
    poNo: str(col(r, "po_no")),
    qty: num(r.qty),
    inSpare: num(col(r, "in_spare")) === 1,
    round: num(col(r, "spare_round")),
    done: isWipDone(str(r.status)),
    by: str(col(r, "pic1_name")),
    spec: JSON.parse(str(col(r, "spec_json"))) as SpareSpec,
  }));
}

/**
 * Book these pieces in or out, together with their marks. The mark says where
 * each piece stands; two saves at once both see the old mark, and the count
 * after the update lets only one of them through.
 */
function bookPieces(db: D1Database, orgId: string, pieces: StockPieceRow[], actor: SpareActor, direction: "IN" | "OUT") {
  const into = direction === "IN";
  return applySpareAdjustments(db, {
    orgId,
    actor,
    requestId: `wo:${pieces[0].jobCardId}:${pieces[0].round}:${direction.toLowerCase()}`,
    source: { type: "PRODUCTION_ORDER", ref: `${pieces[0].orderNo} / ${pieces[0].poNo}` },
    specs: pieces.map((p) => p.spec),
    lines: pieces.map((p) => ({
      direction,
      qty: p.qty,
      reason: "OTHER",
      ref: `${p.orderNo} / ${p.poNo}`,
      notes: into ? `Extra piece finished on ${p.orderNo}` : `Completion undone on ${p.orderNo}`,
    })),
    also: (saved) => pieces.flatMap((p, i) => [
      db
        .prepare(
          `UPDATE work_order_cards SET in_spare = ?, spare_round = ?, adjustment_id = ?
            WHERE is_stock = 1 AND job_card_id = ? AND spare_round = ? AND in_spare = ?`,
        )
        .bind(into ? 1 : 0, into ? p.round : p.round + 1, saved[i].id, p.jobCardId, p.round, into ? 0 : 1),
      abortIf(
        db,
        "NOT EXISTS (SELECT 1 FROM work_order_cards WHERE is_stock = 1 AND job_card_id = ? AND in_spare = ? AND adjustment_id = ?)",
        [p.jobCardId, into ? 1 : 0, saved[i].id],
      ),
    ]),
  });
}

/** Take the finished extra piece out of spare WIP before its completion is
 *  undone. `ok` when there is nothing to take. */
export async function takeStockPieceBack(
  rawDb: D1Database, orgId: string, jobCardId: string, actor: SpareActor,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const db = freshReads(rawDb);
  const [p] = await loadStockPieces(db, [jobCardId]);
  if (!p || !p.inSpare) return { ok: true };
  const out = await bookPieces(db, orgId, [p], actor, "OUT");
  if (out.ok) return { ok: true };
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

/**
 * Make spare WIP follow the job cards of extra pieces, then offer what came in
 * to the waiting orders, once for all of them. Never throws: the completions
 * are saved, and settleStockPieces picks up what failed.
 */
export async function syncStockPieces(
  rawDb: D1Database, orgId: string, jobCardIds: string[],
  /** Stop offering at this time and hand the rest to `later`. */
  limit?: { deadline: number; later: (rest: Promise<unknown>) => void },
): Promise<SpareUse[]> {
  const db = freshReads(rawDb);
  const codes = new Set<string>();
  let by = "";
  const put = async (pieces: StockPieceRow[]): Promise<void> => {
    try {
      const out = await bookPieces(db, orgId, pieces, { id: null, name: pieces[0].by || "Production" }, "IN");
      if (!out.ok) throw new Error(`${out.error} ${out.errors.map((e) => e.message).join(" ")}`);
      for (const p of pieces) codes.add(p.spec.wipCode);
    } catch (e) {
      if (pieces.length === 1) {
        console.error(`[work-order] extra piece ${pieces[0].jobCardId} was not booked into spare WIP`, e);
        return;
      }
      // One of them was booked by somebody else meanwhile: look at each again.
      const again = (await loadStockPieces(db, pieces.map((p) => p.jobCardId))).filter((p) => p.done && !p.inSpare);
      for (const p of again) await put([p]);
    }
  };
  try {
    const pieces = (await loadStockPieces(db, jobCardIds)).filter((p) => p.done !== p.inSpare);
    if (pieces.length === 0) return [];
    by = pieces[0].by;
    for (const p of pieces.filter((x) => !x.done)) {
      const back = await takeStockPieceBack(db, orgId, p.jobCardId, { id: null, name: p.by || "Production" });
      if (!back.ok) console.error(`[work-order] ${p.poNo} reopened but its piece is gone: ${back.error}`);
    }
    const done = pieces.filter((x) => x.done);
    for (let i = 0; i < done.length; i += 100) await put(done.slice(i, i + 100));
    if (codes.size === 0) return [];
    const actor = { id: null, name: by || "Production" };
    const out = await offerStock(db, orgId, actor, { codes: [...codes], deadline: limit?.deadline });
    if (out.cut) {
      limit?.later(offerStock(db, orgId, actor, { codes: [...codes] }).catch((e) =>
        console.error("[work-order] the rest of the stock was not offered", e)));
    }
    return out.used;
  } catch (e) {
    console.error(`[work-order] extra pieces ${jobCardIds.slice(0, 5).join(", ")} could not be settled`, e);
    return [];
  }
}
export const syncStockPiece = (db: D1Database, orgId: string, jobCardId: string): Promise<SpareUse[]> =>
  syncStockPieces(db, orgId, [jobCardId]);

/** Finished extra pieces that did not reach spare WIP (a crash in between). */
export async function settleStockPieces(rawDb: D1Database, orgId: string): Promise<void> {
  const db = freshReads(rawDb);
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
  await syncStockPieces(db, orgId, (res.results ?? []).map((r) => str(col(r, "job_card_id"))));
}

export type StockOffer = {
  /** Only pieces with these codes, e.g. what just came in. */
  codes?: string[];
  /** Only pieces these orders (sales or production) could use, e.g. orders that
   *  just became free to take stock. Everybody waiting is still asked in turn. */
  wantedBy?: string[];
  /** Production orders that must not get them: the one that just gave it back. */
  notTo?: string[];
  /** Stop asking after this time (Date.now()). */
  deadline?: number;
};

/**
 * Offer spare WIP to the orders waiting for it: customer orders by delivery
 * date, then the earlier steps of extra pieces. allocateSpareToOrder decides
 * and writes; this only picks who is asked, and in which order. Giving a piece
 * never brings one back, so an offer cannot start another.
 */
export async function offerStock(
  rawDb: D1Database, orgId: string, actor: SpareActor, pick: StockOffer = {},
): Promise<SpareAllocation & { cut?: boolean }> {
  const db = freshReads(rawDb);
  const out: SpareAllocation & { cut?: boolean } = { used: [], failures: [] };
  const loadShelf = async () =>
    (await loadSpareRows(db, orgId, { withStockOnly: true }))
      .filter((s) => s.autoMatch && (!pick.codes || pick.codes.includes(s.wipCode)));
  let shelf = await loadShelf();
  if (shelf.length === 0) return out;
  await ensureWorkOrderTables(db);
  const depts = [...new Set(shelf.map((s) => s.deptCode))];
  const res = await db
    .prepare(
      `SELECT po.*, jc.wip_key AS card_wip_key, jc.department_code AS card_dept, so.is_service_order AS so_is_service
         FROM job_cards jc
         JOIN production_orders po ON po.id = jc.production_order_id
         JOIN sales_orders so ON so.id = po.sales_order_id
        WHERE jc.department_code IN (${marks(depts)}) AND jc.status = 'WAITING' AND COALESCE(jc.distributed_at, '') = ''
          AND po.status IN ('PENDING', 'IN_PROGRESS') AND so.status NOT IN ('CANCELLED', 'ON_HOLD')
          AND NOT EXISTS (SELECT 1 FROM work_order_cards w WHERE w.active = 1 AND w.job_card_id = jc.id)
          AND NOT EXISTS (SELECT 1 FROM job_cards j2
                           WHERE j2.production_order_id = jc.production_order_id AND j2.wip_key = jc.wip_key
                             AND j2.status <> 'WAITING')`,
    )
    .bind(...depts)
    .all<Row>();
  const rows = res.results ?? [];
  if (rows.length === 0) return out;
  const [models, partStock] = await Promise.all([loadProductModels(db, orgId), loadPartStockOrderIds(db)]);
  type Waiting = { soId: string; poId: string; want: OrderPart; last: boolean; due: string; poNo: string };
  let waiting: Waiting[] = [];
  for (const po of rows) {
    const poId = str(po.id);
    const extra = partStock.has(poId);
    const service = col(po, "so_is_service");
    if (isOldStockOrder(po, extra) || service === true || num(service) === 1 || pick.notTo?.includes(poId)) continue;
    const code = str(col(po, "product_code"));
    const model = models.get(code) ?? code;
    const part = partFromWipKey(str(col(po, "card_wip_key")), model);
    if (!part) continue;
    waiting.push({
      soId: str(col(po, "sales_order_id")), poId, last: extra,
      want: orderPartOf(po, part, model, str(col(po, "card_dept")).toUpperCase()),
      due: str(col(po, "target_end_date")) || "9999", poNo: str(col(po, "po_no")),
    });
  }
  if (pick.wantedBy) {
    const by = waiting.filter((w) => pick.wantedBy!.includes(w.poId) || pick.wantedBy!.includes(w.soId));
    shelf = shelf.filter((s) => by.some((w) => spareFits(s, w.want)));
  }
  const keys = new Set(shelf.map(spareKey));
  waiting = waiting
    .filter((w) => shelf.some((s) => spareFits(s, w.want)))
    .sort((a, b) => Number(a.last) - Number(b.last) || a.due.localeCompare(b.due) || a.poNo.localeCompare(b.poNo));

  // Loaded here because production-orders/_helpers.ts uses this file too.
  const { recomputePoStatusAndProgress } = await import("../routes/production-orders/_helpers");
  const asked = new Set<string>();
  for (const w of waiting) {
    if (asked.has(w.poId) || !shelf.some((s) => spareFits(s, w.want))) continue;
    if (pick.deadline && Date.now() > pick.deadline) {
      out.cut = true;
      break;
    }
    asked.add(w.poId);
    const given = await allocateSpareToOrder(db, {
      orgId, salesOrderId: w.soId, actor, onlyPoIds: [w.poId],
      afterPo: async (poId) => {
        await recomputePoStatusAndProgress(db, poId);
        await refreshCurrentDepartment(db, poId, new Date().toISOString());
      },
    });
    for (const f of given.failures) console.error(`[work-order] ${f}`);
    out.failures.push(...given.failures);
    if (given.used.length === 0) continue;
    out.used.push(...given.used);
    shelf = (await loadShelf()).filter((s) => keys.has(spareKey(s)));
  }
  if (out.used.length > 0) await invalidateOrderCascadeSnapshots(db, orgId, "sales");
  return out;
}

// ---------------------------------------------------------------------------
// Cancelling an extra piece that is part way
// ---------------------------------------------------------------------------
export type FinishedStep = { poId: string; cardId: string; label: string; wipType: string; dept: string; product: string; qty: number; standing: boolean; spec: SpareSpec };

/** The furthest finished step on each branch of these extra pieces' production
 *  orders. `reopened`: cards whose own spare piece is being returned already. */
export async function finishedSteps(
  rawDb: D1Database, orgId: string, poIds: string[], reopened: string[],
): Promise<FinishedStep[]> {
  const db = freshReads(rawDb);
  const [poRes, cardRes] = await Promise.all([
    db.prepare(`SELECT * FROM production_orders WHERE id IN (${marks(poIds)})`).bind(...poIds).all<Row>(),
    db.prepare(`SELECT * FROM job_cards WHERE production_order_id IN (${marks(poIds)}) ORDER BY sequence`).bind(...poIds).all<Row>(),
  ]);
  const allCards = (cardRes.results ?? []).map((r) => toStepCard(r, reopened));
  if (!allCards.some((x) => isWipDone(x.status))) return [];
  const [catalog, config] = await Promise.all([loadSpareCatalog(db, orgId), loadSpareVariantConfig(db)]);
  return (poRes.results ?? []).flatMap((po) => stepsOfPiece(po, allCards.filter((x) => x.productionOrderId === str(po.id)), catalog, config));
}

const toStepCard = (r: Row, reopened: string[]) => ({
  id: str(r.id), productionOrderId: str(col(r, "production_order_id")), departmentCode: str(col(r, "department_code")).toUpperCase(),
  sequence: num(r.sequence), status: reopened.includes(str(r.id)) ? "WAITING" : str(r.status),
  wipKey: str(col(r, "wip_key")), wipLabel: str(col(r, "wip_label")).trim(), wipType: str(col(r, "wip_type")),
  wipQty: num(col(r, "wip_qty")), branchKey: str(col(r, "branch_key")),
});
type StepCard = ReturnType<typeof toStepCard>;

function stepsOfPiece(po: Row, cards: StepCard[], catalog: SpareCatalog, config: SpareVariantConfig): FinishedStep[] {
  const poId = str(po.id);
  const done = cards.filter((x) => isWipDone(x.status));
  const passed = new Set(done.flatMap((x) =>
    cardsCoveredBy(x, cards.filter((o) => o.wipKey === x.wipKey)).filter((o) => o.id !== x.id).map((o) => o.id)));
  const order = {
    id: poId, quantity: num(po.quantity), itemCategory: str(col(po, "item_category")), specialOrder: str(col(po, "special_order")),
  };
  const standing = new Set(poWipStanding(order, cards).map((s) => s.card.id));
  const product = str(col(po, "product_code"));
  return done.filter((x) => !passed.has(x.id)).map((x) => ({
    poId, cardId: x.id, label: x.wipLabel, wipType: x.wipType, dept: x.departmentCode, product,
    qty: wipCardQty(x, order), standing: standing.has(x.id),
    // A step the BOM no longer has is kept as stock under its own code.
    spec: specOfCard(catalog, config, po, x) ?? {
      category: "", model: "", productCode: "", productSpecific: false, wipType: x.wipType, partName: "",
      deptCode: x.departmentCode, sizeCode: "", sizeLabel: "", anySize: false, special: "", fabricCode: "",
      divanHeightInches: null, totalHeightInches: null, autoMatch: false, wipCode: x.wipLabel,
    },
  }));
}

/** The spare piece a job card makes, or null when its BOM no longer makes it. */
export function specOfCard(
  catalog: SpareCatalog, config: SpareVariantConfig, po: Row,
  card: { departmentCode: string; wipKey: string; wipLabel: string },
): SpareSpec | null {
  const code = str(col(po, "product_code"));
  const category = str(col(po, "item_category")).toUpperCase();
  const product = catalog.products.find((x) => x.code === code);
  const bom = catalog.boms.get(code);
  if (!product || !bom) return null;
  const model = spareModelOf(product, bom);
  const part = partFromWipKey(card.wipKey, model);
  const options = modelOptions(catalog, category, model, config.sofaSizes);
  const option = part && options.parts.find(
    (o) => o.wipType === part.wipType && o.partName === part.partName && o.products.some((x) => x.code === code),
  );
  if (!part || !option) return null;
  const want = orderPartOf(po, part, model, card.departmentCode);
  const r = resolveSpareLine(options, catalog.boms, {
    partId: option.id, deptCode: card.departmentCode, sizeCode: want.sizeCode, specials: [want.specialOrder ?? ""],
    fabricCode: want.fabricCode, divanHeightInches: want.divanHeightInches, totalHeightInches: want.totalHeightInches,
  });
  return "spec" in r && r.spec.wipCode === card.wipLabel && spareFits(r.spec, want) ? r.spec : null;
}

/** Book those steps into spare WIP in the same transaction as `cancel`. The
 *  piece already stands in wip_items for the order being cancelled, so there it
 *  only changes hands: off the order, onto the spare record. */
export async function cancelIntoSpare(
  rawDb: D1Database, orgId: string, steps: FinishedStep[], actor: SpareActor, cancel: D1PreparedStatement[],
): Promise<{ ok: true } | { ok: false; error: string }> {
  const db = freshReads(rawDb);
  const standing = steps.filter((s) => s.standing).map((s) => ({ code: s.label, type: s.wipType, dept: s.dept, product: s.product, delta: -s.qty }));
  const out = await applySpareAdjustments(db, {
    orgId, actor, requestId: `wo-cancel:${crypto.randomUUID()}`,
    source: { type: "PRODUCTION_ORDER", ref: steps[0].poId },
    specs: steps.map((s) => s.spec),
    lines: steps.map((s) => ({
      ref: s.poId, direction: "IN", qty: s.qty, reason: "OTHER", notes: `Finished before the extra piece was cancelled (${spareDeptName(s.dept)})`,
    })),
    also: () => [
      ...(standing.length > 0 ? [wipDeltas(db, orgId, standing)] : []),
      abortIf(
        db,
        `EXISTS (SELECT 1 FROM job_cards WHERE id IN (${marks(steps)}) AND status NOT IN ('COMPLETED', 'TRANSFERRED'))`,
        steps.map((s) => s.cardId),
      ),
      ...cancel,
    ],
  });
  return out.ok ? { ok: true } : { ok: false, error: out.error };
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
export type SpareMoveRow = { kind: string; qty: number; adjustmentId: string; useId: string; ref: string };
/** Pieces that came in together, by the adjustment that put them in. */
export type SpareLot = { adjustmentId: string; ref: string; qty: number };
export type SpareTrace = {
  /** Still on the shelf. */
  shelf: SpareLot[];
  /** Use id → the pieces an order took. */
  taken: Map<string, SpareLot[]>;
  /** Uses whose pieces went back on the shelf. */
  returned: Set<string>;
  /** The adjustment that took pieces off → those pieces. */
  off: Map<string, SpareLot[]>;
};

/** First in, first out over one piece's history. `moves` in time order. */
export function traceSpare(moves: SpareMoveRow[]): SpareTrace {
  let shelf: SpareLot[] = [];
  const taken = new Map<string, SpareLot[]>();
  const returned = new Set<string>();
  const off = new Map<string, SpareLot[]>();
  const take = (qty: number): SpareLot[] => {
    const out: SpareLot[] = [];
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
      off.set(m.adjustmentId, [...(off.get(m.adjustmentId) ?? []), ...(own >= 0 ? shelf.splice(own, 1) : take(m.qty))]);
    } else if (m.kind === "USE") taken.set(m.useId, take(m.qty));
    else if (m.kind === "RETURN") {
      returned.add(m.useId);
      shelf = [...(taken.get(m.useId) ?? []).map((l) => ({ ...l })), ...shelf];
    }
  }
  return { shelf, taken, returned, off };
}

/** Use id → the adjustments its pieces came in with. */
export const traceSpareUses = (moves: SpareMoveRow[]): Map<string, string[]> =>
  new Map([...traceSpare(moves).taken].map(([useId, lots]) => [useId, [...new Set(lots.map((l) => l.adjustmentId))]]));

/** Every move of these pieces, in the order they happened. */
export async function loadSpareMoves(
  db: D1Database, spareIds: string[],
): Promise<Map<string, (SpareMoveRow & { salesOrderId: string; salesOrderNo: string; poNo: string; at: string })[]>> {
  const out = new Map<string, (SpareMoveRow & { salesOrderId: string; salesOrderNo: string; poNo: string; at: string })[]>();
  const all = [...new Set(spareIds)];
  for (let i = 0; i < all.length; i += 100) {
    const ids = all.slice(i, i + 100);
    const res = await db
      .prepare(
        `SELECT spare_id, kind, qty, adjustment_id, use_id, source_ref, sales_order_id, sales_order_no, po_no, created_at
           FROM spare_wip_moves WHERE spare_id IN (${ids.map(() => "?").join(",")})
          ORDER BY created_at, CASE WHEN kind = 'IN' THEN 0 ELSE 1 END, id`,
      )
      .bind(...ids)
      .all<Row>();
    for (const r of res.results ?? []) {
      const spareId = str(col(r, "spare_id"));
      const list = out.get(spareId) ?? [];
      list.push({
        kind: str(r.kind), qty: num(r.qty), adjustmentId: str(col(r, "adjustment_id")), useId: str(col(r, "use_id")),
        ref: str(col(r, "source_ref")), salesOrderId: str(col(r, "sales_order_id")), salesOrderNo: str(col(r, "sales_order_no")),
        poNo: str(col(r, "po_no")), at: str(col(r, "created_at")),
      });
      out.set(spareId, list);
    }
  }
  return out;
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
  for (const moves of (await loadSpareMoves(db, uses.map((u) => u.spareId))).values()) {
    for (const [useId, adjustments] of traceSpareUses(moves)) {
      const found = adjustments.map((a) => makers.get(a)).filter((m): m is { name: string; date: string } => !!m);
      if (!wanted.has(useId) || found.length === 0) continue;
      out.set(useId, {
        name: [...new Set(found.map((m) => m.name).filter(Boolean))].join(", "),
        date: found.map((m) => m.date).sort().at(-1) ?? "",
      });
    }
  }
  return out;
}
