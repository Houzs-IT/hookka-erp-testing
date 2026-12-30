// ---------------------------------------------------------------------------
// fibre-with-packing: when the boxes of an order are packed, its Fibre is done.
//
// Owner 2026-12-27. Fibre holds nobody back (sequence-lock-scope), so it is often
// not scanned, and an order with its boxes packed and one Fibre card open never
// became COMPLETED: no goods in stock, no place on the Floor.
//
// The moment ALL Packing cards of a production order are finished, its open Fibre
// cards are finished too, on the day and at the moment of Packing, with NOBODY's
// name on them. Only Fibre: any other open step stays open. The Fibre worker who
// scans the sticker later puts their name on it (scan-complete reads
// `finishedWithPacking`); the date and the status stay as they are.
//
// Everything a finished card posts is posted here as for a date typed in the
// office without a name. Settling the ORDER (department, status, goods, sales
// order) is the caller's: each of them does it anyway for its own Packing card.
// ---------------------------------------------------------------------------
import {
  ensurePiecePicsForJc,
  type JobCardRow,
  type ProductionOrderRow,
} from "../routes/production-orders/_helpers";
import { todayYmdMY } from "../../lib/utils";
import { freshReads } from "./db-reads";
import { deadStockOrdersAmong } from "./dead-stock-marks";
import { lockCardsOf, materialOf, postFinishedCard, readyToFinishCards } from "./finish-scanned-card";
import { readCompletedAt } from "./job-card-completed-at";
import { diffJobCardEvents, JOB_CARD_EVENT_COLUMNS, jobCardEventRow } from "./job-card-events";
import { cardsStillOutside } from "./outsource-issue";
import { savedWhole, throwIfCanTryAgain, whenSaved } from "./saved-whole";
import { changed, readPiecePeople, withPeople } from "./scan-piece-claim";
import { marks } from "./sql-values";
import { DEFAULT_ORG_ID } from "./tenant";
import { filterJcsForCompletionGate } from "./wip-expected";
import { bumpWorkers } from "./worker-pack-version";
import { col, str } from "./work-order-tables";

/** Who the change log of the card names. */
const ACTOR = "System: finished with Packing";
/** In the event that finished the card: how `finishedWithPacking` knows it. */
const REASON = "WITH_PACKING";
/** Of the five-minute job. The next run goes on. */
const ORDERS_A_TIME = 5;

export type FibreDone = { po: ProductionOrderRow; card: JobCardRow };

const dept = (c: JobCardRow) => str(c.departmentCode).toUpperCase();
const isDone = (c: JobCardRow) => c.status === "COMPLETED" || c.status === "TRANSFERRED";
/** Not a BLOCKED one: QC sent that back, somebody has to work on it. */
const isOpen = (c: JobCardRow) => ["WAITING", "IN_PROGRESS", "PAUSED"].includes(c.status);

/** The finished Packing cards and the open Fibre cards of an order, or null when
 *  there is nothing to finish. A cancelled card counts for neither. */
function fibreToFinish(po: ProductionOrderRow, all: JobCardRow[]): { packing: JobCardRow[]; fibre: JobCardRow[] } | null {
  const cards = filterJcsForCompletionGate(po, all);
  const packing = cards.filter((c) => dept(c) === "PACKING" && c.status !== "CANCELLED");
  const fibre = cards.filter((c) => dept(c) === "FIBRE" && isOpen(c));
  return fibre.length > 0 && packing.length > 0 && packing.every(isDone) ? { packing, fibre } : null;
}

/**
 * Finishes the open Fibre cards of those orders whose Packing is all finished.
 * Answers the cards THIS call finished. Does not throw: the Packing scan or save
 * behind it is saved already, and the five-minute job tries again.
 *
 * `until`: no further order is begun after this moment (a large save in the office).
 * `strict`: throws what a second try can do (the phone tries again by itself).
 * `lookups`: a `memoReads` handle shared over many orders, for the parts lists.
 */
