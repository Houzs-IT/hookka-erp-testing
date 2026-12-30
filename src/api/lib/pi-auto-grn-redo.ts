// HK-0223: a CONFIRMED invoice's line may change unit when its own stock-in
// (grn-pi-<piId>) received that line. The PUT takes that receipt back in its
// batch and autoReceivePiStock posts it again. Refused unless the re-post will
// receive every line the receipt held, and unless the same guards as a GRN
// cancel pass (live return, used stock, another bill, closed PO).
import { autoGrnIdForPi, dryPlanPiAutoGrn, type AutoGrnPiLine } from "./pi-auto-grn";
import { resolvePiLineUoms } from "./pi-line-uom";
import { sameUom } from "../../lib/material-variants";
import {
  buildGrnLotReversal,
  buildPoReceivedDecrements,
  findLivePurchaseReturnOnGrn,
  poStatusStatements,
  RECEIVING_PO_STATUSES,
} from "../routes/grn";

export type AutoReceiptOutcome =
  | { ok: true; undo: D1PreparedStatement[] | null }
  | { ok: false; status: 400 | 409; error: string };

/** A PI line as the server already holds it (snake_case or camelCase). */
export type OldPiLine = {
  id?: string | number | null;
  grnItemId?: string | null;
  grn_item_id?: string | null;
  poItemId?: string | null;
  po_item_id?: string | null;
  uom?: string | null;
  qty?: number | string | null;
  poQty?: number | string | null;
  po_qty?: number | string | null;
  materialCode?: string | null;
  material_code?: string | null;
};

const RECEIVING = new Set<string>(RECEIVING_PO_STATUSES);
const WHY: Record<string, string> = { UOM_DIFFERS: "its new unit is not the material's stock unit" };

/** grn_items ids of this invoice's own live auto receipt (empty when none). */
export async function autoReceiptItemIds(db: D1Database, piId: string): Promise<Set<string>> {
  const res = await db
    .prepare(
      `SELECT gi.id FROM grn_items gi JOIN grns g ON g.id = gi.grnId
        WHERE gi.grnId = ? AND COALESCE(g.status, '') <> 'CANCELLED'`,
    )
    .bind(autoGrnIdForPi(piId))
    .all<{ id: string | number }>();
  return new Set((res.results ?? []).map((r) => String(r.id)));
}

/**
 * How much PO quantity each receipt line gives back when the receipt is taken
 * back. A line billed in another unit covered its PO line by po_qty (rolls),
 * not by its metres, so it is paired with the old line of the same metres.
 */
export function giveBackFor(
  items: ReadonlyArray<{ id: string | number; poId: string | null; poItemId: string | number | null; qty: number }>,
  oldLines: readonly OldPiLine[],
): Array<{ poId: string; poItemId: string; qty: number }> {
  const used = new Set<OldPiLine>();
  const out: Array<{ poId: string; poItemId: string; qty: number }> = [];
  for (const gi of items) {
    if (!gi.poId || gi.poItemId == null) continue;
    const poItemId = String(gi.poItemId);
    if (oldLines.some((l) => String(l.grnItemId ?? l.grn_item_id ?? "") === String(gi.id))) {
      out.push({ poId: gi.poId, poItemId, qty: Number(gi.qty) || 0 });
      continue;
    }
    const others = oldLines.filter((l) => l.uom && !used.has(l) && String(l.poItemId ?? l.po_item_id ?? "") === poItemId);
    const match = others.find((l) => Number(l.qty) === Number(gi.qty)) ?? others[0];
    if (match) {
      used.add(match);
      out.push({ poId: gi.poId, poItemId, qty: Number(match.poQty ?? match.po_qty) || 0 });
    } else {
      out.push({ poId: gi.poId, poItemId, qty: Number(gi.qty) || 0 });
    }
  }
  return out;
}

/**
 * A line billed in another unit (metres for rolls) keeps no link to its receipt line, so nothing posts it again when
 * that unit is taken off. The same rule as the other way round: stock is only in the unit it is kept in.
 */
