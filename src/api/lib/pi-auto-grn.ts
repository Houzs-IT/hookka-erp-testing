// PI auto stock-in (owner 2026-10-27「po pi 如果 scan 了 match 了就自动 stock in」).
//
// The office bills straight from the PO and never posts a GRN, so since April
// 2026 nothing billed reached raw-material stock while production kept issuing
// from it (prod 2026-10-26: 3,420 RM_ISSUE, 1 RM_RECEIPT). When a purchase
// invoice is CONFIRMED, every line that is matched — tied to a PO, same
// material code as a PO line, and that material is a raw material — is
// received through a system GRN, born POSTED. It goes through the GRN's own
// stock and PO-counter statements, so stock, FIFO lots, cost ledger and PO
// status move exactly as a hand-posted GRN would move them.
//
// Only what the PO line still has open is received (ordered - receivedQty), so
// a PO that already had its GRN, or a second invoice for the same goods, adds
// nothing. What a purchase return reopened does not count as open here: billing
// is no proof that the replacement arrived (pi-receipt-link.ts asks for it).
// A line that does not match is left for a person — it is listed in the result,
// never guessed.
//
// One receipt per invoice: the GRN id is derived from the PI id, so a retry or
// a second call is a no-op. Voiding the invoice does not undo the receipt —
// a wrong bill does not mean the goods did not arrive; cancel the GRN itself
// (its cancel already refuses once the stock has been used).
import {
  buildGRNStockStatements,
  buildPoReceiptStatements,
  ensureGrnMigrations,
  generateGrnNumber,
  isPoOverReceiptRace,
  resolveRmForGRNItem,
} from "../routes/grn";
import { todayYmdMY } from "../../lib/utils";
import { sameUom } from "../../lib/material-variants";
import { saveWithNumber } from "./monthly-number";
import { ensurePurchaseReturnTables } from "./purchase-return-create";
import { linkLines, newLineId, splitLineStatements } from "./pi-receipt-link";
import { changedAfter } from "./pi-save-guard";
import { inOneTransaction, roundReturnQty } from "./purchase-return-claim";

export interface AutoGrnPiLine {
  id: string;
  poId: string | null;
  poItemId: string | null;
  materialCode: string | null;
  qty: number;
  unitPriceSen: number;
  lineType: string | null;
  grnItemId: string | null;
  /** HK-0149: set only when billed in another unit than the PO line. */
  uom?: string | null;
  /** HK-0149: with uom set, how much of the PO line it covers, in the PO line's unit. */
  poQty?: number | null;
}

export interface AutoGrnPoLine {
  id: string;
  poId: string;
  materialCode: string | null;
  materialName: string | null;
  quantity: number;
  receivedQty: number;
  /** Sent back to the supplier: open again on the order, but nothing new has arrived for it. */
  reopened?: number;
  poStatus: string;
}

export interface AutoGrnPlannedLine {
  piLineId: string;
  poId: string;
  poItemId: string;
  materialCode: string;
  materialName: string;
  /** What goes into stock, in the line's own unit. */
  qty: number;
  unitPriceSen: number;
  /** HK-0149: billed in another unit — no grn_item_id pointer. */
  otherUnit?: boolean;
  /** HK-0149: that unit; must be the material's stock unit or the line is skipped. */
  uom?: string;
  /** What the PO line's receivedQty moves by, when not `qty` (another unit). */
  poQty?: number;
}

export interface AutoGrnSkippedLine {
  piLineId: string;
  materialCode: string | null;
  qty: number;
  reason: "NOT_STOCKED" | "FROM_GRN" | "NO_PO" | "PO_NOT_OPEN" | "NO_CODE" | "CODE_NOT_ON_PO" | "ALREADY_RECEIVED" | "NOT_RAW_MATERIAL" | "UOM_DIFFERS";
}

const norm = (s: string | null | undefined) => String(s ?? "").trim().toUpperCase();

// Only a PO that may move to RECEIVED (purchase-orders VALID_TRANSITIONS); a
// CLOSED one is settled by hand and receiving on it would flip it back.
const OPEN_PO = new Set(["CONFIRMED", "PARTIAL_RECEIVED"]);