export async function finishFibreWithPacking(
  db: D1Database,
  poIds: string[],
  { until = Infinity, strict = false, lookups }: { until?: number; strict?: boolean; lookups?: D1Database } = {},
): Promise<FibreDone[]> {
  const done: FibreDone[] = [];
  if (poIds.length === 0) return done;
  try {
    const read = freshReads(db);
    // Most orders have no open Fibre: ask that first, it is one short question.
    const open = await read
      .prepare(
        `SELECT DISTINCT productionOrderId AS "poId" FROM job_cards
          WHERE productionOrderId IN (${marks(poIds)}) AND departmentCode = 'FIBRE' AND status IN ('WAITING', 'IN_PROGRESS', 'PAUSED')`,
      )
      .bind(...poIds)
      .all<{ poId: string }>();
    const ids = (open.results ?? []).map((r) => r.poId);
    if (ids.length === 0) return done;
    const [orders, cards] = await Promise.all([
      read
        .prepare(`SELECT * FROM production_orders WHERE id IN (${marks(ids)}) AND status NOT IN ('ON_HOLD', 'CANCELLED')`)
        .bind(...ids)
        .all<ProductionOrderRow>(),
      read.prepare(`SELECT * FROM job_cards WHERE productionOrderId IN (${marks(ids)})`).bind(...ids).all<JobCardRow>(),
    ]);
    const ofOrder = new Map<string, JobCardRow[]>();
    for (const c of cards.results ?? []) ofOrder.set(c.productionOrderId, [...(ofOrder.get(c.productionOrderId) ?? []), c]);
    const ready = (orders.results ?? []).flatMap((po) => {
      const found = fibreToFinish(po, ofOrder.get(po.id) ?? []);
      return found ? [{ po, ...found }] : [];
    });
    if (ready.length === 0) return done;
    const [dead, outside] = await Promise.all([
      deadStockOrdersAmong(db, ready.map((r) => r.po.id)),
      cardsStillOutside(read, ready.flatMap((r) => r.fibre.map((c) => c.id))),
    ]);
    await readyToFinishCards(db);
    for (const { po, packing, fibre } of ready) {
      if (dead.has(po.id)) continue;
      if (Date.now() > until) break;
      for (const card of fibre.filter((c) => !outside.has(c.id))) {
        try {
          const finished = await finishCard(db, po, card, packing, lookups);
          if (finished) done.push({ po, card: finished });
        } catch (err) {
          if (strict) throwIfCanTryAgain(err);
          console.error("[fibre-with-packing] card not finished", { poId: po.id, jobCardId: card.id, err });
        }
      }
    }
  } catch (err) {
    if (strict) throwIfCanTryAgain(err);
    console.error("[fibre-with-packing] failed", { poIds, err });
  }
  return done;
}

/** The card and all it posts, stored whole or not at all. Null when somebody else
 *  finished the card first, or Packing was undone. */
async function finishCard(
  db: D1Database,
  po: ProductionOrderRow,
  card: JobCardRow,
  packing: JobCardRow[],
  lookups?: D1Database,
): Promise<JobCardRow | null> {
  // The blank row of each piece, for the sticker that is scanned later.
  await ensurePiecePicsForJc(db, card);
  const { slotList, piecePeople } = await readPiecePeople(freshReads(db), card.id);
  const last = packing.reduce((a, b) => ((b.completedDate ?? "") > (a.completedDate ?? "") ||
    (b.completedDate === a.completedDate && (readCompletedAt(b) ?? "") > (readCompletedAt(a) ?? "")) ? b : a));
  // A name picked in the office for the waiting card comes off (nobody scanned
  // it); one on a piece is of somebody who did.
  const after: JobCardRow = {
    ...withPeople(card, Math.max(1, slotList.length), piecePeople),
    status: "COMPLETED",
    completedDate: last.completedDate || todayYmdMY(),
    completedAt: readCompletedAt(last),
    overdue: "COMPLETED",
  };
  // The events come first and only for a card that is still open: two boxes
  // scanned in the same second wait for each other on the card, and the second
  // one finds it done. The first event is also the mark for the later scan.
  const [first, ...rest] = diffJobCardEvents(card, after, { actorName: ACTOR, source: "system" }).map((e) =>
    jobCardEventRow({ ...e, payload: { ...e.payload, reason: REASON } }));
  const mark = first[0];
  const event = (db: D1Database, row: unknown[], from: string, binds: unknown[]) =>
    db.prepare(`INSERT INTO job_card_events (${JOB_CARD_EVENT_COLUMNS}) SELECT ${marks(row)} FROM ${from}`).bind(...row, ...binds);
  const material = await materialOf(db, po.id, lookups);
  return savedWhole(db, async (tx) => {
    const cards = await lockCardsOf(tx, po, card);
    const res = await tx.batch([
      tx.prepare("UPDATE job_cards SET sequence = sequence WHERE id = ?").bind(card.id),
      event(
        tx,
        first,
        `job_cards jc JOIN production_orders po ON po.id = jc.productionOrderId
          WHERE jc.id = ? AND jc.status IN ('WAITING', 'IN_PROGRESS', 'PAUSED') AND po.status NOT IN ('ON_HOLD', 'CANCELLED')
            AND NOT EXISTS (SELECT 1 FROM job_cards p WHERE p.id IN (${marks(packing)}) AND p.status NOT IN ('COMPLETED', 'TRANSFERRED'))`,
        [card.id, ...packing.map((p) => p.id)],
      ),
      ...rest.map((row) => event(tx, row, "job_card_events m WHERE m.id = ?", [mark])),
      tx
        .prepare(
          `UPDATE job_cards SET status = 'COMPLETED', completedDate = ?, completedAt = ?, overdue = 'COMPLETED',
                  pic1Id = ?, pic1Name = ?, pic2Id = ?, pic2Name = ?, updated_at = NOW()
            WHERE id = ? AND EXISTS (SELECT 1 FROM job_card_events m WHERE m.id = ?)`,
        )
        .bind(after.completedDate, after.completedAt, after.pic1Id, after.pic1Name ?? "", after.pic2Id, after.pic2Name ?? "", card.id, mark),
    ]);
    if (!changed(res.at(-1))) return null;
    await whenSaved(tx, (saved) => bumpWorkers(saved, [card.pic1Id, card.pic2Id, ...piecePeople.map((p) => p.id)]));
    await postFinishedCard(tx, {
      po, card: after, cards, before: card.status, orgId: str(col(po, "org_id")) || DEFAULT_ORG_ID, source: "PACKING", material,
    });
    return after;
  });
}

