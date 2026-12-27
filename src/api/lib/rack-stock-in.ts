// Boxes onto one rack. The public rack page (/r/<rack>) and the worker's Scan page
// both write here, so a box reads the same whichever way it came in: one warehouse
// row per box, named by the system's own records and never by the phone; a box that
// stood on another rack is moved; its rack is written on its Packing card or piece.
//
// Racks are read and written without a company, like everywhere else in the warehouse.
import { isPillow } from "../../lib/delivery-pipeline";
import { RACK_STOCK_IN_MAX } from "../../lib/rack-stock-in-limit";
import { todayYmdMY } from "../../lib/utils";
import { archiveUnionSource } from "./archive-union";
import { packingPieceIdentity } from "./packing-piece-identity";
import { ensurePiecePicsRackingColumn, rackCartonRiders, rackStatusStatement } from "./packing-rack-write";
import { PO_COLS, type PoRow } from "./sticker-resolve";
import { marks, tuples } from "./sql-values";
import { freshAll } from "./worker-penalties";

/** One scanned box as the phone sends it. Without an order it is a loose item. */
export type ScannedBox = {
  productionOrderId?: string | null;
  jobCardId?: string | null;
  pieceNo?: number | null;
  totalPieces?: number | null;
  /** Kept for a loose item only, which has no record. */
  description?: string | null;
  productName?: string | null;
  productCode?: string | null;
  qty?: number | null;
};

type Box = {
  poId: string | null;
  cardId: string | null;
  pieceNo: number | null;
  totalPieces: number | null;
  name: string;
  /** What the worker's Scan page wrote until 2026-12-27: the product, no notes. */
  oldName: string;
  code: string;
  notes: string;
  pillow: boolean;
};

export type StockInResult =
  | { ok: true; count: number }
  /** `gone` = the places of these boxes in the request. */
  | { ok: false; code?: "BOX_GONE"; gone?: number[]; error: string };

const whole = (n: unknown, least: number): number | null =>
  typeof n === "number" && Number.isFinite(n) && n >= least ? Math.floor(n) : null;

/** One entry per physical box: an older page sends a count for boxes with one name. */
function oneByOne(items: ScannedBox[]): ScannedBox[] {
  return items.flatMap((item) => Array.from({ length: Math.min(whole(item.qty, 1) ?? 1, RACK_STOCK_IN_MAX + 1) }, () => item));
}

/** The boxes with the names of the system's records; `gone` = those no longer in it. */
async function named(db: D1Database, items: ScannedBox[]): Promise<{ boxes: Box[]; gone: ScannedBox[] }> {
  const poIds = [...new Set(items.flatMap((x) => x.productionOrderId || []))];
  const cardIds = [...new Set(items.flatMap((x) => (x.productionOrderId && x.jobCardId) || []))];
  const orders = new Map<string, PoRow>();
  const cards = new Map<string, { productionOrderId: string | null; wipLabel: string | null }>();
  if (poIds.length > 0) {
    const source = (await archiveUnionSource(db, "production_orders", "production_orders_archive")) ?? "production_orders";
    const rows = await freshAll<PoRow>(db, db.prepare(`SELECT ${PO_COLS} FROM ${source} po WHERE po.id IN (${marks(poIds)})`).bind(...poIds));
    for (const row of rows) orders.set(row.id, row);
  }
  if (cardIds.length > 0) {
    const source = (await archiveUnionSource(db, "job_cards", "job_cards_archive", { replacedCards: true })) ?? "job_cards";
    const rows = await freshAll<{ id: string; productionOrderId: string | null; wipLabel: string | null }>(
      db,
      db
        .prepare(`SELECT jc.id AS id, jc.productionOrderId AS productionOrderId, jc.wipLabel AS wipLabel FROM ${source} jc WHERE jc.id IN (${marks(cardIds)})`)
        .bind(...cardIds),
    );
    for (const row of rows) cards.set(row.id, row);
  }

  const boxes: Box[] = [];
  const gone: ScannedBox[] = [];
  for (const item of items) {
    const code = String(item.productCode ?? "").slice(0, 100);
    if (!item.productionOrderId) {
      const name = String(item.description || item.productName || "").trim().slice(0, 200);
      boxes.push({ poId: null, cardId: null, pieceNo: null, totalPieces: null, name, oldName: "", code, notes: "", pillow: false });
      continue;
    }
    const po = orders.get(item.productionOrderId);
    const card = item.jobCardId ? cards.get(item.jobCardId) : undefined;
    if (!po || (item.jobCardId && card?.productionOrderId !== po.id)) {
      gone.push(item);
      continue;
    }
    const totalPieces = whole(item.totalPieces, 2);
    const pieceNo = totalPieces ? whole(item.pieceNo, 1) : null;
    const { description, notes } = packingPieceIdentity({
      ...po,
      wipLabel: card?.wipLabel,
      salesOrderNo: (po.salesOrderNo || "").trim() || null,
      pieceNo,
      totalPieces,
    });
    const oldName = po.productName || po.productCode || "";
    boxes.push({ poId: po.id, cardId: item.jobCardId || null, pieceNo, totalPieces, name: description, oldName, code: "", notes, pillow: isPillow(po) });
  }
  return { boxes, gone };
}