// Pure: which PI lines go on the receipt, against which PO line, how many.
// `open` carries what earlier invoices in the same run already received, so a
// dry run over many invoices does not hand the same open quantity out twice.
export function planPiAutoGrn(
  piLines: AutoGrnPiLine[],
  poLines: AutoGrnPoLine[],
  open: Map<string, number> = new Map(),
): { lines: AutoGrnPlannedLine[]; skipped: AutoGrnSkippedLine[] } {
  const lines: AutoGrnPlannedLine[] = [];
  const skipped: AutoGrnSkippedLine[] = [];
  for (const po of poLines) {
    if (!open.has(po.id)) open.set(po.id, Math.max(0, roundReturnQty((Number(po.quantity) || 0) - (Number(po.receivedQty) || 0) - (Number(po.reopened) || 0))));
  }
  for (const pl of piLines) {
    const qty = Number(pl.qty) || 0;
    const skip = (reason: AutoGrnSkippedLine["reason"], left = qty) =>
      skipped.push({ piLineId: pl.id, materialCode: pl.materialCode, qty: left, reason });
    if (qty <= 0) continue;
    if ((pl.lineType ?? "STOCKED") !== "STOCKED") { skip("NOT_STOCKED"); continue; }
    if (pl.grnItemId) { skip("FROM_GRN"); continue; }
    // HK-0149 (Violet 2026-11-16): ordered 3 ROLL, stock and production in
    // MTR, metres per roll vary. The bill says the metres (qty) and how many
    // rolls they cover (poQty): stock gets the metres, the PO line the rolls.
    if (pl.uom) {
      const own = poLines.find((po) => po.poId === pl.poId && String(po.id) === String(pl.poItemId));
      if (!own) { skip("UOM_DIFFERS"); continue; }
      if (!OPEN_PO.has(String(own.poStatus).toUpperCase())) { skip("PO_NOT_OPEN"); continue; }
      if (!norm(own.materialCode)) { skip("NO_CODE"); continue; }
      const room = open.get(own.id) ?? 0;
      if (room <= 0) { skip("ALREADY_RECEIVED"); continue; }
      // shortcut: the GRN line stores metres only, so cancelling this receipt
      // takes metres off the PO line's rolls (clamped at 0) — store the rolls
      // on grn_items if a cancel must restore a part-received line exactly.
      const rolls = Math.min(room, Math.max(0, Number(pl.poQty) || 0));
      open.set(own.id, roundReturnQty(room - rolls));
      lines.push({
        piLineId: pl.id,
        poId: own.poId,
        poItemId: String(own.id),
        materialCode: String(own.materialCode ?? "").trim(),
        materialName: own.materialName ?? "",
        qty,
        unitPriceSen: Number(pl.unitPriceSen) || 0,
        otherUnit: true,
        uom: pl.uom,
        poQty: rolls,
      });
      continue;
    }
    if (!pl.poId) { skip("NO_PO"); continue; }
    const ofPo = poLines.filter((po) => po.poId === pl.poId);
    if (ofPo.length > 0 && !OPEN_PO.has(String(ofPo[0].poStatus).toUpperCase())) { skip("PO_NOT_OPEN"); continue; }
    // A blank code on the bill still matches when the line names its PO line;
    // the code checked is then that PO line's own.
    const own = pl.poItemId ? ofPo.find((po) => String(po.id) === String(pl.poItemId)) : undefined;
    const code = norm(pl.materialCode) || norm(own?.materialCode);
    if (!code) { skip("NO_CODE"); continue; }
    const candidates = ofPo
      .filter((po) => norm(po.materialCode) === code)
      .sort((a, b) => Number(String(b.id) === String(pl.poItemId)) - Number(String(a.id) === String(pl.poItemId)));
    if (candidates.length === 0) { skip("CODE_NOT_ON_PO"); continue; }
    let left = qty;
    for (const po of candidates) {
      const room = open.get(po.id) ?? 0;
      const take = Math.min(room, left);
      if (take <= 0) continue;
      open.set(po.id, roundReturnQty(room - take));
      left = roundReturnQty(left - take);
      lines.push({
        piLineId: pl.id,
        poId: po.poId,
        poItemId: String(po.id),
        materialCode: String(po.materialCode ?? "").trim(),
        materialName: po.materialName ?? "",
        qty: take,
        unitPriceSen: Number(pl.unitPriceSen) || 0,
      });
      if (left <= 0) break;
    }
    if (left > 0) skip("ALREADY_RECEIVED", left);
  }
  return { lines, skipped };
}

export const autoGrnIdForPi = (piId: string) => `grn-pi-${piId}`;

type PiHeader = {
  id: string;
  piNo: string | null;
  status: string;
  supplierId: string | null;
  supplierName: string | null;
  invoiceDate: string | null;
  orgCode: string | null;
};

// Aliased columns throughout: the Postgres shim hands an unaliased snake_case
// column back under its camelCase key, so `r.material_code` reads undefined.
const PI_HEADER_SQL = `SELECT pi.id, pi.piNo AS "piNo", pi.status AS "status", pi.supplierId AS "supplierId",
       pi.supplierName AS "supplierName", pi.invoiceDate AS "invoiceDate", pi.purchase_org_code AS "orgCode"
  FROM purchase_invoices pi`;
const PI_LINE_SQL = `SELECT pii.id, pii.pi_id AS "piId", COALESCE(pii.po_id, pi.purchaseOrderId) AS "poId",
       pii.po_item_id AS "poItemId", pii.material_code AS "mc", pii.qty AS "qty",
       pii.unit_price_sen AS "price", pii.line_type AS "lt", pii.grn_item_id AS "grnItem", pii.uom AS "uom",
       pii.po_qty AS "poQty"
  FROM purchase_invoice_items pii JOIN purchase_invoices pi ON pi.id = pii.pi_id`;

type PiLineRow = {
  id: string | number; piId: string; poId: string | null; poItemId: string | number | null; mc: string | null;
  qty: number; price: number; lt: string | null; grnItem: string | number | null; uom?: string | null;
  poQty?: number | string | null;
};

