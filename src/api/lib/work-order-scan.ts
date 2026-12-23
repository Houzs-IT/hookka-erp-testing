// ---------------------------------------------------------------------------
// work-order-scan — a count reported on the phone ("12 of line 3 are done").
//
// Each piece is completed by the normal scan completion (POST
// /api/production-orders/:id/scan-complete), called in process with the
// worker's own token: the sequence lock, materials, labour, PIC and cascades
// are that route's, not a copy. This file only decides which cards, in which
// order, and makes sure one report counts once:
//
//   work_order_scans   the report and its answer; the same requestId gets the
//                      same answer back
//   claim_id           which report took a card, so two phones never count the
//                      same card, and a report cut off half way carries on
// ---------------------------------------------------------------------------
import { Hono } from "hono";
import type { Context } from "hono";
import type { Env } from "../worker";
import { MAX_WORK_ORDER_LINES } from "../../lib/work-order-code";
import type { WorkerWorkOrderComplete } from "../../lib/work-order-types";
import { ensurePendingMigrations } from "../routes/production-orders/_helpers";
import { checkWorkerScanGate } from "./scan-gate";
import type { OrderRow } from "./work-orders";
import { col, num, str, type Row } from "./work-order-tables";

/** After this long a report that has no answer is taken as cut off. */
const STALE_MS = 2 * 60 * 1000;
/** Stop taking new cards after this long and answer with what is saved. */
const TIME_BUDGET_MS = 20 * 1000;
/** Refusals about the worker, not the card: the next card gets the same. */
const WORKER_CODES = new Set(["AUTH_MISMATCH", "PUNCH_IN_FIRST", "DEPT_SCAN_FIRST", "WRONG_DEPT"]);

export type ScanCount = { lineNo: number; qty: number };
export type ScanOutcome =
  | { ok: true; result: WorkerWorkOrderComplete }
  | { ok: false; status: 400 | 403 | 409; code?: string; error: string };

export function readCounts(raw: unknown): ScanCount[] | string {
  if (!Array.isArray(raw) || raw.length === 0) return "Enter a quantity for at least one line.";
  if (raw.length > MAX_WORK_ORDER_LINES) return "Too many lines.";
  const out: ScanCount[] = [];
  for (const l of raw as { lineNo?: unknown; qty?: unknown }[]) {
    const lineNo = Number(l?.lineNo);
    const qty = Number(l?.qty);
    if (!Number.isInteger(lineNo) || lineNo < 1) return "A line number is missing.";
    if (!Number.isInteger(qty) || qty < 1 || qty > 10000) return `Line ${lineNo}: the quantity must be a whole number above 0.`;
    if (out.some((x) => x.lineNo === lineNo)) return `Line ${lineNo} is entered twice.`;
    out.push({ lineNo, qty });
  }
  return out;
}

type ScanAnswer = { status: number; code: string; error: string; completed: boolean };
type ScanCall = (poId: string, jobCardId: string, workerId: string) => Promise<ScanAnswer>;

/** The normal scan completion, as this worker. */
async function makeScanCall(c: Context<Env>): Promise<ScanCall> {
  const { default: productionOrders } = await import("../routes/production-orders");
  let execCtx: unknown;
  try {
    execCtx = c.executionCtx;
  } catch {
    // outside a Worker isolate (tests): no waitUntil
  }
  // The office session is left out on purpose: this must pass the worker rules.
  const vars = Object.entries(c.var as Record<string, unknown>).filter(([k]) => k !== "userId" && k !== "userRole");
  const wrap = new Hono<Env>();
  wrap.use("*", async (ic, next) => {
    for (const [k, v] of vars) ic.set(k as never, v as never);
    await next();
  });
  wrap.route("/api/production-orders", productionOrders);
  const token = c.req.header("x-worker-token") ?? "";
  return async (poId, jobCardId, workerId) => {
    try {
      const res = await wrap.request(
        `/api/production-orders/${encodeURIComponent(poId)}/scan-complete`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-worker-token": token },
          body: JSON.stringify({ jobCardId, workerId, completeWholeCard: true }),
        },
        c.env,
        execCtx as never,
      );
      const json = (await res.json().catch(() => null)) as
        { success?: boolean; code?: unknown; error?: unknown; message?: unknown; data?: { jcJustCompleted?: boolean } } | null;
      return {
        status: res.status, code: str(json?.code), error: str(json?.error) || str(json?.message),
        completed: res.status === 200 && json?.data?.jcJustCompleted === true,
      };
    } catch (e) {
      console.error(`[work-order] scan completion of ${jobCardId} failed`, e);
      return { status: 500, code: "", error: "", completed: false };
    }
  };
}

