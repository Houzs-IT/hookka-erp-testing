// ---------------------------------------------------------------------------
// packing-rack-write.ts — THE single source of truth for setting/clearing the
// warehouse rack number on a PACKING job card.
//
// Both the worker portal (POST /api/worker/packing-rack) and the PUBLIC
// packing-sticker scan (POST /api/public/rack-write/:token/rack) call this so
// the two paths can NEVER drift. Mirrors the office dashboard rack dropdown
// (PATCH /api/production-orders/:id { jobCardId, rackingNumber }) exactly:
//
//   • the card must exist (NOT_FOUND) and be a PACKING card (NOT_PACKING) —
//     "Rack number applies to Packing cards only.";
//   • the rack value is validated against the warehouse catalog
//     (rack_locations.rack) — REJECT, don't normalize (UNKNOWN_RACK);
//   • an empty string CLEARS the rack;
//   • on success: UPDATE job_cards.rackingNumber, then mirror onto the PO
//     (production_orders.rackingNumber + updated_at) so the Packing sheet,
//     packing list, and DO read the new rack.
//
// rackingNumber is the EXISTING camelCase column (established rename-map / dual-
// key history) — it is mirrored onto production_orders.rackingNumber, same as
// the office path. No NEW column here.
// ---------------------------------------------------------------------------

import { isPillow } from "../../lib/delivery-pipeline";
import { packingPieceIdentity } from "./packing-piece-identity";
import { todayYmdMY } from "../../lib/utils";
import { GOODS_STILL_HERE } from "./goods-left";
import { halves } from "./halves";
import { canTryAgain } from "./saved-whole";
import { freshAll } from "./worker-penalties";
import { marks, tuples } from "./sql-values";

// Runtime self-apply for the per-PIECE rack column (mig 0192). A migration file
// is INERT on prod (deploys do NOT replay migrations-postgres/*.sql) — the
// column reaches prod via this ADD COLUMN IF NOT EXISTS. ensurePiecePicsForJc
// (production-orders.ts) also self-applies it; this is the safety net for the
// public/worker rack-write path, which may not have gone through that helper.
// Memoised so the DDL runs at most once per worker isolate.
let piecePicsRackingColumnEnsured = false;
// Exported so the /r/ rack-scan stock-in (public-rack-qr.ts) self-applies the
// SAME per-piece rack column via this ONE memoised DDL — no second copy to drift.
export async function ensurePiecePicsRackingColumn(db: D1Database): Promise<void> {
  if (piecePicsRackingColumnEnsured) return;

  try {
    await db
      .prepare(
        "ALTER TABLE piece_pics ADD COLUMN IF NOT EXISTS racking_number TEXT",
      )
      .run();
  } catch {
    // ignore — column may already exist or DDL transiently rejected
  }
  piecePicsRackingColumnEnsured = true;
}

/**
 * The warehouse row of one box, bound as (name, notes, order, order). Two equal
 * beds of one sales order share name and notes: only the order tells them apart
 * (BUG-2026-12-27-170452). A row without an order, or of an order that is gone (made again,
 * archived), still counts as this box.
 */
export const ROW_OF_BOX = `productName = ? AND notes = ?
   AND (productionOrderId = ? OR productionOrderId IS NULL OR productionOrderId = ''
        OR NOT EXISTS (SELECT 1 FROM production_orders own WHERE own.id = rack_items.productionOrderId))
 ORDER BY CASE WHEN productionOrderId = ? THEN 0 ELSE 1 END, id DESC LIMIT 1`;

export type PackingRackWriteResult =
  // perPiece: the rack went onto ONE piece's row, not the card.
  | { ok: true; jobCardId: string; rackingNumber: string; perPiece: boolean }
  | {
      ok: false;
      code: "BAD_INPUT" | "NOT_FOUND" | "NOT_PACKING" | "UNKNOWN_RACK";
      error: string;
    };