/** Was this card finished with Packing, and not opened again since? */
export async function finishedWithPacking(db: D1Database, card: JobCardRow): Promise<boolean> {
  if (dept(card) !== "FIBRE" || !isDone(card)) return false;
  const last = await freshReads(db)
    .prepare("SELECT payload FROM job_card_events WHERE jobCardId = ? AND eventType = 'STATUS_CHANGED' ORDER BY ts DESC LIMIT 1")
    .bind(card.id)
    .first<{ payload: unknown }>();
  const payload = last?.payload;
  return (typeof payload === "string" ? payload : JSON.stringify(payload ?? "")).includes(REASON);
}

/**
 * For the five-minute job: orders with every Packing card finished and only Fibre
 * open, however that came about (a save that went another way, a try that failed,
 * or an order from before this rule). Each is finished and settled as after a scan.
 * No further order is begun once `hasTime` says no: one that was finished but not
 * settled would not be found again.
 *
 * Goods and labour are booked on the day of Packing. An order packed before this
 * month (and more than a week ago) would change a month that is closed: it is only
 * counted (`older`), the owner decides about those.
 */
export async function finishFibreLeft(db: D1Database, hasTime = () => true): Promise<{ orders: number; older: number; cards: FibreDone[] }> {
  // An open DIVAN card does not count on a headboard-only bed. Only an order with a
  // special request can be one: fibreToFinish decides.
  const rows = await freshReads(db)
    .prepare(
      `SELECT po.id AS "id", (SELECT MAX(d.completedDate) FROM job_cards d WHERE d.productionOrderId = po.id AND d.departmentCode = 'PACKING') AS "packed"
         FROM production_orders po
        WHERE po.status IN ('PENDING', 'IN_PROGRESS')
          AND EXISTS (SELECT 1 FROM job_cards f WHERE f.productionOrderId = po.id AND f.departmentCode = 'FIBRE'
                         AND f.status IN ('WAITING', 'IN_PROGRESS', 'PAUSED'))
          AND EXISTS (SELECT 1 FROM job_cards p WHERE p.productionOrderId = po.id AND p.departmentCode = 'PACKING'
                         AND p.status IN ('COMPLETED', 'TRANSFERRED'))
          AND NOT EXISTS (SELECT 1 FROM job_cards x WHERE x.productionOrderId = po.id AND x.departmentCode <> 'FIBRE'
                             AND x.status NOT IN ('COMPLETED', 'TRANSFERRED') AND (COALESCE(x.wipType, '') <> 'DIVAN' OR COALESCE(po.specialOrder, '') = ''))
        ORDER BY po.id`,
    )
    .all<{ id: string; packed: string | null }>();
  const today = todayYmdMY();
  const weekAgo = new Date(Date.parse(`${today}T00:00:00Z`) - 7 * 86_400_000).toISOString().slice(0, 10);
  const from = weekAgo < `${today.slice(0, 7)}-01` ? weekAgo : `${today.slice(0, 7)}-01`;
  const isOld = (r: { packed: string | null }) => !!r.packed && r.packed < from;
  const found = rows.results ?? [];
  const out = { orders: 0, older: found.filter(isOld).length, cards: [] as FibreDone[] };
  // Loaded here: it brings the whole production order route with it.
  const { settleOrder } = await import("./complete-partial-scans");
  for (const { id } of found.filter((r) => !isOld(r))) {
    // An order that is left alone (outside, dead stock) does not use up a place.
    if (out.orders === ORDERS_A_TIME || !hasTime()) break;
    const cards = await finishFibreWithPacking(db, [id]);
    if (cards.length === 0) continue;
    out.orders++;
    out.cards.push(...cards);
    await settleOrder(db, id);
  }
  return out;
}
