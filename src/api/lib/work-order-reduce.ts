// ---------------------------------------------------------------------------
// work-order-reduce — take unfinished pieces off an open production order: a
// lower quantity per line, or exactly these job cards.
//
// A card taken off keeps its row with closed_reason REMOVED, so the order no
// longer counts it, also after a cancel. Extra pieces are cancelled first by the
// route (applyPoStatusChange), as when the whole order is cancelled.
//
// `qty` is the line's new total, so sending the same request twice is harmless.
// ---------------------------------------------------------------------------
import type { WorkOrderReduceBody } from "../../lib/work-order-types";
import { freshReads } from "./db-reads";
import { abortIf, col, num, str, type Row } from "./work-order-tables";
import type { OrderRow } from "./work-orders";

/** A phone report with no answer after this long was cut off (work-order-scan.ts). */
const REPORT_MS = 2 * 60 * 1000;
const MAX_CARDS = 1000;
const DONE = new Set(["COMPLETED", "TRANSFERRED"]);
const marks = (list: unknown[]): string => list.map(() => "?").join(",");

type Piece = {
  cardId: string; poId: string; poNo: string; lineNo: number; qty: number; extra: boolean;
  live: boolean; done: boolean; reporting: boolean;
};
export type ReducePlan =
  | { ok: false; status: 400 | 409; error: string }
  | {
      ok: true;
      /** Customer cards to let go. */
      cards: Piece[];
      extras: Piece[];
      /** Nothing would be left: cancel the order instead. */
      all: boolean;
    };

export async function planReduce(rawDb: D1Database, order: OrderRow, body: Record<string, unknown>): Promise<ReducePlan> {
  const bad = (error: string, status: 400 | 409 = 400): ReducePlan => ({ ok: false, status, error });
  const want = readBody(body);
  if (typeof want === "string") return bad(want);
  const res = await freshReads(rawDb)
    .prepare(
      `SELECT w.line_no, w.job_card_id, w.production_order_id, w.is_stock, w.qty, w.active, w.closed_reason, jc.status, po.po_no,
              CASE WHEN w.claimed_at > ? AND EXISTS (SELECT 1 FROM work_order_scans s WHERE s.request_id = w.claim_id AND s.result_json IS NULL)
                   THEN 1 ELSE 0 END AS reporting
         FROM work_order_cards w
         LEFT JOIN job_cards jc ON jc.id = w.job_card_id
         LEFT JOIN production_orders po ON po.id = w.production_order_id
        WHERE w.work_order_id = ?
        ORDER BY w.is_stock DESC, COALESCE(NULLIF(po.target_end_date, ''), '9999') DESC, po.po_no DESC`,
    )
    .bind(new Date(Date.now() - REPORT_MS).toISOString(), order.id)
    .all<Row>();
  // The latest delivery comes first here: extras, then customers, last date first.
  const pieces = (res.results ?? []).map((r): Piece => ({
    cardId: str(col(r, "job_card_id")), poId: str(col(r, "production_order_id")), poNo: str(col(r, "po_no")),
    lineNo: num(col(r, "line_no")), qty: num(r.qty), extra: num(col(r, "is_stock")) === 1,
    live: num(r.active) === 1 && !["", "CANCELLED"].includes(str(r.status)), done: DONE.has(str(r.status)),
    reporting: num(r.reporting) === 1,
  }));

  const off: Piece[] = [];
  if ("jobCardIds" in want) {
    for (const id of want.jobCardIds) {
      const p = pieces.find((x) => x.cardId === id);
      if (!p) return bad(`A job card is not on ${order.orderNo}. Reload the page.`, 409);
      if (!p.live) continue; // taken off or cancelled before
      if (p.done) return bad(`${p.poNo} is finished already, so it stays on ${order.orderNo}.`, 409);
      off.push(p);
    }
  } else {
    for (const { lineNo, qty } of want.lines) {
      const all = pieces.filter((x) => x.lineNo === lineNo);
      if (all.length === 0) return bad(`${order.orderNo} has no line ${lineNo}.`);
      const line = all.filter((x) => x.live);
      const total = sum(line);
      const done = sum(line.filter((x) => x.done));
      if (qty > total) return bad(`Line ${lineNo} has ${total} only. Open a new production order for more pieces.`, 409);
      if (qty < done) return bad(`Line ${lineNo} has ${done} finished already, so it cannot go below ${done}.`, 409);
      let left = total - qty;
      let blocked = 0;
      for (const p of line.filter((x) => !x.done)) {
        if (left === 0) break;
        // A card is never split: pass over one that is too big for what is left.
        if (p.qty > left) { blocked = blocked ? Math.min(blocked, p.qty) : p.qty; continue; }
        off.push(p);
        left -= p.qty;
      }
      if (left > 0) return bad(`Line ${lineNo}: the next order has ${blocked} together. Enter ${qty + left} or ${qty + left - blocked}.`);
    }
  }
  if (off.some((p) => p.reporting)) {
    return bad("Some of these pieces are being reported on a phone right now. Wait a moment, then try again.", 409);
  }
  const gone = new Set(off.map((p) => p.cardId));
  return {
    ok: true, cards: off.filter((p) => !p.extra), extras: off.filter((p) => p.extra),
    all: off.length > 0 && !pieces.some((p) => p.live && !gone.has(p.cardId)),
  };
}