// Validate + write the rack number for ONE PACKING job card. The caller has
// already established trust (worker token, or an unguessable per-card qr_token)
// and resolved the jobCardId; this helper owns the validation + the writes so
// neither path can skip a guard. `rackingNumber` may be "" to clear.
//
// `pieceNo` (optional, mig 0192) targets ONE physical piece of a multi-piece WIP:
// a DIVAN of 2 pieces can put piece 1 on Rack A and piece 2 on Rack B. When a
// pieceNo is supplied AND the WIP has more than one piece, the rack is written
// to that piece's piece_pics.racking_number row (NOT the card-level
// job_cards.rackingNumber) and the warehouse occupancy mirror keys a rack_items
// row PER PIECE (piece-distinct identity). When pieceNo is omitted / 0, or the
// WIP is genuinely a single piece, behavior is EXACTLY the legacy card-level
// path — old single-piece stickers and the office dropdown are unaffected.
// Pillow carton (owner 2026-11-20): all of an order's pillows sit in ONE box,
// so racking that box's card racks the order's other pillow PACKING cards too
// (card-level). The extra cards go through the single-card writer, so they
// never fan out again.
export async function applyPackingRack(
  db: D1Database,
  jobCardId: string | null | undefined,
  rackingNumber: string | null | undefined,
  pieceNo?: number | null,
): Promise<PackingRackWriteResult> {
  const res = await applyPackingRackOne(db, jobCardId, rackingNumber, pieceNo);
  if (res.ok && jobCardId) await rackCartonRiders(db, jobCardId, rackingNumber ?? "");
  return res;
}

// The pillow carton's riders: the order's OTHER pillow PACKING cards that have
// no sticker of their own (no token). Racked card-level through the single-card
// writer, so it never fans out again. Shared by the item→rack scan
// (applyPackingRack) and the /r/ rack page's "scan items" stock-in (owner
// 2026-11-20: 「要显示」). No-op for anything that is not a pillow.
export async function rackCartonRiders(
  db: D1Database,
  jobCardId: string,
  rackingNumber: string,
): Promise<void> {
  try {
    const po = await db
      .prepare(
        `SELECT po.id AS "id", po.salesOrderId AS "salesOrderId", po.consignmentOrderId AS "consignmentOrderId",
                po.productName AS "productName", po.productCode AS "productCode"
           FROM job_cards jc JOIN production_orders po ON po.id = jc.productionOrderId
          WHERE jc.id = ?`,
      )
      .bind(jobCardId)
      .first<{ id: string; salesOrderId: string | null; consignmentOrderId: string | null; productName: string | null; productCode: string | null }>();
    if (!po || !isPillow(po)) return;
    const orderCol = po.salesOrderId ? "salesOrderId" : po.consignmentOrderId ? "consignmentOrderId" : null;
    const orderId = po.salesOrderId || po.consignmentOrderId;
    if (!orderCol || !orderId) return;
    const sibs = await db
      .prepare(
        `SELECT jc.id AS "cardId", po.productName AS "productName", po.productCode AS "productCode"
           FROM production_orders po
           JOIN job_cards jc ON jc.productionOrderId = po.id AND jc.departmentCode = 'PACKING'
          WHERE po.${orderCol} = ? AND po.id <> ? AND po.status <> 'CANCELLED'
            -- A pillow with its OWN printed sticker (token minted) is racked on
            -- its own scan; only the carton's riders follow (owner 2026-11-20).
            AND (jc.qr_token IS NULL OR jc.qr_token = '')`,
      )
      .bind(orderId, po.id)
      .all<{ cardId: string; productName: string | null; productCode: string | null }>();
    for (const s of (sibs.results ?? []).filter((x) => isPillow(x))) {
      await applyPackingRackOne(db, s.cardId, rackingNumber, null);
    }
  } catch (e) {
    console.warn("[rackCartonRiders] pillow carton fan-out skipped", e);
  }
}

/**
 * The warehouse ledger's line for one change made by scanning a packing
 * sticker: who, which piece, and which rack it left or went to. No change, no line.
 */