const keyOf = (box: Box): string => JSON.stringify([box.poId, box.name, box.notes]);

type Standing = { id: number; rackLocationId: string };
type Places = {
  /** Every row of the box: one, or more when two phones once saved it together. */
  rows: Map<string, Standing[]>;
  /** Rows as the Scan page wrote them before, and how many of these boxes each stands for. */
  old: (Standing & { qty: number; taken: number })[];
};

/**
 * Where the boxes stand now, by name, notes and order. Two equal beds of one sales
 * order share name and notes; only the order tells them apart. A row without an
 * order, or of an order that is gone (made again, archived), still counts.
 */
async function standingRows(db: D1Database, boxes: Map<string, Box>): Promise<Places> {
  const wanted = [...boxes].map(([key, box]) => [key, box.name, box.notes, box.poId]);
  if (wanted.length === 0) return { rows: new Map(), old: [] };
  const poIds = [...new Set([...boxes.values()].flatMap((box) => box.poId || []))];
  const before = await freshAll<Standing & { poId: string; name: string; qty: number | null }>(
    db,
    db
      .prepare(
        `SELECT id AS "id", rackLocationId AS "rackLocationId", productionOrderId AS "poId", productName AS "name", qty AS "qty"
           FROM rack_items WHERE notes = '' AND productionOrderId IN (${marks(poIds)}) ORDER BY id`,
      )
      .bind(...poIds),
  );
  const rows = await freshAll<Standing & { boxKey: string; own: number }>(
    db,
    db
      .prepare(
        `SELECT r.id AS "id", r.rackLocationId AS "rackLocationId", v.column1 AS "boxKey",
                CASE WHEN r.productionOrderId = v.column4 THEN 1 ELSE 0 END AS "own"
           FROM rack_items r
           JOIN (VALUES ${tuples(wanted)}) AS v ON r.productName = v.column2 AND r.notes = v.column3
           LEFT JOIN production_orders po ON po.id = r.productionOrderId
          WHERE r.productionOrderId = v.column4 OR po.id IS NULL
          ORDER BY r.id`,
      )
      .bind(...wanted.flat()),
  );
  // All its own rows, else the newest one; no row stands for two boxes.
  const found = new Map<string, Standing[]>();
  const taken = new Set<number>();
  for (const own of [1, 0]) {
    for (const row of rows.filter((r) => Number(r.own) === own).reverse()) {
      const id = Number(row.id);
      const mine = found.get(row.boxKey) ?? [];
      if (taken.has(id) || (own === 0 && mine.length > 0)) continue;
      found.set(row.boxKey, [...mine, { id, rackLocationId: row.rackLocationId }]);
      taken.add(id);
    }
  }
  // Else a row of the page before. It counted the boxes of one order in one row.
  const old = before
    .map((r) => ({ id: Number(r.id), rackLocationId: r.rackLocationId, poId: r.poId, name: r.name, qty: Number(r.qty) || 1, taken: 0 }))
    .filter((r) => !taken.has(r.id));
  for (const [key, box] of boxes) {
    if (found.has(key)) continue;
    const row = old.findLast((r) => r.poId === box.poId && r.name === box.oldName && r.taken < r.qty);
    if (row) row.taken++;
  }
  return { rows: found, old: old.filter((r) => r.taken > 0) };
}

/** The rack on each box's Packing card, or on its piece when the card has several. */
function rackOnCards(db: D1Database, rackLabel: string, boxes: Box[]): D1PreparedStatement[] {
  const pieces = boxes.filter((b) => b.cardId && b.pieceNo);
  const cards = [...new Set(boxes.flatMap((b) => (b.cardId && !b.pieceNo ? b.cardId : [])))];
  const byName = boxes.filter((b) => b.poId && !b.cardId && b.name);
  const out: D1PreparedStatement[] = [];
  if (pieces.length > 0) {
    out.push(
      db
        .prepare(`UPDATE piece_pics SET racking_number = ? WHERE ${pieces.map(() => "(jobCardId = ? AND pieceNo = ?)").join(" OR ")}`)
        .bind(rackLabel, ...pieces.flatMap((b) => [b.cardId, b.pieceNo])),
    );
    // One column cannot hold two racks: the card keeps its own, but the Packing
    // sheet must see that it changed.
    const ids = [...new Set(pieces.map((b) => b.cardId))];
    out.push(db.prepare(`UPDATE job_cards SET updated_at = NOW() WHERE id IN (${marks(ids)})`).bind(...ids));
  }
  if (cards.length > 0) {
    out.push(
      db.prepare(`UPDATE job_cards SET rackingNumber = ?, updated_at = NOW() WHERE id IN (${marks(cards)})`).bind(rackLabel, ...cards),
    );
  }
  if (byName.length > 0) {
    out.push(
      db
        .prepare(
          `UPDATE job_cards SET rackingNumber = ?, updated_at = NOW()
            WHERE ${byName.map(() => "(productionOrderId = ? AND wipLabel = ?)").join(" OR ")}`,
        )
        .bind(rackLabel, ...byName.flatMap((b) => [b.poId, b.name])),
    );
  }
  return out;
}