function toPiLine(r: PiLineRow): AutoGrnPiLine {
  return {
    id: String(r.id),
    poId: r.poId ? String(r.poId) : null,
    poItemId: r.poItemId == null || r.poItemId === "" ? null : String(r.poItemId),
    materialCode: r.mc ?? null,
    qty: Number(r.qty) || 0,
    unitPriceSen: Number(r.price) || 0,
    lineType: r.lt ?? "STOCKED",
    grnItemId: r.grnItem == null || r.grnItem === "" ? null : String(r.grnItem),
    uom: r.uom ?? null,
    poQty: r.poQty == null ? null : Number(r.poQty) || 0,
  };
}

export async function loadPiForAutoGrn(db: D1Database, piId: string) {
  const pi = await db.prepare(`${PI_HEADER_SQL} WHERE pi.id = ?`).bind(piId).first<PiHeader>();
  if (!pi) return null;
  const res = await db
    .prepare(`${PI_LINE_SQL} WHERE pii.pi_id = ? ORDER BY pii.created_at ASC, pii.id ASC`)
    .bind(piId)
    .all<PiLineRow>();
  return { pi, piLines: (res.results ?? []).map(toPiLine) };
}

/**
 * Per PO line: what went back to the supplier and was not followed by a goods receipt made by a person. `counts` picks
 * the returns by the invoice they were made from, '' for one off a receipt.
 * A receipt counts from when its goods came in: its stock lot, or, for goods that make none, the time it was posted (the date
 * typed on it when it is older than that column).
 */
export async function loadReopened(db: D1Database, poIds: string[], counts: (piId: string, poItemId: string) => boolean): Promise<Map<string, number>> {
  await ensurePurchaseReturnTables(db);
  await ensureGrnMigrations(db);
  const ph = poIds.map(() => "?").join(",");
  const moves = await db
    .prepare(
      `SELECT poi.id AS "id", pri.quantity AS "qty", COALESCE(pr.created_at, '') AS "at", COALESCE(pr.purchase_invoice_id, '') AS "piId"
         FROM purchase_return_items pri
         JOIN purchase_returns pr ON pr.id = pri.purchase_return_id
         JOIN grn_items gi ON CAST(gi.id AS TEXT) = pri.grn_item_id
         JOIN purchase_order_items poi ON poi.id = gi.po_item_id
        WHERE poi.purchaseOrderId IN (${ph})
       UNION ALL
       SELECT poi.id, -gi.acceptedQty,
              COALESCE((SELECT MIN(b.created_at) FROM rm_batches b WHERE b.sourceRefId = g.id), g.posted_at, g.receiveDate, ''), ''
         FROM grns g
         JOIN grn_items gi ON gi.grnId = g.id
         JOIN purchase_order_items poi ON poi.id = gi.po_item_id
        WHERE poi.purchaseOrderId IN (${ph}) AND g.status IN ('POSTED', 'CONFIRMED') AND g.id NOT LIKE 'grn-pi-%'
        ORDER BY 3`,
    )
    .bind(...poIds, ...poIds)
    .all<{ id: string | number; qty: number; at: string; piId: string }>();
  const out = new Map<string, number>();
  for (const m of moves.results ?? []) {
    const id = String(m.id);
    if (Number(m.qty) > 0 && !counts(m.piId, id)) continue;
    out.set(id, Math.max(0, roundReturnQty((out.get(id) ?? 0) + (Number(m.qty) || 0))));
  }
  return out;
}

export async function loadPoLines(db: D1Database, poIds: string[]): Promise<AutoGrnPoLine[]> {
  if (poIds.length === 0) return [];
  const ph = poIds.map(() => "?").join(",");
  const res = await db
    .prepare(
      `SELECT poi.id, poi.purchaseOrderId AS "poId", poi.material_code AS "mc", poi.materialName AS "name",
              poi.quantity AS "qty", poi.receivedQty AS "recv", p.status AS "st"
         FROM purchase_order_items poi
         JOIN purchase_orders p ON p.id = poi.purchaseOrderId
        WHERE poi.purchaseOrderId IN (${ph})
        ORDER BY poi.id ASC`,
    )
    .bind(...poIds)
    .all<{ id: string | number; poId: string; mc: string | null; name: string | null; qty: number; recv: number | null; st: string }>();
  const reopened = await loadReopened(db, poIds, () => true);
  return (res.results ?? []).map((r) => ({
    id: String(r.id),
    poId: String(r.poId),
    materialCode: r.mc,
    materialName: r.name,
    quantity: Number(r.qty) || 0,
    receivedQty: Number(r.recv) || 0,
    reopened: reopened.get(String(r.id)) ?? 0,
    poStatus: String(r.st ?? ""),
  }));
}

type RmHit = { itemCode: string; description: string | null; baseUOM?: string | null } | null;