export async function recordRackChange(
  db: D1Database,
  change: {
    productionOrderId: string | null;
    productCode: string | null;
    description: string;
    from: string;
    to: string;
    performedBy: string;
  },
): Promise<void> {
  const { from, to } = change;
  if (from === to) return;
  const rack = to || from;
  const loc = await db
    .prepare("SELECT id FROM rack_locations WHERE rack = ? ORDER BY position LIMIT 1")
    .bind(rack)
    .first<{ id: string }>();
  await db
    .prepare(
      `INSERT INTO stock_movements (id, type, rackLocationId, rackLabel,
         productionOrderId, productCode, productName, quantity, reason,
         performedBy, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      `sm-${crypto.randomUUID().slice(0, 8)}`,
      !to ? "STOCK_OUT" : from ? "TRANSFER" : "STOCK_IN",
      loc?.id ?? null,
      rack,
      change.productionOrderId,
      change.productCode ?? "",
      change.description,
      1,
      from && to ? `Sticker scan: from ${from}` : "Sticker scan",
      change.performedBy,
      new Date().toISOString(),
    )
    .run();
}

/** Same rule as the DO dispatch: an emptied rack turns EMPTY / RESERVED again. */
export function rackStatusStatement(db: D1Database, rackIds: string[]): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE rack_locations SET status = CASE
         WHEN reserved = 1 THEN 'RESERVED'
         WHEN (EXISTS(SELECT 1 FROM rack_items WHERE rackLocationId = rack_locations.id)
               OR productCode IS NOT NULL) THEN 'OCCUPIED'
         ELSE 'EMPTY' END
       WHERE id IN (${marks(rackIds)})`,
    )
    .bind(...rackIds);
}

type UnrackedCard = {
  cardId: string;
  orderId: string;
  wipLabel: string | null;
  poNo: string | null;
  productName: string | null;
  productCode: string | null;
  sizeLabel: string | null;
  salesOrderNo: string | null;
  salesOrderId: string | null;
  consignmentOrderId: string | null;
};

const UNRACKED_CARDS = `
  SELECT jc.id AS "cardId", po.id AS "orderId", jc.wipLabel AS "wipLabel", po.poNo AS "poNo",
         po.productName AS "productName", po.productCode AS "productCode", po.sizeLabel AS "sizeLabel",
         po.salesOrderNo AS "salesOrderNo", po.salesOrderId AS "salesOrderId", po.consignmentOrderId AS "consignmentOrderId"
    FROM job_cards jc JOIN production_orders po ON po.id = jc.productionOrderId
   WHERE jc.departmentCode = 'PACKING' AND (jc.rackingNumber IS NULL OR jc.rackingNumber = '')`;

/**
 * Default packing → Floor (owner 2026-07-11): the PACKING cards of finished
 * orders that nobody racked go to the "Floor" staging location, so the goods
 * show in the warehouse straight away; the operator picks the real rack later.
 * A pillow takes the order's sticker-less pillows along, as rackCartonRiders does.
 *
 * An order can be finished after its goods went out (a step scanned late). Those
 * goods are not on the Floor, and no delivery would ever take them off it.
 *
 * Only blank cards are touched, so a rack picked by hand stays. A warehouse row the
 * database refuses must never block the completion; what could work a moment later is
 * thrown, and the whole completion is done again.
 */
export async function rackPackingCardsOnFloor(db: D1Database, poIds: string[]): Promise<void> {
  if (poIds.length === 0) return;
  try {
    await rackOnFloor(db, poIds);
  } catch (err) {
    if (canTryAgain(err)) throw err;
    if (poIds.length === 1) {
      console.warn("[rackPackingCardsOnFloor] skipped for order", poIds[0], err);
      return;
    }
    for (const half of halves(poIds)) await rackPackingCardsOnFloor(db, half);
  }
}

/** ROW_OF_BOX for many boxes: warehouse row `r` against box `v` = (card, name, notes, order). */
const rowOfThisBox = `r.productName = v.column2 AND r.notes = v.column3
   AND (r.productionOrderId = v.column4 OR r.productionOrderId IS NULL OR r.productionOrderId = ''
        OR NOT EXISTS (SELECT 1 FROM production_orders own WHERE own.id = r.productionOrderId))`;