/**
 * Puts the scanned boxes on the rack, all or none. A box that already stands there
 * is not written again, so a second tap after a lost answer adds nothing twice.
 * `performedBy` is the signed-in person.
 */
export async function stockInToRack(
  db: D1Database,
  rack: { id: string; rack: string | null },
  scanned: ScannedBox[],
  performedBy: string,
): Promise<StockInResult> {
  const items = oneByOne(scanned);
  if (items.length > RACK_STOCK_IN_MAX) {
    return { ok: false, error: `Too many items at once. Stock in up to ${RACK_STOCK_IN_MAX}, then scan the rest.` };
  }
  const { boxes, gone } = await named(db, items);
  if (gone.length > 0) {
    const places = [...new Set(gone.map((item) => scanned.indexOf(item)))];
    return { ok: false, code: "BOX_GONE", gone: places, error: "One of these items is no longer in the system. Remove it, scan it again, then stock in." };
  }

  const known = new Map(boxes.filter((b) => b.poId).map((b) => [keyOf(b), b]));
  const standing = await standingRows(db, known);
  /** The row that stays: the box stands here already. */
  const here = (key: string) => standing.rows.get(key)?.find((row) => row.rackLocationId === rack.id);
  const coming = [...[...known].filter(([key]) => !here(key)).map(([, box]) => box), ...boxes.filter((b) => !b.poId)];
  const leaving = [
    ...[...standing.rows].flatMap(([key, rows]) => rows.filter((row) => row !== here(key))),
    ...standing.old.filter((row) => row.taken === row.qty),
  ];
  const fewer = standing.old.filter((row) => row.taken < row.qty);

  const today = todayYmdMY();
  const now = new Date().toISOString();
  // The movement keeps the rack as people know it, not its id.
  const rackLabel = rack.rack ?? "";
  const writes: D1PreparedStatement[] = [];
  if (leaving.length > 0) {
    writes.push(db.prepare(`DELETE FROM rack_items WHERE id IN (${marks(leaving)})`).bind(...leaving.map((row) => row.id)));
  }
  for (const row of fewer) writes.push(db.prepare("UPDATE rack_items SET qty = qty - ? WHERE id = ?").bind(row.taken, row.id));
  if (coming.length > 0) {
    // rack_items.id is filled by the database. No order is stored as NULL, never "".
    const rows = coming.map((b) => [rack.id, b.poId, b.code, b.name, "", "", 1, today, b.notes]);
    writes.push(
      db
        .prepare(
          `INSERT INTO rack_items (rackLocationId, productionOrderId, productCode, productName,
             sizeLabel, customerName, qty, stockedInDate, notes) VALUES ${tuples(rows)}`,
        )
        .bind(...rows.flat()),
    );
    const moves = coming.map((b) => [
      `sm-${crypto.randomUUID().slice(0, 8)}`, "STOCK_IN", rack.id, rackLabel || rack.id, b.poId, b.code, b.name, 1, "Bulk stock-in (scan)", performedBy, now,
    ]);
    writes.push(
      db
        .prepare(
          `INSERT INTO stock_movements (id, type, rackLocationId, rackLabel, productionOrderId,
             productCode, productName, quantity, reason, performedBy, created_at) VALUES ${tuples(moves)}`,
        )
        .bind(...moves.flat()),
    );
  }
  if (rackLabel) {
    if (boxes.some((b) => b.cardId && b.pieceNo)) await ensurePiecePicsRackingColumn(db);
    writes.push(...rackOnCards(db, rackLabel, boxes));
  }
  writes.push(rackStatusStatement(db, [...new Set([rack.id, ...leaving.map((row) => row.rackLocationId)])]));
  await db.batch(writes);

  // The order's other pillows ride in the same carton (owner 2026-11-20).
  if (rackLabel) {
    const cartons = new Set(boxes.flatMap((b) => (b.pillow && b.cardId) || []));
    for (const cardId of cartons) await rackCartonRiders(db, cardId, rackLabel);
  }
  return { ok: true, count: boxes.length };
}
