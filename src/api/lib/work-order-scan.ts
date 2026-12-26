// ---------------------------------------------------------------------------
// work-order-scan — a count reported on the phone ("12 of line 3 are done"), or
// entered in the office with a date and who did it (`office`): the same steps,
// with the production sheet's save instead of the scan.
//
// Each piece is completed as by the normal scan completion (POST
// /api/production-orders/:id/scan-complete), called in process with the
// worker's own token: the sequence lock, materials, labour, PIC and cascades
// are that route's, not a copy. This file only decides which cards, in which
// order, and makes sure one report counts once:
//
//   work_order_scans   the report and its answer; the same requestId gets the
//                      same answer back
//   claim_id           which report took a card, so two phones never count the
//                      same card, and a report cut off half way carries on. It
//                      holds only until that report has its answer.
//
// The plain cards of a report are saved together (scan-bulk.ts); the rest, and
// all of them when that is refused, go through the scan completion one by one.
// ---------------------------------------------------------------------------
import { Hono } from "hono";
import type { Context } from "hono";
import type { Env } from "../worker";
import { MAX_WORK_ORDER_LINES } from "../../lib/work-order-code";
import type { WorkerWorkOrderComplete } from "../../lib/work-order-types";
import { ensurePendingMigrations, scheduleFireAndForget } from "../routes/production-orders/_helpers";
import { BULK_CARDS, openBulkScan, type BulkScan, type OfficeEntry } from "./scan-bulk";
import { checkWorkerScanGate, loadWorkersAtDept, PIC2_NOT_READY } from "./scan-gate";
import { syncStockPieces } from "./work-order-stock";
import type { OrderRow } from "./work-orders";
import { abortIf, col, num, str, type Row } from "./work-order-tables";

/** After this long a report that has no answer is taken as cut off. */
const STALE_MS = 2 * 60 * 1000;
/** Stop taking new cards after this long and answer with what is saved. */
const TIME_BUDGET_MS = 20 * 1000;
/** Refusals about the worker, not the card: the next card gets the same. */
const WORKER_CODES = new Set(["AUTH_MISMATCH", "PUNCH_IN_FIRST", "PUNCHED_OUT", "DEPT_SCAN_FIRST", "WRONG_DEPT", PIC2_NOT_READY.code]);

export type ScanCount = { lineNo: number; qty: number };
export type ScanOutcome =
  | { ok: true; result: WorkerWorkOrderComplete }
  | { ok: false; status: 400 | 403 | 409; code?: string; error: string; okDepts?: string[]; currentDept?: string; cardDept?: string };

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

/** One card through the normal route: the scan completion as this worker, or
 *  the office's own save as the signed-in user. `rawDb` as the route gets it
 *  otherwise: its own reads, its own pace. */
async function makeScanCall(
  c: Context<Env>, rawDb: D1Database, pic2Id: string | null, office: OfficeEntry | undefined,
): Promise<ScanCall> {
  const { default: productionOrders } = await import("../routes/production-orders");
  let execCtx: unknown;
  try {
    execCtx = c.executionCtx;
  } catch {
    // outside a Worker isolate (tests): no waitUntil
  }
  // The office session is left out on purpose: this must pass the worker rules.
  const vars = Object.entries({ ...(c.var as Record<string, unknown>), DB: rawDb })
    .filter(([k]) => !!office || (k !== "userId" && k !== "userRole"));
  const wrap = new Hono<Env>();
  wrap.use("*", async (ic, next) => {
    for (const [k, v] of vars) ic.set(k as never, v as never);
    await next();
  });
  wrap.route("/api/production-orders", productionOrders);
  const token = c.req.header("x-worker-token") ?? "";
  return async (poId, jobCardId, workerId) => {
    try {
      const url = `/api/production-orders/${encodeURIComponent(poId)}`;
      const second = pic2Id ? { pic2Id } : {};
      const [path, method, body] = office
        ? [url, "PATCH", { jobCardId, status: "COMPLETED", completedDate: office.date, pic1Id: workerId, stampPieces: true, ...second }]
        : [`${url}/scan-complete`, "POST", { jobCardId, workerId, completeWholeCard: true, ...second }];
      const res = await wrap.request(
        path,
        {
          method,
          headers: { "content-type": "application/json", ...(office ? {} : { "x-worker-token": token }) },
          body: JSON.stringify(body),
        },
        c.env,
        execCtx as never,
      );
      const json = (await res.json().catch(() => null)) as
        { success?: boolean; code?: unknown; error?: unknown; message?: unknown; data?: { jcJustCompleted?: boolean } } | null;
      return {
        status: res.status, code: str(json?.code), error: str(json?.error) || str(json?.message),
        completed: res.status === 200 && (!!office || json?.data?.jcJustCompleted === true),
      };
    } catch (e) {
      console.error(`[work-order] scan completion of ${jobCardId} failed`, e);
      return { status: 500, code: "", error: "", completed: false };
    }
  };
}