const DONE = new Set(["COMPLETED", "TRANSFERRED"]);

export async function completeCounts(
  c: Context<Env>,
  p: { orgId: string; order: OrderRow; workerId: string; requestId: string; counts: ScanCount[]; scan?: ScanCall },
): Promise<ScanOutcome> {
  const db = c.var.DB;
  const { orgId, order, workerId, requestId, counts } = p;
  const payload = JSON.stringify({ order: order.id, workerId, counts });
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const staleIso = new Date(now - STALE_MS).toISOString();

  // --- one report, one answer ------------------------------------------------
  const fresh = await db
    .prepare("INSERT INTO work_order_scans (org_id, request_id, payload, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING")
    .bind(orgId, requestId, payload, nowIso)
    .run();
  if (!fresh.meta?.changes) {
    const seen = await db
      .prepare("SELECT payload, result_json FROM work_order_scans WHERE org_id = ? AND request_id = ?")
      .bind(orgId, requestId)
      .first<Row>();
    if (seen && str(seen.payload) !== payload) {
      return { ok: false, status: 409, error: "This count was already sent with other quantities. Scan the code again." };
    }
    if (seen && col(seen, "result_json")) {
      return { ok: true, result: JSON.parse(str(col(seen, "result_json"))) as WorkerWorkOrderComplete };
    }
    const mine = await db
      .prepare("UPDATE work_order_scans SET created_at = ? WHERE org_id = ? AND request_id = ? AND result_json IS NULL AND created_at < ?")
      .bind(nowIso, orgId, requestId, staleIso)
      .run();
    if (!mine.meta?.changes) {
      return { ok: false, status: 409, code: "STILL_SAVING", error: "This count is still being saved. Wait a moment, then try again." };
    }
  }
  const forget = () =>
    db.prepare("DELETE FROM work_order_scans WHERE org_id = ? AND request_id = ? AND result_json IS NULL").bind(orgId, requestId).run();

  const result: WorkerWorkOrderComplete = { completed: 0, refused: [] };
  try {
    await ensurePendingMigrations(db);
    const gate = await checkWorkerScanGate(db, workerId, order.dept);
    if (gate) {
      await forget();
      return { ok: false, status: 409, ...gate };
    }
    const scan = p.scan ?? (await makeScanCall(c));
    let stopped = ""; // why no further card can be done
    for (const { lineNo, qty } of counts) {
      const refuse = (poNo: string, reason: string) => result.refused.push({ lineNo, poNo, reason });
      const cards = await db
        .prepare(
          `SELECT w.job_card_id, w.production_order_id, w.qty, w.claim_id, jc.status, po.po_no, so.status AS so_status
             FROM work_order_cards w
             JOIN job_cards jc ON jc.id = w.job_card_id
             JOIN production_orders po ON po.id = w.production_order_id
             LEFT JOIN sales_orders so ON so.id = po.sales_order_id
            WHERE w.work_order_id = ? AND w.line_no = ? AND w.active = 1 AND jc.status <> 'CANCELLED'
            ORDER BY w.is_stock, COALESCE(NULLIF(po.target_end_date, ''), '9999'), po.po_no`,
        )
        .bind(order.id, lineNo)
        .all<Row>();
      let left = qty;
      let refusedQty = 0;
      // Carrying on a report that was cut off: what it finished counts.
      for (const r of cards.results ?? []) {
        if (str(col(r, "claim_id")) !== requestId || !DONE.has(str(r.status))) continue;
        left -= num(r.qty);
        result.completed += num(r.qty);
      }
      let setOf = 0;
      for (const r of cards.results ?? []) {
        if (left <= 0) break;
        if (stopped) break;
        if (DONE.has(str(r.status))) continue;
        const poNo = str(col(r, "po_no"));
        const cardId = str(col(r, "job_card_id"));
        if (num(r.qty) > left) { setOf = num(r.qty); break; }
        const soStatus = str(col(r, "so_status"));
        if (soStatus === "ON_HOLD" || soStatus === "CANCELLED") {
          refuse(poNo, soStatus === "ON_HOLD" ? "The sales order is on hold." : "The sales order is cancelled.");
          refusedQty += num(r.qty);
          continue;
        }
        if (Date.now() - now > TIME_BUDGET_MS) { stopped = "Not saved yet: there were too many pieces for one go. Enter the rest again."; break; }
        const claim = await db
          .prepare(
            `UPDATE work_order_cards SET claim_id = ?, claimed_at = ?
              WHERE work_order_id = ? AND job_card_id = ? AND active = 1
                AND (claim_id IS NULL OR claim_id = ? OR claimed_at < ?)
                AND EXISTS (SELECT 1 FROM job_cards jc WHERE jc.id = work_order_cards.job_card_id
                               AND jc.status NOT IN ('COMPLETED', 'TRANSFERRED', 'CANCELLED'))`,
          )
          .bind(requestId, new Date().toISOString(), order.id, cardId, requestId, staleIso)
          .run();
        if (!claim.meta?.changes) continue; // another phone has it
        const answer = await scan(str(col(r, "production_order_id")), cardId, workerId);
        let done = answer.completed;
        if (!done && answer.status >= 500) {
          // Something after the completion failed: the card itself decides.
          console.error(`[work-order] scan completion of ${cardId} answered ${answer.status}: ${answer.error}`);
          const after = await db.prepare("SELECT status FROM job_cards WHERE id = ?").bind(cardId).first<Row>();
          done = DONE.has(str(after?.status));
        }
        if (done) {
          left -= num(r.qty);
          result.completed += num(r.qty);
          continue;
        }
        await db
          .prepare("UPDATE work_order_cards SET claim_id = NULL, claimed_at = NULL WHERE work_order_id = ? AND job_card_id = ? AND claim_id = ?")
          .bind(order.id, cardId, requestId)
          .run();
        if (answer.status === 200) continue; // finished by somebody else meanwhile
        if (WORKER_CODES.has(answer.code)) {
          if (result.completed === 0) {
            await forget();
            return { ok: false, status: answer.status === 403 ? 403 : 409, code: answer.code, error: answer.error };
          }
          stopped = answer.error;
          break;
        }
        if (answer.status === 202) {
          left -= num(r.qty);
          refuse(poNo, answer.error || "Waiting for the office to approve this outsource work.");
          continue;
        }
        refuse(poNo, answer.error || "This piece could not be saved. Try again.");
        refusedQty += num(r.qty);
      }
      if (left <= 0) continue;
      if (stopped) refuse("", stopped);
      else if (setOf > 0) refuse("", `These are made in sets of ${setOf}. ${left} left over ${left === 1 ? "was" : "were"} not counted.`);
      else if (left > refusedQty) {
        const over = left - refusedQty;
        refuse("", `${over} more than what is still open on this line ${over === 1 ? "was" : "were"} not counted.`);
      }
    }
  } catch (e) {
    // Nothing done yet: let the phone send it again. Otherwise keep the row, and
    // the same report carries on where it stopped.
    if (result.completed === 0) await forget();
    throw e;
  }
  await db
    .prepare("UPDATE work_order_scans SET result_json = ? WHERE org_id = ? AND request_id = ?")
    .bind(JSON.stringify(result), orgId, requestId)
    .run();
  return { ok: true, result };
}