// Drops planned lines whose material is not a raw material, and hands the
// stock writer a name its resolver will find ("itemCode - description").
async function resolvePlannedRm(
  db: D1Database,
  planned: AutoGrnPlannedLine[],
  skipped: AutoGrnSkippedLine[],
  cache: Map<string, RmHit> = new Map(),
) {
  const out: Array<AutoGrnPlannedLine & { stockName: string }> = [];
  for (const l of planned) {
    const key = `${norm(l.materialCode)}|${l.materialName}`;
    if (!cache.has(key)) {
      const hit =
        (await db
          .prepare(`SELECT itemCode AS "itemCode", description AS "description", baseUOM AS "baseUOM" FROM raw_materials WHERE itemCode = ? LIMIT 1`)
          .bind(l.materialCode)
          .first<{ itemCode: string; description: string | null; baseUOM: string | null }>()) ??
        (await resolveRmForGRNItem(db, l.materialCode, l.materialName));
      cache.set(key, hit ? { itemCode: hit.itemCode, description: hit.description, baseUOM: (hit as { baseUOM?: string | null }).baseUOM ?? null } : null);
    }
    const rm = cache.get(key);
    if (!rm) {
      skipped.push({ piLineId: l.piLineId, materialCode: l.materialCode, qty: l.qty, reason: "NOT_RAW_MATERIAL" });
      continue;
    }
    // HK-0149: metres go into stock only when the stock is kept in metres.
    if (l.uom && !sameUom(l.uom, rm.baseUOM ?? "")) {
      skipped.push({ piLineId: l.piLineId, materialCode: l.materialCode, qty: l.qty, reason: "UOM_DIFFERS" });
      continue;
    }
    out.push({ ...l, stockName: `${rm.itemCode} - ${rm.description ?? l.materialName}` });
  }
  return out;
}

/**
 * Read-only: what autoReceivePiStock would post for these lines. `giveBack`
 * is the PO receivedQty about to come off each PO line (the receipt being
 * taken back), so the plan sees the PO as the post will.
 */
export async function dryPlanPiAutoGrn(
  db: D1Database,
  piLines: AutoGrnPiLine[],
  giveBack: ReadonlyMap<string, number>,
) {
  const poIds = [...new Set(piLines.map((l) => l.poId).filter((x): x is string => !!x))];
  const poLines = (await loadPoLines(db, poIds)).map((p) => {
    const back = giveBack.get(p.id) ?? 0;
    // The take-back reopens the PO line, so it reads as open to the re-post.
    return back > 0 ? { ...p, receivedQty: Math.max(0, p.receivedQty - back), poStatus: "PARTIAL_RECEIVED" } : p;
  });
  const plan = planPiAutoGrn(piLines, poLines);
  const skipped = [...plan.skipped];
  const lines = await resolvePlannedRm(db, plan.lines, skipped);
  return { lines, skipped };
}

/** What these lines bill of goods that have not come in, those sent back to the supplier included. */
export async function notReceivedYet(db: D1Database, piLines: AutoGrnPiLine[], poLines: AutoGrnPoLine[]): Promise<AutoGrnPlannedLine[]> {
  return resolvePlannedRm(db, planPiAutoGrn(piLines, poLines.map((p) => ({ ...p, reopened: 0 }))).lines, []);
}

export interface AutoGrnResult {
  grnId: string | null;
  grnNumber: string | null;
  received: AutoGrnPlannedLine[];
  skipped: AutoGrnSkippedLine[];
  note?: string;
}

// Post the receipt for one CONFIRMED invoice. Never throws: the invoice is
// already saved when this runs, and a failed receipt must not turn that save
// into a 500 that invites a second invoice.
// Link the system GRN back to the invoice that caused it (Houzs review,
// owner 2026-11-08). Without this the GRN lines read "received, not billed",
// so the same goods could be invoiced a second time off the GRN.
//   • every GRN line's invoiced_qty = what this invoice billed on it;
//   • a PI line that maps to exactly ONE GRN line points at it (grn_item_id),
//     so voiding the invoice restores that line through the normal path. One
//     column cannot name two GRN lines, so receiveOnce first splits a PI line
//     that is received over several PO lines.
// The GRN lines are inserted in `lines` order in the same batch, so the i-th
// row of this GRN (by id) is lines[i].
export function buildPiGrnLinkStatements(
  db: D1Database,
  grnId: string,
  lines: readonly { piLineId: string; qty: number; otherUnit?: boolean }[],
): D1PreparedStatement[] {
  const nth = (i: number) => `(SELECT gi.id FROM grn_items gi WHERE gi.grnId = ? ORDER BY gi.id LIMIT 1 OFFSET ${i})`;
  const perPiLine = new Map<string, number>();
  for (const l of lines) perPiLine.set(l.piLineId, (perPiLine.get(l.piLineId) ?? 0) + 1);
  const out: D1PreparedStatement[] = [];
  lines.forEach((l, i) => {
    out.push(
      db.prepare(`UPDATE grn_items SET invoiced_qty = COALESCE(invoiced_qty, 0) + ? WHERE id = ${nth(i)}`).bind(l.qty, grnId),
    );
    // A line in another unit keeps no pointer: it would read as GRN-sourced.
    if (perPiLine.get(l.piLineId) === 1 && !l.otherUnit) {
      out.push(
        db
          .prepare(
            `UPDATE purchase_invoice_items SET grn_item_id = CAST(${nth(i)} AS TEXT)
              WHERE id = ? AND (grn_item_id IS NULL OR grn_item_id = '')`,
          )
          .bind(grnId, l.piLineId),
      );
    }
  });
  return out;
}

const ORDER_MOVED = "PO_RECEIVED_MEANWHILE";
const orderMoved = (e: unknown): boolean => isPoOverReceiptRace(e) || String(e instanceof Error ? e.message : e).includes(ORDER_MOVED);
/** How often a receipt is worked out again when someone else received the same order in between. */
const TRIES = 5;