async function unitHeldByStock(db: D1Database, piId: string, rows: AutoGrnPiLine[], oldLines: readonly OldPiLine[]): Promise<string | null> {
  const poItem = (l: OldPiLine | AutoGrnPiLine): string => String(("po_item_id" in l ? l.po_item_id : null) ?? l.poItemId ?? "");
  for (const old of oldLines) {
    if (!old.uom) continue;
    // Counted, not matched: several lines can bill one order line. One fewer in this unit and one more outside it is a changed unit; a removed line is not.
    const inUnit = (l: OldPiLine | AutoGrnPiLine): boolean => Boolean(l.uom && sameUom(l.uom, old.uom!));
    const before = oldLines.filter((l) => poItem(l) === poItem(old));
    const now = rows.filter((r) => poItem(r) === poItem(old));
    const kept = now.filter(inUnit).length;
    if (kept >= before.filter(inUnit).length || now.length - kept <= before.filter((l) => !inUnit(l)).length) continue;
    const code = old.materialCode ?? old.material_code ?? "";
    const held = await db
      .prepare(
        `SELECT rm.baseUOM AS "baseUOM" FROM grn_items gi
           JOIN raw_materials rm ON rm.itemCode = ?
          WHERE gi.grnId = ? AND gi.po_item_id = ? LIMIT 1`,
      )
      .bind(code, autoGrnIdForPi(piId), poItem(old))
      .first<{ baseUOM: string | null }>();
    if (held && sameUom(old.uom, held.baseUOM ?? "")) {
      return `"${code}": ${Number(old.qty)} ${old.uom} from this invoice are already in stock in ${old.uom}, so the unit of this line stays ${old.uom} and nothing was saved. To correct the stock, make a purchase return or a stock adjustment.`;
    }
  }
  return null;
}

/**
 * Resolves the units of an invoice's lines and, when a unit changes on a line
 * the own stock-in received, returns the statements that take that receipt back.
 * The caller batches them before its save and re-posts the receipt after it.
 */