const DONE = new Set(["COMPLETED", "TRANSFERRED"]);
/** Nobody else is counting this card: no claim, this report's own, one whose
 *  report was answered (or dropped), or one that was cut off long ago. */
const CLAIM_FREE = `(claim_id IS NULL OR claim_id = ? OR claimed_at < ?
   OR NOT EXISTS (SELECT 1 FROM work_order_scans s WHERE s.request_id = work_order_cards.claim_id AND s.result_json IS NULL))`;

type Open = { cardId: string; poId: string; poNo: string; qty: number; done: boolean; mine: boolean; extra: boolean; soStatus: string };

export async function completeCounts(
  c: Context<Env>,
  p: {
    orgId: string; order: OrderRow; workerId: string; requestId: string; counts: ScanCount[];
    /** The second person on every piece. */
    pic2Id?: string | null;
    /** Entered in the office: `workerId` did it on that date. The office may
     *  enter work of a person who is not at the department now. */
    office?: OfficeEntry;
    /** The handle without fresh reads, for the scan route. */
    rawDb: D1Database; scan?: ScanCall;
  },
): Promise<ScanOutcome> {
  const db = c.var.DB;
  const { orgId, order, requestId, counts, workerId } = p;
  const pic2Id = p.pic2Id || null;
  const payload = JSON.stringify({
    order: order.id, workerId, counts, ...(pic2Id ? { pic2Id } : {}), ...(p.office ? { date: p.office.date } : {}),
  });
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const staleIso = new Date(now - STALE_MS).toISOString();
  const late = () => Date.now() - now > TIME_BUDGET_MS;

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
      return { ok: true, result: { more: false, remaining: [], ...JSON.parse(str(col(seen, "result_json"))) } as WorkerWorkOrderComplete };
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

  /** The cards of the counted lines: customers by delivery date, then extras. */
  const loadLines = async (): Promise<Map<number, Open[]>> => {
    const res = await db
      .prepare(
        `SELECT w.line_no, w.job_card_id, w.production_order_id, w.qty, w.claim_id, w.is_stock, jc.status, po.po_no, so.status AS so_status
           FROM work_order_cards w
           JOIN job_cards jc ON jc.id = w.job_card_id
           JOIN production_orders po ON po.id = w.production_order_id
           LEFT JOIN sales_orders so ON so.id = po.sales_order_id
          WHERE w.work_order_id = ? AND w.line_no IN (${counts.map(() => "?").join(", ")}) AND w.active = 1 AND jc.status <> 'CANCELLED'
          ORDER BY w.line_no, w.is_stock, COALESCE(NULLIF(po.target_end_date, ''), '9999'), po.po_no`,
      )
      .bind(order.id, ...counts.map((x) => x.lineNo))
      .all<Row>();
    const out = new Map<number, Open[]>(counts.map((x) => [x.lineNo, []]));
    for (const r of res.results ?? []) {
      out.get(num(col(r, "line_no")))?.push({
        cardId: str(col(r, "job_card_id")), poId: str(col(r, "production_order_id")), poNo: str(col(r, "po_no")),
        qty: num(r.qty), done: DONE.has(str(r.status)), mine: str(col(r, "claim_id")) === requestId, extra: num(col(r, "is_stock")) === 1,
        soStatus: str(col(r, "so_status")),
      });
    }
    return out;
  };

  const result: WorkerWorkOrderComplete = { completed: 0, refused: [], more: false, remaining: [] };
  /** Cards that must wait for an earlier step, and what the lock says. */
  const waits = new Map<string, string>();
  let saved = 0; // cards the bulk step has saved
  try {
    await ensurePendingMigrations(db);
    const [mayScan, atDept, open] = await Promise.all([
      p.office ? null : checkWorkerScanGate(db, workerId, order.dept),
      p.office || !pic2Id ? null : loadWorkersAtDept(db, order.dept),
      loadLines(),
    ]);
    const gate = mayScan ?? (atDept && !atDept.some((w) => w.id === pic2Id) ? PIC2_NOT_READY : null);
    if (gate) {
      await forget();
      return { ok: false, status: 409, ...gate };
    }

    // --- the plain cards, together ---------------------------------------------
    let lines = open;
    if (!p.scan) {
      try {
        const bulk = await openBulkScan(c, db, {
          orgId, dept: order.dept, workerIds: pic2Id ? [workerId, pic2Id] : [workerId], office: p.office,
          cards: [...lines.values()].flat().filter((x) => !x.done).map((x) => ({ id: x.cardId, poId: x.poId })),
        });
        const picked = pickTogether(counts, lines, bulk, waits);
        const cardOf = new Map([...lines.values()].flat().map((x) => [x.cardId, x]));
        for (let i = 0; i < picked.length && !late(); i += BULK_CARDS) {
          const ids = await bulk.complete(picked.slice(i, i + BULK_CARDS), (done) => {
            const inIds = done.map(() => "?").join(", ");
            return [
              db
                .prepare(
                  `UPDATE work_order_cards SET claim_id = ?, claimed_at = ?
                    WHERE work_order_id = ? AND active = 1 AND job_card_id IN (${inIds}) AND ${CLAIM_FREE}`,
                )
                .bind(requestId, new Date().toISOString(), order.id, ...done, requestId, staleIso),
              abortIf(
                db,
                `(SELECT COUNT(*) FROM work_order_cards WHERE work_order_id = ? AND active = 1 AND claim_id = ? AND job_card_id IN (${inIds})) <> ${done.length}`,
                [order.id, requestId, ...done],
              ),
            ];
          });
          saved += ids.length;
          for (const id of ids) Object.assign(cardOf.get(id)!, { done: true, mine: true });
        }
        // Into stock, then to the waiting orders: once for the whole report.
        const extras = [...cardOf.values()].filter((x) => x.extra && x.done && x.mine).map((x) => x.cardId);
        if (extras.length > 0) {
          await syncStockPieces(db, orgId, extras, {
            deadline: now + TIME_BUDGET_MS, later: (rest) => scheduleFireAndForget(c, rest),
          });
        }
      } catch (e) {
        console.error(`[work-order] ${order.orderNo}: the pieces could not be saved together, one by one instead`, e);
        lines = await loadLines();
      }
    }

    // --- what is left, one by one ----------------------------------------------
    const scan = p.scan ?? (await makeScanCall(c, p.rawDb, pic2Id, p.office));
    let stopped = ""; // why no further card can be done
    for (const { lineNo, qty } of counts) {
      const refuse = (poNo: string, reason: string) => result.refused.push({ lineNo, poNo, reason });
      const cards = lines.get(lineNo) ?? [];
      let left = qty;
      let refusedQty = 0;
      // What this report has finished already, now or before it was cut off.
      for (const r of cards) {
        if (!r.mine || !r.done) continue;
        left -= r.qty;
        result.completed += r.qty;
      }
      // A piece that was passed over for a later one is named too, also when the
      // count was met.
      const lastMine = cards.reduce((n, r, i) => (r.mine && r.done ? i : n), -1);
      let setOf = 0;
      for (const [i, r] of cards.entries()) {
        const met = left <= 0;
        if ((met && i > lastMine) || stopped || result.more) break;
        if (r.done) continue;
        if (!met && r.qty > left) { setOf = setOf ? Math.min(setOf, r.qty) : r.qty; continue; } // a card is never split
        const wait = waits.get(r.cardId) ?? heldReason(r.soStatus);
        if (wait) {
          refuse(r.poNo, wait);
          refusedQty += r.qty;
          continue;
        }
        if (met) continue;
        if (late()) { result.more = true; break; }
        const claim = await db
          .prepare(
            `UPDATE work_order_cards SET claim_id = ?, claimed_at = ?
              WHERE work_order_id = ? AND job_card_id = ? AND active = 1 AND ${CLAIM_FREE}
                AND EXISTS (SELECT 1 FROM job_cards jc WHERE jc.id = work_order_cards.job_card_id
                               AND jc.status NOT IN ('COMPLETED', 'TRANSFERRED', 'CANCELLED'))`,
          )
          .bind(requestId, new Date().toISOString(), order.id, r.cardId, requestId, staleIso)
          .run();
        if (!claim.meta?.changes) continue; // another phone has it
        const answer = await scan(r.poId, r.cardId, workerId);
        let done = answer.completed;
        if (!done && answer.status >= 500) {
          // Something after the completion failed: the card itself decides.
          console.error(`[work-order] scan completion of ${r.cardId} answered ${answer.status}: ${answer.error}`);
          const after = await db.prepare("SELECT status FROM job_cards WHERE id = ?").bind(r.cardId).first<Row>();
          done = DONE.has(str(after?.status));
        }
        if (done) {
          left -= r.qty;
          result.completed += r.qty;
          continue;
        }
        await db
          .prepare("UPDATE work_order_cards SET claim_id = NULL, claimed_at = NULL WHERE work_order_id = ? AND job_card_id = ? AND claim_id = ?")
          .bind(order.id, r.cardId, requestId)
          .run();
        if (answer.status === 200) continue; // finished by somebody else meanwhile
        if (WORKER_CODES.has(answer.code)) {
          if (result.completed === 0 && saved === 0) {
            await forget();
            return { ok: false, status: answer.status === 403 ? 403 : 409, code: answer.code, error: answer.error };
          }
          stopped = answer.error;
          break;
        }
        if (answer.status === 202) {
          left -= r.qty;
          refuse(r.poNo, answer.error || "Waiting for the office to approve this outsource work.");
          continue;
        }
        refuse(r.poNo, answer.error || "This piece could not be saved. Try again.");
        refusedQty += r.qty;
      }
      if (left <= 0) continue;
      if (result.more) result.remaining.push({ lineNo, qty: left });
      else if (stopped) refuse("", stopped);
      else if (setOf > 0) refuse("", `The next order needs ${setOf} together. ${left} left over ${left === 1 ? "was" : "were"} not counted.`);
      else if (left > refusedQty) {
        const over = left - refusedQty;
        refuse("", `${over} more than what is still open on this line ${over === 1 ? "was" : "were"} not counted.`);
      }
    }
  } catch (e) {
    // Nothing done yet: let the phone send it again. Otherwise keep the row, and
    // the same report carries on where it stopped.
    if (result.completed === 0 && saved === 0) await forget();
    throw e;
  }
  await db
    .prepare("UPDATE work_order_scans SET result_json = ? WHERE org_id = ? AND request_id = ?")
    .bind(JSON.stringify(result), orgId, requestId)
    .run();
  return { ok: true, result };
}

const heldReason = (soStatus: string): string =>
  soStatus === "ON_HOLD" ? "The sales order is on hold." : soStatus === "CANCELLED" ? "The sales order is cancelled." : "";

/** The cards the count is for, in the same order as one by one. A card that
 *  needs the scan route keeps its place in the count but is left out here. */
function pickTogether(counts: ScanCount[], lines: Map<number, Open[]>, bulk: BulkScan, waits: Map<string, string>): string[] {
  const picked: string[] = [];
  for (const { lineNo, qty } of counts) {
    const cards = lines.get(lineNo) ?? [];
    let left = qty - cards.reduce((n, r) => n + (r.mine && r.done ? r.qty : 0), 0);
    for (const r of cards) {
      if (left <= 0) break;
      if (r.done) continue;
      if (r.qty > left) continue;
      if (heldReason(r.soStatus)) continue;
      const v = bulk.verdict(r.cardId);
      if (v.kind === "refused") {
        waits.set(r.cardId, v.reason);
        continue;
      }
      left -= r.qty;
      if (v.kind === "ready") picked.push(r.cardId);
    }
  }
  return picked;
}