async function rackOnFloor(db: D1Database, poIds: string[]): Promise<void> {
  const floor = await db
    .prepare("SELECT id, rack FROM rack_locations WHERE LOWER(rack) = 'floor' ORDER BY position LIMIT 1")
    .first<{ id: string; rack: string }>();
  if (!floor) return;
  const own = await freshAll<UnrackedCard>(
    db,
    db.prepare(`${UNRACKED_CARDS} AND po.id IN (${marks(poIds)}) AND ${GOODS_STILL_HERE} ORDER BY jc.id`).bind(...poIds),
  );
  if (own.length === 0) return;
  const cards = new Map([...own, ...(await unrackedRiders(db, own))].map((card) => [card.cardId, card]));
  const cardIds = [...cards.keys()];
  // One warehouse row per box: [card, name, notes, order]. As in ROW_OF_BOX only the
  // order tells two equal beds apart: the first keeps its rack when the second is packed.
  const pieces = new Map<string, string[]>();
  for (const card of cards.values()) {
    const { description, notes } = packingPieceIdentity(card);
    const key = JSON.stringify([description, notes, card.orderId]);
    if (!pieces.has(key)) pieces.set(key, [card.cardId, description, notes, card.orderId]);
  }
  const boxes = [...pieces.values()];
  const standing = await freshAll<{ id: number; rackLocationId: string; cardId: string }>(
    db,
    db
      .prepare(
        `SELECT r.id AS "id", r.rackLocationId AS "rackLocationId", v.column1 AS "cardId"
           FROM rack_items r JOIN (VALUES ${tuples(boxes)}) AS v ON ${rowOfThisBox}
          ORDER BY CASE WHEN r.productionOrderId = v.column4 THEN 1 ELSE 0 END, r.id`,
      )
      .bind(...boxes.flat()),
  );
  // The newest row of its own order is where a box stands now.
  const moving = [...new Map(standing.map((item) => [item.cardId, item])).values()].filter(
    (item) => item.rackLocationId !== floor.id,
  );
  const leaving = moving.map((item) => [String(item.id), item.cardId]);

  await db.batch([
    db
      .prepare(
        `UPDATE job_cards SET rackingNumber = ?
          WHERE id IN (${marks(cardIds)}) AND (rackingNumber IS NULL OR rackingNumber = '')`,
      )
      .bind(floor.rack, ...cardIds),
    // From here on only cards that are on the Floor: a rack picked by hand since
    // the read above keeps its card, its order and its warehouse row.
    db
      .prepare(
        `UPDATE production_orders SET rackingNumber = ?, updated_at = ?
          WHERE id IN (SELECT jc.productionOrderId FROM job_cards jc WHERE jc.id IN (${marks(cardIds)}) AND jc.rackingNumber = ?)`,
      )
      .bind(floor.rack, new Date().toISOString(), ...cardIds, floor.rack),
    ...(leaving.length === 0
      ? []
      : [
          db
            .prepare(
              `DELETE FROM rack_items WHERE id IN (
                 SELECT CAST(v.column1 AS BIGINT) FROM (VALUES ${tuples(leaving)}) AS v
                   JOIN job_cards jc ON jc.id = v.column2 AND jc.rackingNumber = ?)`,
            )
            .bind(...leaving.flat(), floor.rack),
        ]),
    db
      .prepare(
        `INSERT INTO rack_items (rackLocationId, productionOrderId, productCode, productName,
           sizeLabel, customerName, qty, stockedInDate, notes)
         SELECT ?, jc.productionOrderId, '', v.column2, '', '', 1, ?, v.column3
           FROM (VALUES ${tuples(boxes)}) AS v
           JOIN job_cards jc ON jc.id = v.column1 AND jc.rackingNumber = ?
          WHERE NOT EXISTS (SELECT 1 FROM rack_items r
                             WHERE ${rowOfThisBox} AND r.rackLocationId = ?)`,
      )
      .bind(floor.id, todayYmdMY(), ...boxes.flat(), floor.rack, floor.id),
    rackStatusStatement(db, [...new Set([floor.id, ...moving.map((item) => item.rackLocationId)])]),
  ]);
}

/** The sticker-less, unracked pillows of the same SO / CO as these pillows. */
async function unrackedRiders(db: D1Database, cards: UnrackedCard[]): Promise<UnrackedCard[]> {
  const pillows = cards.filter(isPillow);
  const soIds = pillows.flatMap((po) => po.salesOrderId || []);
  const coIds = pillows.flatMap((po) => (po.salesOrderId ? [] : po.consignmentOrderId || []));
  const parents = [
    ...(soIds.length > 0 ? [`po.salesOrderId IN (${marks(soIds)})`] : []),
    ...(coIds.length > 0 ? [`po.consignmentOrderId IN (${marks(coIds)})`] : []),
  ];
  if (parents.length === 0) return [];
  const siblings = await freshAll<UnrackedCard>(
    db,
    db
      .prepare(
        `${UNRACKED_CARDS} AND po.status <> 'CANCELLED' AND (jc.qr_token IS NULL OR jc.qr_token = '')
           AND (${parents.join(" OR ")}) ORDER BY jc.id`,
      )
      .bind(...soIds, ...coIds),
  );
  return siblings.filter(isPillow);
}