export async function resolveUomsWithAutoReceipt(
  db: D1Database,
  piId: string,
  rows: AutoGrnPiLine[],
  oldLines: readonly OldPiLine[],
  confirmedEdit: boolean,
): Promise<AutoReceiptOutcome> {
  const fail = (error: string): AutoReceiptOutcome => ({ ok: false, status: 409, error });
  const autoIds = confirmedEdit ? await autoReceiptItemIds(db, piId) : new Set<string>();
  const onReceipt = rows.filter((r) => r.grnItemId && autoIds.has(r.grnItemId));
  const uoms = await resolvePiLineUoms(db, rows, new Set(onReceipt.map((r) => String(r.grnItemId))));
  if (!uoms.ok) return { ok: false, status: 400, error: uoms.error };
  if (autoIds.size > 0) {
    const stuck = await unitHeldByStock(db, piId, rows, oldLines);
    if (stuck) return fail(stuck);
  }
  // A receipt line keeps no unit of its own, so a unit on one is a change.
  if (!onReceipt.some((r) => r.uom)) return { ok: true, undo: null };

  const kept = new Set(rows.map((r) => r.grnItemId).filter((x): x is string => !!x));
  const dropped = oldLines.find((l) => {
    const g = String(l.grnItemId ?? l.grn_item_id ?? "");
    return g !== "" && autoIds.has(g) && !kept.has(g);
  });
  if (dropped) {
    return fail("A line this invoice's stock-in received was removed in this save, so its stock could not be posted again. Keep the line in this save.");
  }

  const grnId = autoGrnIdForPi(piId);
  const liveReturn = await findLivePurchaseReturnOnGrn(db, grnId);
  if (liveReturn) return fail(`Cancel the purchase return on this invoice's stock (${liveReturn}) first, then change the unit.`);

  const lots =
    (await db
      .prepare(
        `SELECT b.id, b.rmId AS "rmId", rm.itemCode AS "code", b.originalQty AS "originalQty", b.remainingQty AS "remainingQty"
           FROM rm_batches b LEFT JOIN raw_materials rm ON rm.id = b.rmId
          WHERE b.source = 'GRN' AND b.sourceRefId = ?`,
      )
      .bind(grnId)
      .all<{ id: string; rmId: string; code: string | null; originalQty: number | null; remainingQty: number | null }>())
      .results ?? [];
  const used = lots
    .map((b) => ({ code: b.code ?? b.rmId, n: (Number(b.originalQty) || 0) - (Number(b.remainingQty) || 0) }))
    .filter((u) => u.n > 0);
  if (used.length > 0) {
    return fail(`Stock from this invoice has already been used (${used.map((u) => `${u.code} ${u.n} used`).join(", ")}). Fix the unit with a purchase return or a stock adjustment.`);
  }

  const items =
    (await db
      .prepare(
        `SELECT id, po_id AS "poId", po_item_id AS "poItemId", COALESCE(acceptedQty, receivedQty, 0) AS "qty"
           FROM grn_items WHERE grnId = ?`,
      )
      .bind(grnId)
      .all<{ id: string | number; poId: string | null; poItemId: string | number | null; qty: number }>())
      .results ?? [];
  if (items.length > 0) {
    const billedElsewhere = await db
      .prepare(`SELECT 1 AS "x" FROM purchase_invoice_items WHERE pi_id <> ? AND grn_item_id IN (${items.map(() => "?").join(",")}) LIMIT 1`)
      .bind(piId, ...items.map((i) => String(i.id)))
      .first();
    if (billedElsewhere) return fail("Another purchase invoice bills this invoice's stock-in. Fix that invoice first.");
  }
  const poIds = [...new Set(items.map((i) => i.poId).filter((x): x is string => !!x))];
  if (poIds.length > 0) {
    const pos =
      (await db.prepare(`SELECT id, poNo AS "poNo", status FROM purchase_orders WHERE id IN (${poIds.map(() => "?").join(",")})`)
        .bind(...poIds)
        .all<{ id: string; poNo: string | null; status: string | null }>()).results ?? [];
    // A closed PO would not take the stock-in again, and the stock would be lost.
    const shut = pos.find((p) => !RECEIVING.has(String(p.status ?? "").toUpperCase()));
    if (shut) return fail(`Purchase order ${shut.poNo ?? shut.id} is ${shut.status}, so the stock could not be received again. Reopen it first.`);
  }
  const matched = await db
    .prepare(`SELECT 1 AS "x" FROM three_way_matches WHERE grnId = ? LIMIT 1`)
    .bind(grnId)
    .first();
  if (matched) return fail("This invoice's stock-in is matched in a three-way match. Unmatch it first, then change the unit.");

  // The re-post must receive every line the receipt held. A plan run on the
  // lines as they will be (receipt pointers cleared, PO quantities given back)
  // names any that would be skipped; those would leave their stock taken out.
  const onReceiptSet = new Set(onReceipt);
  const onReceiptIdx = new Set(rows.flatMap((r, i) => (onReceiptSet.has(r) ? [String(i)] : [])));
  const giveBack = giveBackFor(items, oldLines);
  const returned = new Map<string, number>();
  for (const g of giveBack) returned.set(g.poItemId, (returned.get(g.poItemId) ?? 0) + g.qty);
  const replan = rows.map((r, i) => ({ ...r, id: String(i), grnItemId: onReceiptSet.has(r) ? null : r.grnItemId }));
  const plan = await dryPlanPiAutoGrn(db, replan, returned);
  const blocked = plan.skipped.find((s) => onReceiptIdx.has(s.piLineId));
  if (blocked) {
    const why = WHY[blocked.reason] ?? blocked.reason;
    return fail(`${blocked.materialCode ?? "A line"} would not be posted to stock again (${why}), so the unit change is refused. Use the material's stock unit, or leave the unit as it was.`);
  }

  for (const r of onReceipt) r.grnItemId = null;
  const grnStatements: D1PreparedStatement[] = [
    ...buildGrnLotReversal(db, lots).statements,
    db.prepare("DELETE FROM cost_ledger WHERE refType = 'GRN' AND refId = ?").bind(grnId),
    ...(await buildPoReceivedDecrements(db, giveBack, grnId)).statements,
  ];
  for (const poId of poIds) grnStatements.push(...poStatusStatements(db, poId, true));
  // grn_items go with it (ON DELETE CASCADE), as on GRN delete.
  grnStatements.push(db.prepare("DELETE FROM grns WHERE id = ?").bind(grnId));
  return { ok: true, undo: grnStatements };
}