export async function autoReceivePiStock(db: D1Database, piId: string): Promise<AutoGrnResult> {
  try {
    await ensureGrnMigrations(db);
    await ensurePurchaseReturnTables(db);
    for (let i = 1; ; i++) {
      try {
        return await inOneTransaction(db, (tx) => receiveOnce(tx, piId));
      } catch (e) {
        if (i >= TRIES || !orderMoved(e)) throw e;
      }
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[pi-auto-grn] ${piId} receipt failed:`, msg);
    return { grnId: null, grnNumber: null, received: [], skipped: [], note: orderMoved(e) ? "PO line received by another save at the same time" : `failed: ${msg}` };
  }
}

/**
 * The invoice row is held from the first read to the end. An edit saved before is what gets received; one that was
 * worked out before and saves after finds `updated_at` changed and is refused (pi-save-guard.ts).
 */
async function receiveOnce(db: D1Database, piId: string): Promise<AutoGrnResult> {
  const grnId = autoGrnIdForPi(piId);
  const empty = (note: string, skipped: AutoGrnSkippedLine[] = []): AutoGrnResult => ({
    grnId: null, grnNumber: null, received: [], skipped, note,
  });
  const held = await db
    .prepare(`SELECT updated_at AS "at" FROM purchase_invoices WHERE id = ? FOR UPDATE`)
    .bind(piId)
    .first<{ at: string | null }>();
  const done = await db.prepare("SELECT grnNumber FROM grns WHERE id = ?").bind(grnId).first<{ grnNumber: string }>();
  if (done) return { grnId, grnNumber: done.grnNumber, received: [], skipped: [], note: "already received" };
  const before = await loadPiForAutoGrn(db, piId);
  if (!before) return empty("invoice not found");
  const status = String(before.pi.status);
  if (!["CONFIRMED", "PAID", "PARTIAL_PAID"].includes(status.toUpperCase())) return empty(`invoice is ${status}`);
  const poIds = [...new Set(before.piLines.map((l) => l.poId).filter((x): x is string => !!x))];
  // Read before the receipts: one saved after this is noticed at the end (ORDER_MOVED), one saved before it is linked.
  const poLines = await loadPoLines(db, poIds);
  const changed = () => db.prepare("UPDATE purchase_invoices SET updated_at = ? WHERE id = ?").bind(changedAfter(held?.at), piId);
  // Goods received by hand since the invoice was confirmed are on that receipt, not on this one.
  if ((await linkLines(db, piId, null))?.plan.size) await changed().run();
  const loaded = await loadPiForAutoGrn(db, piId);
  if (!loaded) return empty("invoice not found");
  const { pi, piLines } = loaded;
  const plan = planPiAutoGrn(piLines, poLines);
  const lines = await resolvePlannedRm(db, plan.lines, plan.skipped);
  if (lines.length === 0) return empty("no matched line", plan.skipped);

  const readNextGrnNumber = () => generateGrnNumber(db);
  const receiveDate = String(pi.invoiceDate ?? "").slice(0, 10) || todayYmdMY();
  const headerPoId = poIds.length === 1 ? poIds[0] : null;
  const headerPoNo = headerPoId
    ? (await db.prepare("SELECT poNo FROM purchase_orders WHERE id = ?").bind(headerPoId).first<{ poNo: string }>())?.poNo ?? null
    : null;
  const totalAmount = Math.round(lines.reduce((s, l) => s + l.qty * l.unitPriceSen, 0));
  const insertGrn = (no: string) =>
    db
      .prepare(
        `INSERT INTO grns (id, grnNumber, poId, poNumber, supplierId, supplierName, receiveDate,
           receivedBy, totalAmount, qcStatus, status, notes, arrival_state, purchase_org_code, posted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PASSED', 'POSTED', ?, 'ARRIVED', ?, ?)`,
      )
      .bind(
        grnId,
        no,
        headerPoId,
        headerPoNo,
        pi.supplierId,
        pi.supplierName ?? "",
        receiveDate,
        "System (purchase invoice)",
        totalAmount,
        `Auto stock-in from purchase invoice ${pi.piNo ?? piId}`,
        pi.orgCode ?? "HOOKKA",
        new Date().toISOString(),
      );
  // A line this receipt holds only part of, or on several of its lines, is split: one part per receipt line, and the
  // rest without a receipt.
  const billed = lines.map((l) => ({ ...l }));
  const parts = new Map<string, Array<{ id: string; grnItemId: null; qty: number }>>();
  for (const l of piLines) {
    const mine = billed.filter((x) => x.piLineId === l.id && !x.otherUnit);
    const rest = mine.length > 0 ? roundReturnQty(l.qty - mine.reduce((n, x) => n + x.qty, 0)) : 0;
    if (mine.length + (rest > 0 ? 1 : 0) < 2) continue;
    for (const x of mine.slice(1)) x.piLineId = newLineId();
    parts.set(l.id, [...mine.map((x) => ({ id: x.piLineId, qty: x.qty })), ...(rest > 0 ? [{ id: newLineId(), qty: rest }] : [])].map((p) => ({ ...p, grnItemId: null })));
  }
  const lineStatements = (): D1PreparedStatement[] => [
    ...lines.map((l) =>
      db
        .prepare(
          `INSERT INTO grn_items (grnId, poItemIndex, po_id, po_item_id, materialCode, materialName,
             orderedQty, receivedQty, acceptedQty, rejectedQty, rejectionReason, unitPrice)
           VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)`,
        )
        .bind(grnId, l.poId, l.poItemId, l.materialCode, l.stockName, l.qty, l.qty, l.qty, l.unitPriceSen),
    ),
    ...buildPiGrnLinkStatements(db, grnId, billed),
  ];
  const splits = await splitLineStatements(db, piId, parts);
  const takes = lines.map((l) => ({ poId: l.poId, poItemId: l.poItemId, qty: l.poQty ?? l.qty })).filter((t) => t.qty > 0);
  // A receipt saved by hand meanwhile may still fit the 10% an order line can take over; these goods are then on it.
  const asPlanned = [...new Set(takes.map((t) => t.poItemId))].map((poItemId) =>
    db
      .prepare(`SELECT CAST('${ORDER_MOVED} ' || id AS INTEGER) AS "n" FROM purchase_order_items WHERE id = ? AND ABS(COALESCE(receivedQty, 0) - ?) > 0.000001`)
      .bind(
        poItemId,
        (poLines.find((p) => p.id === poItemId)?.receivedQty ?? 0) + takes.filter((t) => t.poItemId === poItemId).reduce((n, t) => n + t.qty, 0),
      ),
  );
  // The stock rows quote the GRN number, so the whole batch is built per number.
  const { no: grnNumber } = await saveWithNumber(await readNextGrnNumber(), readNextGrnNumber, async (no) => {
    const stock = await buildGRNStockStatements(
      db,
      { id: grnId, grnNumber: no, receiveDate },
      lines.map((l) => ({ acceptedQty: l.qty, materialCode: l.materialCode, materialName: l.stockName, unitPrice: l.unitPriceSen })),
    );
    return db.batch([
      changed(),
      insertGrn(no),
      ...splits,
      ...lineStatements(),
      ...stock.statements,
      ...buildPoReceiptStatements(db, takes),
      ...asPlanned,
    ]);
  });
  return { grnId, grnNumber, received: lines, skipped: plan.skipped };
}

// Read-only: what a backfill would receive for invoices since `from`, oldest
// first, sharing PO open quantity across invoices the way a real run would.
// Reads in bulk (headers, lines, PO lines) so six months of invoices fit in
// one request.
export async function previewPiAutoGrn(db: D1Database, orgId: string, from: string) {
  await ensureGrnMigrations(db);
  const scope = `pi.orgId = ? AND pi.status IN ('CONFIRMED','PAID','PARTIAL_PAID') AND pi.invoiceDate >= ?
    AND NOT EXISTS (SELECT 1 FROM grns g WHERE g.id = 'grn-pi-' || pi.id)`;
  const heads =
    (await db.prepare(`${PI_HEADER_SQL} WHERE ${scope} ORDER BY pi.invoiceDate ASC, pi.id ASC`).bind(orgId, from).all<PiHeader>())
      .results ?? [];
  const lineRows =
    (await db
      .prepare(`${PI_LINE_SQL} WHERE ${scope} ORDER BY pii.created_at ASC, pii.id ASC`)
      .bind(orgId, from)
      .all<PiLineRow>()).results ?? [];
  const linesByPi = new Map<string, AutoGrnPiLine[]>();
  for (const r of lineRows) {
    const arr = linesByPi.get(String(r.piId)) ?? [];
    arr.push(toPiLine(r));
    linesByPi.set(String(r.piId), arr);
  }
  const allPoIds = [...new Set(lineRows.map((r) => r.poId).filter((x): x is string => !!x).map(String))];
  const poByPo = new Map<string, AutoGrnPoLine[]>();
  for (let i = 0; i < allPoIds.length; i += 200) {
    for (const line of await loadPoLines(db, allPoIds.slice(i, i + 200))) {
      const arr = poByPo.get(line.poId) ?? [];
      arr.push(line);
      poByPo.set(line.poId, arr);
    }
  }
  const open = new Map<string, number>();
  const rmCache = new Map<string, RmHit>();
  const invoices: Array<{ piNo: string | null; invoiceDate: string | null; supplierName: string | null; received: number; skipped: number; valueSen: number }> = [];
  const byMaterial = new Map<string, { qty: number; valueSen: number }>();
  const skipReasons: Record<string, number> = {};
  for (const head of heads) {
    const piLines = linesByPi.get(String(head.id)) ?? [];
    const poIds = [...new Set(piLines.map((l) => l.poId).filter((x): x is string => !!x))];
    const plan = planPiAutoGrn(piLines, poIds.flatMap((p) => poByPo.get(p) ?? []), open);
    const lines = await resolvePlannedRm(db, plan.lines, plan.skipped, rmCache);
    for (const s of plan.skipped) skipReasons[s.reason] = (skipReasons[s.reason] ?? 0) + 1;
    let valueSen = 0;
    for (const l of lines) {
      const v = l.qty * l.unitPriceSen;
      valueSen += v;
      const m = byMaterial.get(l.materialCode) ?? { qty: 0, valueSen: 0 };
      m.qty += l.qty;
      m.valueSen += v;
      byMaterial.set(l.materialCode, m);
    }
    if (lines.length > 0 || plan.skipped.length > 0) {
      invoices.push({
        piNo: head.piNo,
        invoiceDate: head.invoiceDate,
        supplierName: head.supplierName,
        received: lines.length,
        skipped: plan.skipped.length,
        valueSen: Math.round(valueSen),
      });
    }
  }
  return {
    from,
    invoicesScanned: heads.length,
    invoicesWithStock: invoices.filter((i) => i.received > 0).length,
    linesReceived: invoices.reduce((s, i) => s + i.received, 0),
    valueRm: Math.round(invoices.reduce((s, i) => s + i.valueSen, 0)) / 100,
    skipReasons,
    materials: [...byMaterial.entries()]
      .map(([code, m]) => ({ code, qty: m.qty, valueRm: Math.round(m.valueSen) / 100 }))
      .sort((a, b) => b.valueRm - a.valueRm),
    invoices,
  };
}

// ---------------------------------------------------------------------------
// Backfill the #1218 link for system GRNs made BEFORE it (owner approved
// 2026-11-10). Those GRNs ("grn-pi-<piId>") read "received, not billed": their
// lines kept invoiced_qty = 0 and the PI lines had no grn_item_id.
//
// The whole system GRN came from its one invoice, so each untouched line's
// invoiced_qty is simply its received quantity — no matching needed for that.
// The PI line → GRN line pointer is only set when the pairing is unambiguous
// (exactly one GRN line for the PI line and one PI line for the GRN line),
// the same rule #1218 uses for split lines.
//
// A line that already has invoiced_qty > 0 was billed by ANOTHER invoice
// after the fact — the double-billing #1218 exists to stop. It is never
// touched; it is reported so the owner can check it.
// ---------------------------------------------------------------------------
export interface LinkGrnLine {
  id: string;
  poId: string | null;
  poItemId: string | null;
  materialCode: string | null;
  qty: number;
  invoicedQty: number;
}

export interface LinkPiLine {
  id: string;
  poId: string | null;
  poItemId: string | null;
  materialCode: string | null;
  grnItemId: string | null;
}

export interface LinkBackfillPlan {
  setInvoiced: { grnItemId: string; qty: number }[];
  setPointer: { piLineId: string; grnItemId: string }[];
  alreadyLinked: boolean;
  billedElsewhere: { grnItemId: string; materialCode: string | null; qty: number; invoicedQty: number }[];
  noPointer: number;
}

export function planAutoGrnLinkBackfill(grnLines: LinkGrnLine[], piLines: LinkPiLine[]): LinkBackfillPlan {
  const plan: LinkBackfillPlan = { setInvoiced: [], setPointer: [], alreadyLinked: false, billedElsewhere: [], noPointer: 0 };
  if (grnLines.length && grnLines.every((g) => g.invoicedQty >= g.qty && g.qty > 0)) {
    plan.alreadyLinked = true;
    return plan;
  }
  const candidatesFor = (g: LinkGrnLine) => {
    const byItem = piLines.filter((p) => p.poItemId && g.poItemId && String(p.poItemId) === String(g.poItemId));
    if (byItem.length) return byItem;
    return piLines.filter((p) => p.poId && g.poId && String(p.poId) === String(g.poId) && norm(p.materialCode) && norm(p.materialCode) === norm(g.materialCode));
  };
  const pairs: { g: LinkGrnLine; pis: LinkPiLine[] }[] = [];
  for (const g of grnLines) {
    if (g.qty <= 0) continue;
    if (g.invoicedQty > 0) {
      plan.billedElsewhere.push({ grnItemId: g.id, materialCode: g.materialCode, qty: g.qty, invoicedQty: g.invoicedQty });
      continue;
    }
    plan.setInvoiced.push({ grnItemId: g.id, qty: g.qty });
    pairs.push({ g, pis: candidatesFor(g) });
  }
  const grnLinesPerPi = new Map<string, number>();
  for (const { pis } of pairs) for (const p of pis) grnLinesPerPi.set(p.id, (grnLinesPerPi.get(p.id) ?? 0) + 1);
  for (const { g, pis } of pairs) {
    const p = pis.length === 1 ? pis[0] : null;
    if (p && grnLinesPerPi.get(p.id) === 1 && !p.grnItemId) plan.setPointer.push({ piLineId: p.id, grnItemId: g.id });
    else plan.noPointer++;
  }
  return plan;
}

const ACTIVE_PI = new Set(["CONFIRMED", "PAID", "PARTIAL_PAID"]);

// Reads every system GRN with its lines and its invoice's lines, plans each,
// and with `apply` writes the plan. Writes are guarded so a re-run, or a line
// billed between the read and the write, is never overwritten.
export async function backfillAutoGrnLinks(db: D1Database, orgId: string, apply: boolean) {
  await ensureGrnMigrations(db);
  const grns =
    (await db
      .prepare(
        `SELECT g.id, g.grnNumber AS "grnNumber", g.status AS "status", g.receiveDate AS "receiveDate",
                pi.id AS "piId", pi.piNo AS "piNo", pi.status AS "piStatus", pi.supplierName AS "supplierName"
           FROM grns g
           JOIN purchase_invoices pi ON g.id = 'grn-pi-' || pi.id
          WHERE g.id LIKE 'grn-pi-%' AND pi.orgId = ?
          ORDER BY g.receiveDate ASC, g.id ASC`,
      )
      .bind(orgId)
      .all<{ id: string; grnNumber: string; status: string; receiveDate: string | null; piId: string; piNo: string | null; piStatus: string; supplierName: string | null }>())
      .results ?? [];
  const ids = grns.map((g) => g.id);
  const piIds = grns.map((g) => g.piId);
  const gLines = new Map<string, LinkGrnLine[]>();
  const pLines = new Map<string, LinkPiLine[]>();
  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const rows =
      (await db
        .prepare(
          `SELECT gi.id, gi.grnId AS "grnId", gi.po_id AS "poId", gi.po_item_id AS "poItemId", gi.materialCode AS "mc",
                  COALESCE(gi.acceptedQty, gi.receivedQty, 0) AS "qty", COALESCE(gi.invoiced_qty, 0) AS "inv"
             FROM grn_items gi WHERE gi.grnId IN (${chunk.map(() => "?").join(",")}) ORDER BY gi.id ASC`,
        )
        .bind(...chunk)
        .all<{ id: string | number; grnId: string; poId: string | null; poItemId: string | number | null; mc: string | null; qty: number; inv: number }>())
        .results ?? [];
    for (const r of rows) {
      const arr = gLines.get(r.grnId) ?? [];
      arr.push({ id: String(r.id), poId: r.poId ? String(r.poId) : null, poItemId: r.poItemId == null || r.poItemId === "" ? null : String(r.poItemId), materialCode: r.mc, qty: Number(r.qty) || 0, invoicedQty: Number(r.inv) || 0 });
      gLines.set(r.grnId, arr);
    }
    const piChunk = piIds.slice(i, i + 200);
    const prow =
      (await db.prepare(`${PI_LINE_SQL} WHERE pii.pi_id IN (${piChunk.map(() => "?").join(",")})`).bind(...piChunk).all<PiLineRow>()).results ?? [];
    for (const r of prow) {
      const l = toPiLine(r);
      const arr = pLines.get(String(r.piId)) ?? [];
      arr.push({ id: l.id, poId: l.poId, poItemId: l.poItemId, materialCode: l.materialCode, grnItemId: l.grnItemId });
      pLines.set(String(r.piId), arr);
    }
  }

  const summary = { systemGrns: grns.length, alreadyLinked: 0, skippedInactive: 0, toLink: 0, grnLinesBilled: 0, piLinesPointed: 0, linesWithoutPointer: 0 };
  const toLink: Array<{ grnNumber: string; piNo: string | null; supplierName: string | null; receiveDate: string | null; lines: number; pointers: number }> = [];
  const doubleBillingCheck: Array<{ grnNumber: string; piNo: string | null; materialCode: string | null; qty: number; invoicedQty: number }> = [];
  const skipped: Array<{ grnNumber: string; piNo: string | null; reason: string }> = [];
  const statements: D1PreparedStatement[] = [];
  for (const g of grns) {
    if (String(g.status).toUpperCase() === "CANCELLED" || !ACTIVE_PI.has(String(g.piStatus).toUpperCase())) {
      summary.skippedInactive++;
      skipped.push({ grnNumber: g.grnNumber, piNo: g.piNo, reason: `GRN ${g.status}, invoice ${g.piStatus}` });
      continue;
    }
    const plan = planAutoGrnLinkBackfill(gLines.get(g.id) ?? [], pLines.get(g.piId) ?? []);
    for (const b of plan.billedElsewhere) doubleBillingCheck.push({ grnNumber: g.grnNumber, piNo: g.piNo, materialCode: b.materialCode, qty: b.qty, invoicedQty: b.invoicedQty });
    if (plan.alreadyLinked) { summary.alreadyLinked++; continue; }
    if (!plan.setInvoiced.length) continue;
    summary.toLink++;
    summary.grnLinesBilled += plan.setInvoiced.length;
    summary.piLinesPointed += plan.setPointer.length;
    summary.linesWithoutPointer += plan.noPointer;
    toLink.push({ grnNumber: g.grnNumber, piNo: g.piNo, supplierName: g.supplierName, receiveDate: g.receiveDate, lines: plan.setInvoiced.length, pointers: plan.setPointer.length });
    for (const s of plan.setInvoiced) {
      statements.push(
        db.prepare(`UPDATE grn_items SET invoiced_qty = ? WHERE id = ? AND COALESCE(invoiced_qty, 0) = 0`).bind(s.qty, s.grnItemId),
      );
    }
    for (const p of plan.setPointer) {
      statements.push(
        db
          .prepare(`UPDATE purchase_invoice_items SET grn_item_id = ? WHERE id = ? AND (grn_item_id IS NULL OR grn_item_id = '')`)
          .bind(p.grnItemId, p.piLineId),
      );
    }
  }
  let written = 0;
  if (apply && statements.length) {
    for (let i = 0; i < statements.length; i += 100) {
      const res = await db.batch(statements.slice(i, i + 100));
      for (const r of res as Array<{ meta?: { changes?: number } }>) written += Number(r?.meta?.changes ?? 0);
    }
  }
  return { applied: apply, rowsWritten: apply ? written : 0, statementsPlanned: statements.length, summary, toLink, doubleBillingCheck, skipped };
}