const sum = (list: Piece[]): number => list.reduce((n, p) => n + p.qty, 0);

function readBody(body: Record<string, unknown>): WorkOrderReduceBody | string {
  if ((body.jobCardIds === undefined) === (body.lines === undefined)) return "Give the lines to change, or the job cards to take off.";
  if (body.jobCardIds !== undefined) {
    const ids = body.jobCardIds;
    if (!Array.isArray(ids) || ids.length === 0 || ids.some((x) => typeof x !== "string" || !x)) return "Pick at least one job card.";
    return ids.length > MAX_CARDS ? `At most ${MAX_CARDS} job cards at once.` : { jobCardIds: [...new Set(ids as string[])] };
  }
  if (!Array.isArray(body.lines) || body.lines.length === 0) return "Change at least one line.";
  const lines: { lineNo: number; qty: number }[] = [];
  for (const l of body.lines as { lineNo?: unknown; qty?: unknown }[]) {
    const lineNo = l?.lineNo;
    const qty = l?.qty;
    if (typeof lineNo !== "number" || !Number.isInteger(lineNo) || lineNo < 1) return "A line number is missing.";
    // Not Number(null) = 0: a blank box must never empty a line.
    if (typeof qty !== "number" || !Number.isInteger(qty) || qty < 0) return `Line ${lineNo}: the new quantity must be a whole number, 0 to take the line off.`;
    if (lines.some((x) => x.lineNo === lineNo)) return `Line ${lineNo} is entered twice.`;
    lines.push({ lineNo, qty });
  }
  return { lines };
}

/** Lets the cards go in one transaction. False: one was finished or taken by a
 *  phone in the meantime, and nothing was changed. */
export async function removeCards(db: D1Database, order: OrderRow, cardIds: string[]): Promise<boolean> {
  if (cardIds.length === 0) return true;
  const nowIso = new Date().toISOString();
  const ids = [...cardIds].sort();
  const inIds = marks(ids);
  try {
    await db.batch([
      // Hold the cards; from here nobody else can finish them.
      db.prepare(`UPDATE job_cards SET sequence = sequence WHERE id IN (${inIds})`).bind(...ids),
      abortIf(db, `EXISTS (SELECT 1 FROM job_cards WHERE id IN (${inIds}) AND status IN ('COMPLETED', 'TRANSFERRED'))`, ids),
      abortIf(
        db,
        `EXISTS (SELECT 1 FROM work_order_cards w JOIN work_order_scans s ON s.request_id = w.claim_id
                  WHERE w.work_order_id = ? AND w.job_card_id IN (${inIds}) AND s.result_json IS NULL AND w.claimed_at > ?)`,
        [order.id, ...ids, new Date(Date.now() - REPORT_MS).toISOString()],
      ),
      // Only the Sent tick this order gave.
      db
        .prepare(
          `UPDATE job_cards SET distributed_at = NULL, distributed_by = NULL, updated_at = ?
            WHERE id IN (SELECT w.job_card_id FROM work_order_cards w
                          WHERE w.work_order_id = ? AND w.active = 1 AND w.stamped_sent = 1 AND w.job_card_id IN (${inIds}))`,
        )
        .bind(nowIso, order.id, ...ids),
      db
        .prepare(`UPDATE work_order_cards SET active = 0, closed_reason = 'REMOVED' WHERE work_order_id = ? AND active = 1 AND job_card_id IN (${inIds})`)
        .bind(order.id, ...ids),
    ]);
    return true;
  } catch (e) {
    if (/not[ -]null/i.test(e instanceof Error ? e.message : String(e))) return false;
    throw e;
  }
}