async function applyPackingRackOne(
  db: D1Database,
  jobCardId: string | null | undefined,
  rackingNumber: string | null | undefined,
  pieceNo?: number | null,
): Promise<PackingRackWriteResult> {
  if (!jobCardId || rackingNumber == null) {
    return {
      ok: false,
      code: "BAD_INPUT",
      error: "jobCardId and rackingNumber are required",
    };
  }
  // Widened lookup (JOIN the PO) so the occupancy mirror below can build the
  // SAME piece identity the /r/ rack-scan uses (description + SO). The occupancy
  // fields are optional so the archive fallback's 3-column shape still assigns.
  let jc = await db
    .prepare(
      `SELECT jc.id AS id, jc.productionOrderId AS productionOrderId,
              jc.departmentCode AS departmentCode, jc.wipLabel AS wipLabel,
              po.productName AS productName, po.productCode AS productCode,
              po.sizeLabel AS sizeLabel, po.salesOrderNo AS salesOrderNo,
              po.poNo AS poNo
         FROM job_cards jc
         LEFT JOIN production_orders po ON po.id = jc.productionOrderId
        WHERE jc.id = ?`,
    )
    .bind(jobCardId)
    .first<{
      id: string;
      productionOrderId: string;
      departmentCode: string | null;
      wipLabel?: string | null;
      productName?: string | null;
      productCode?: string | null;
      sizeLabel?: string | null;
      salesOrderNo?: string | null;
      poNo?: string | null;
    }>();
  // Only the hot JOIN carries the PO fields needed for the occupancy mirror;
  // an archived card (fallback below) skips occupancy (a completed/archived PO
  // is past packing).
  const fromHotJoin = !!jc;
  // FIX 1 — archive fallback for the guard lookup. An archived card (PO
  // completed → moved to job_cards_archive) is absent from the hot table, so the
  // hot SELECT misses and we'd 404 before the validated write. Look it up in the
  // archive so the PACKING / UNKNOWN_RACK guards still apply and the rack can
  // still be set. Best-effort (the archive table always exists in prod; tolerate
  // its absence in any stripped environment).
  if (!jc) {
    try {
      jc = await db
        .prepare(
          "SELECT id, productionOrderId, departmentCode FROM job_cards_archive WHERE id = ?",
        )
        .bind(jobCardId)
        .first<{
          id: string;
          productionOrderId: string;
          departmentCode: string | null;
        }>();
    } catch (e) {
      console.warn("[applyPackingRack] archive lookup skipped", e);
    }
  }
  if (!jc) {
    return { ok: false, code: "NOT_FOUND", error: "Job card not found" };
  }
  if ((jc.departmentCode || "").toUpperCase() !== "PACKING") {
    return {
      ok: false,
      code: "NOT_PACKING",
      error: "Rack number applies to Packing cards only.",
    };
  }
  const rack = String(rackingNumber).trim();
  // Reject anything not in the warehouse rack catalog (the dashboard dropdown
  // constrains this; the endpoints must too). Empty string clears the rack.
  if (rack) {
    const slot = await db
      .prepare("SELECT rack FROM rack_locations WHERE rack = ? LIMIT 1")
      .bind(rack)
      .first<{ rack: string }>();
    if (!slot) {
      return {
        ok: false,
        code: "UNKNOWN_RACK",
        error: `Rack "${rack}" is not a known warehouse location.`,
      };
    }
  }
  const nowIso = new Date().toISOString();

  // ---- Per-PIECE mode resolution (mig 0192) -------------------------------
  // A pieceNo only "wins" when the WIP genuinely has more than one physical
  // piece (a single-piece card is always card-level — keeps the legacy path).
  // We count piece_pics rows for this card; a 1-row / 0-row / unreadable count
  // falls back to card-level (back-compat, never throws the write).
  let totalPieces = 1;
  let perPiece = false;
  const wantPiece = pieceNo != null && pieceNo > 0;
  if (wantPiece && fromHotJoin) {
    try {
      const cnt = await db
        .prepare("SELECT COUNT(*) AS n FROM piece_pics WHERE jobCardId = ?")
        .bind(jobCardId)
        .first<{ n: number }>();
      totalPieces = Math.max(1, Number(cnt?.n ?? 0));
      // Confirm the targeted piece row exists before committing to per-piece.
      if (totalPieces > 1) {
        const pieceRow = await db
          .prepare(
            "SELECT id FROM piece_pics WHERE jobCardId = ? AND pieceNo = ? LIMIT 1",
          )
          .bind(jobCardId, pieceNo)
          .first<{ id: number }>();
        perPiece = !!pieceRow;
      }
    } catch (e) {
      console.warn("[applyPackingRack] piece-count lookup skipped", e);
      perPiece = false;
    }
  }

  if (perPiece) {
    // PER-PIECE write — set/clear THIS piece's rack on piece_pics; the card-level
    // job_cards.rackingNumber + PO mirror are deliberately left untouched so a
    // sibling piece's rack (and the card-level legacy value) are not clobbered.
    await ensurePiecePicsRackingColumn(db);
    await db
      .prepare(
        "UPDATE piece_pics SET racking_number = ? WHERE jobCardId = ? AND pieceNo = ?",
      )
      .bind(rack || null, jobCardId, pieceNo)
      .run();
    // Warehouse occupancy mirror — piece-distinct identity (notes carry the
    // piece marker) so two pieces of one WIP get two DISTINCT rack_items rows.
    if (jc) {
      try {
        const { description, notes } = packingPieceIdentity({
          ...jc,
          pieceNo,
          totalPieces,
        });
        const curRow = await db
          .prepare(
            `SELECT id, rackLocationId FROM rack_items WHERE ${ROW_OF_BOX}`,
          )
          .bind(description, notes, jc.productionOrderId, jc.productionOrderId)
          .first<{ id: number; rackLocationId: string }>();
        const stmts: D1PreparedStatement[] = [];
        const affected = new Set<string>();
        if (!rack) {
          if (curRow) {
            stmts.push(
              db.prepare("DELETE FROM rack_items WHERE id = ?").bind(curRow.id),
            );
            affected.add(curRow.rackLocationId);
          }
        } else {
          const loc = await db
            .prepare(
              "SELECT id FROM rack_locations WHERE rack = ? ORDER BY position LIMIT 1",
            )
            .bind(rack)
            .first<{ id: string }>();
          if (loc && !(curRow && curRow.rackLocationId === loc.id)) {
            if (curRow) {
              stmts.push(
                db
                  .prepare("DELETE FROM rack_items WHERE id = ?")
                  .bind(curRow.id),
              );
              affected.add(curRow.rackLocationId);
            }
            const today = todayYmdMY();
            stmts.push(
              db
                .prepare(
                  `INSERT INTO rack_items (rackLocationId, productionOrderId,
                     productCode, productName, sizeLabel, customerName, qty,
                     stockedInDate, notes)
                   VALUES (?, ?, '', ?, '', '', 1, ?, ?)`,
                )
                .bind(loc.id, jc.productionOrderId, description, today, notes),
            );
            affected.add(loc.id);
          }
        }
        if (affected.size > 0) stmts.push(rackStatusStatement(db, [...affected]));
        if (stmts.length > 0) await db.batch(stmts);
      } catch (e) {
        console.warn("[applyPackingRack] per-piece occupancy mirror skipped", e);
      }
    }
    return { ok: true, jobCardId, rackingNumber: rack, perPiece: true };
  }

  const jcUpd = await db
    .prepare("UPDATE job_cards SET rackingNumber = ? WHERE id = ?")
    .bind(rack || null, jobCardId)
    .run();
  // FIX 1 — archive fallback. The card may have been moved to job_cards_archive
  // (its PO completed + archived) since the sticker was printed; the hot UPDATE
  // above then matches 0 rows. Mirror the write onto the archive sibling so an
  // archived card's rack can still be set/cleared. `rackingNumber` is the same
  // alias the hot write uses — the supabase-compat rewriter maps it to the real
  // stored column (`racking_number`) on the archive too (created via CREATE
  // TABLE … AS SELECT * from job_cards, so it carries that column). Best-effort:
  // wrapped so a missing/locked archive never breaks the hot path.
  const jcChanges =
    (jcUpd as unknown as { meta?: { changes?: number } }).meta?.changes ?? 0;
  if (jcChanges === 0) {
    try {
      await db
        .prepare("UPDATE job_cards_archive SET rackingNumber = ? WHERE id = ?")
        .bind(rack || null, jobCardId)
        .run();
    } catch (e) {
      console.warn("[applyPackingRack] archive rack write skipped", e);
    }
  }
  // Mirror onto the PO header (hot first; archive fallback when the PO was
  // archived too) so the Packing sheet / packing list / DO read the new rack.
  const poUpd = await db
    .prepare(
      "UPDATE production_orders SET rackingNumber = ?, updated_at = ? WHERE id = ?",
    )
    .bind(rack || null, nowIso, jc.productionOrderId)
    .run();
  const poChanges =
    (poUpd as unknown as { meta?: { changes?: number } }).meta?.changes ?? 0;
  if (poChanges === 0) {
    try {
      await db
        .prepare(
          "UPDATE production_orders_archive SET rackingNumber = ?, updated_at = ? WHERE id = ?",
        )
        .bind(rack || null, nowIso, jc.productionOrderId)
        .run();
    } catch (e) {
      console.warn("[applyPackingRack] archive PO rack write skipped", e);
    }
  }

  // ---- Warehouse occupancy mirror (best-effort) ---------------------------
  // Before this, assigning a rack only wrote the TEXT label (above) — the
  // Warehouse grid reads rack_items, so a packed piece never showed under its
  // rack (owner 2026-06-25: set Rack 9 → not in Warehouse). Mirror ONE
  // rack_items row per piece, EXACTLY like the /r/ rack-scan stock-in
  // (public-rack-qr.ts): identity = productName(=description) + notes(=SO …),
  // the SAME key currentRackOfPiece matches, so the office dropdown, the /p/
  // piece scan, and the rack scan all converge on ONE row (no duplicates).
  // SET inserts, re-assign MOVES (old row removed), "" CLEARS; status recomputes
  // on both racks via the DO-dispatch CASE. Hot-card only (archived = past
  // packing); wrapped so an occupancy hiccup never blocks the text write above.
  if (fromHotJoin && jc) {
    try {
      // ONE shared formula with the /r/ rack-scan resolve (public-rack-qr.ts)
      // so the office dropdown, /p/ scan, and rack scan converge on one row.
      const { description, notes } = packingPieceIdentity(jc);
      // The piece's current rack_items row, by the shared identity.
      const curRow = await db
        .prepare(
          `SELECT id, rackLocationId FROM rack_items WHERE ${ROW_OF_BOX}`,
        )
        .bind(description, notes, jc.productionOrderId, jc.productionOrderId)
        .first<{ id: number; rackLocationId: string }>();
      const stmts: D1PreparedStatement[] = [];
      const affected = new Set<string>();
      if (!rack) {
        // CLEAR — remove the piece from the warehouse.
        if (curRow) {
          stmts.push(
            db.prepare("DELETE FROM rack_items WHERE id = ?").bind(curRow.id),
          );
          affected.add(curRow.rackLocationId);
        }
      } else {
        // Resolve the rack LABEL → a rack_locations.id (deterministic slot).
        const loc = await db
          .prepare(
            "SELECT id FROM rack_locations WHERE rack = ? ORDER BY position LIMIT 1",
          )
          .bind(rack)
          .first<{ id: string }>();
        // Idempotent: already in this rack → leave it. Otherwise MOVE/SET.
        if (loc && !(curRow && curRow.rackLocationId === loc.id)) {
          if (curRow) {
            stmts.push(
              db.prepare("DELETE FROM rack_items WHERE id = ?").bind(curRow.id),
            );
            affected.add(curRow.rackLocationId);
          }
          const today = todayYmdMY();
          stmts.push(
            db
              .prepare(
                `INSERT INTO rack_items (rackLocationId, productionOrderId,
                   productCode, productName, sizeLabel, customerName, qty,
                   stockedInDate, notes)
                 VALUES (?, ?, '', ?, '', '', 1, ?, ?)`,
              )
              .bind(loc.id, jc.productionOrderId, description, today, notes),
          );
          affected.add(loc.id);
        }
      }
      // Recompute each affected rack's status (mirror the DO-dispatch CASE so
      // an emptied rack flips EMPTY/RESERVED and the new rack flips OCCUPIED).
      if (affected.size > 0) stmts.push(rackStatusStatement(db, [...affected]));
      if (stmts.length > 0) await db.batch(stmts);
    } catch (e) {
      console.warn("[applyPackingRack] occupancy mirror skipped", e);
    }
  }

  return { ok: true, jobCardId, rackingNumber: rack, perPiece: false };
}
