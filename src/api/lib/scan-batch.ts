// ---------------------------------------------------------------------------
// scan-batch — many stickers scanned on the worker phone, one Complete.
//
// Each line is exactly what the phone would have posted for that sticker alone
// (which scan-complete route, and its body). Lines that finish whole plain
// cards are saved together by scan-bulk.ts; every other line, and all of them
// when that is refused, goes through its own route one by one, so the rules and
// the refusals are the route's. One line's refusal never undoes another.
// ---------------------------------------------------------------------------
import { Hono } from "hono";
import type { Context } from "hono";
import type { Env } from "../worker";
import { resolveWorkerToken } from "../routes/worker-auth";
import { freshReads } from "./db-reads";
import { BULK_CARDS, openBulkScan } from "./scan-bulk";
import { decideScanGate, decideSharedScan, loadScanDay, type SharedHalf } from "./scan-gate";
import { resolveSewingScope, sharedScanDept } from "./sewing-scope";
import { DEFAULT_ORG_ID } from "./tenant";
import { DEAD_STOCK_LOCKED } from "./dead-stock-marks";
import { STEP_FROM_STOCK } from "./spare-wip-store";

export const MAX_BATCH_STICKERS = 100;
/** Stop taking new lines after this long; the phone sends the rest again. */
const TIME_BUDGET_MS = 20 * 1000;
/** Packing stickers saved in one go: each order with open Fibre still costs on its
 *  own, so the time is looked at between goes. */
const PACKING_AT_ONCE = 20;
const TRY_AGAIN = { code: "TRY_AGAIN", error: "This piece could not be saved. Try again." };
const ROUTES = ["scan-complete", "scan-complete-dept", "scan-complete-shared"] as const;

export type BatchSticker = {
  key: string;
  poId: string;
  route: (typeof ROUTES)[number];
  body: { jobCardId?: string; pieceNo?: number; completeWholeCard?: boolean; deptCode?: string; wipKey?: string };
};
export type BatchAnswer = {
  key: string;
  ok: boolean;
  already?: boolean;
  /** `already`, and by this worker: nobody else is told "you scanned this". */
  mine?: boolean;
  /** `already`: stock filled this step, nobody has to scan it. */
  fromStock?: boolean;
  pending?: boolean;
  /** Not reached in the time: send it again. */
  notDone?: boolean;
  code?: string;
  error?: string;
  /** The steps that must finish first, with their piece (sequence lock). */
  blockedBy?: unknown[];
  /** Wrong department: where the worker is. `cardDept` = the department of the card. */
  currentDept?: string;
  cardDept?: string;
};

type Card = { id: string; productionOrderId: string; departmentCode: string | null; wipKey: string | null; wipQty: number | null; status: string };
type Worker = { departmentCode: string | null; departmentCodes: string | null };

export function readStickers(raw: unknown): BatchSticker[] | string {
  if (!Array.isArray(raw) || raw.length === 0) return "Scan at least one sticker.";
  if (raw.length > MAX_BATCH_STICKERS) return `At most ${MAX_BATCH_STICKERS} stickers at once.`;
  const out: BatchSticker[] = [];
  for (const x of raw as Record<string, unknown>[]) {
    const body = (x?.body ?? {}) as Record<string, unknown>;
    const route = ROUTES.find((r) => r === x?.route);
    if (typeof x?.key !== "string" || !x.key || typeof x.poId !== "string" || !x.poId || !route) return "A sticker in the list is incomplete.";
    if (out.some((s) => s.key === x.key)) continue;
    const piece = Number(body.pieceNo);
    // Only what a scan may send: no unlock, no second person, no other worker.
    out.push({
      key: x.key, poId: x.poId, route,
      body: {
        ...(typeof body.jobCardId === "string" ? { jobCardId: body.jobCardId } : {}),
        ...(Number.isInteger(piece) && piece > 0 ? { pieceNo: piece } : {}),
        ...(body.completeWholeCard === true ? { completeWholeCard: true } : {}),
        ...(typeof body.deptCode === "string" ? { deptCode: body.deptCode } : {}),
        ...(typeof body.wipKey === "string" && body.wipKey ? { wipKey: body.wipKey } : {}),
      },
    });
  }
  return out;
}

const pieces = (c: Card): number => Math.max(1, Math.floor(Number(c.wipQty) || 1));
const isDone = (s: string) => s === "COMPLETED" || s === "TRANSFERRED";

type ToFinish = {
  /** Line → the cards its scan finishes. */
  targets: Map<string, Card[]>;
  /** Card → the pieces scanned, when its stickers name them. */
  scanned: Map<string, number[]>;
};

/** What each line finishes: exactly what its own route would. One scanned piece
 *  finishes its card (owner 2026-12-26). A line that names a piece its card does
 *  not have is left to its own route, which says so. `shared` = the half of a
 *  shared Sew / Upholstery sticker this worker finishes now; null = neither, they
 *  are at work somewhere else (its own route says that too). */
async function cardsToFinish(db: D1Database, stickers: BatchSticker[], shared: SharedHalf | null): Promise<ToFinish> {
  const poIds = [...new Set(stickers.map((s) => s.poId))];
  const res = await db
    .prepare(`SELECT id, productionOrderId, departmentCode, wipKey, wipQty, status FROM job_cards WHERE productionOrderId IN (${poIds.map(() => "?").join(", ")})`)
    .bind(...poIds)
    .all<Card>();
  const all = res.results ?? [];
  /** Card → the piece numbers scanned for it; "all" = the sticker names none. */
  const scanned = new Map<string, Set<number> | "all">();
  const note = (card: Card, piece: number | undefined) => {
    const have = scanned.get(card.id);
    if (piece === undefined || have === "all") scanned.set(card.id, "all");
    else scanned.set(card.id, (have ?? new Set<number>()).add(piece));
  };
  const targets = new Map<string, Card[]>();
  for (const s of stickers) {
    const own = all.filter((c) => c.productionOrderId === s.poId);
    let cards: Card[] = [];
    let piece: number | undefined;
    if (s.route === "scan-complete") {
      cards = own.filter((c) => c.id === s.body.jobCardId);
      piece = s.body.completeWholeCard ? undefined : (s.body.pieceNo ?? 1);
    } else if (s.route === "scan-complete-dept") {
      // That route also signs finished cards: any such card makes it a normal scan.
      cards = own.filter((c) => c.departmentCode === s.body.deptCode && c.status !== "TRANSFERRED");
      if (s.body.deptCode !== "FAB_CUT" && s.body.deptCode !== "FAB_SEW") cards = [];
    } else {
      if (!shared) continue;
      const dept = shared;
      const scope = await resolveSewingScope(db, { productionOrderId: s.poId, wipKey: s.body.wipKey, pieceNo: s.body.pieceNo });
      const inScope = (c: Card) => !scope.wipKey || c.wipKey === scope.wipKey;
      cards = own.filter((c) => c.departmentCode === dept && inScope(c) && !isDone(c.status));
      // Upholstery waits for its own sewing: the route says so.
      if (dept === "UPHOLSTERY" && own.some((c) => c.departmentCode === "FAB_SEW" && inScope(c) && !isDone(c.status))) cards = [];
      piece = scope.pieceNo ?? undefined;
    }
    if (cards.length === 0) continue;
    for (const c of cards) note(c, piece);
    targets.set(s.key, cards);
  }
  const numbers = (c: Card): number[] => {
    const have = scanned.get(c.id);
    return have && have !== "all" ? [...have].sort((a, b) => a - b) : [];
  };
  const known = (c: Card) => numbers(c).every((n) => n <= pieces(c));
  return {
    targets: new Map([...targets].filter(([, cards]) => cards.every(known))),
    scanned: new Map([...targets.values()].flat().flatMap((c) => (numbers(c).length > 0 ? [[c.id, numbers(c)] as const] : []))),
  };
}

/** Save what can be saved together. Returns the keys that are finished. */
async function saveTogether(c: Context<Env>, db: D1Database, workerId: string, stickers: BatchSticker[], started: number): Promise<Set<string>> {
  const worker = await db
    .prepare("SELECT departmentCode, departmentCodes FROM workers WHERE id = ?")
    .bind(workerId)
    .first<Worker>();
  if (!worker) return new Set();
  const day = await loadScanDay(db, workerId);
  const shared = decideSharedScan(day, sharedScanDept(worker));
  const { targets, scanned } = await cardsToFinish(db, stickers, shared.refused ? null : shared.dept);
  const byDept = new Map<string, Map<string, Card>>();
  for (const card of [...targets.values()].flat()) {
    const dept = (card.departmentCode ?? "").toUpperCase();
    byDept.set(dept, (byDept.get(dept) ?? new Map()).set(card.id, card));
  }
  const done = new Set<string>();
  for (const [dept, cards] of byDept) {
    try {
      if (decideScanGate({ ...day, cardDept: dept })) continue; // the route says why
      const bulk = await openBulkScan(c, db, {
        orgId: DEFAULT_ORG_ID, dept, workerIds: [workerId], finishOrders: dept === "PACKING",
        cards: [...cards.values()].map((x) => ({ id: x.id, poId: x.productionOrderId, scanned: scanned.get(x.id) })),
      });
      const ready = [...cards.keys()].filter((id) => bulk.verdict(id).kind === "ready");
      const atOnce = dept === "PACKING" ? PACKING_AT_ONCE : BULK_CARDS;
      for (let i = 0; i < ready.length; i += atOnce) {
        if (i > 0 && Date.now() - started > TIME_BUDGET_MS) break;
        for (const id of await bulk.complete(ready.slice(i, i + atOnce), () => [])) done.add(id);
      }
    } catch (e) {
      console.error(`[scan-batch] ${dept} could not be saved together, one by one instead`, e);
    }
  }
  return new Set([...targets].filter(([, cards]) => cards.every((x) => done.has(x.id))).map(([key]) => key));
}

/** One sticker through its own route, as this worker. */
async function makeRouteCall(c: Context<Env>, workerId: string): Promise<(s: BatchSticker) => Promise<BatchAnswer>> {
  const { default: productionOrders } = await import("../routes/production-orders");
  let execCtx: unknown;
  try {
    execCtx = c.executionCtx;
  } catch {
    // outside a Worker isolate (tests): no waitUntil
  }
  const vars = Object.entries(c.var as Record<string, unknown>).filter(([k]) => k !== "userId" && k !== "userRole");
  const wrap = new Hono<Env>();
  wrap.use("*", async (ic, next) => {
    for (const [k, v] of vars) ic.set(k as never, v as never);
    await next();
  });
  wrap.route("/api/production-orders", productionOrders);
  const token = c.req.header("x-worker-token") ?? "";
  return async (s) => {
    try {
      const res = await wrap.request(
        `/api/production-orders/${encodeURIComponent(s.poId)}/${s.route}`,
        { method: "POST", headers: { "content-type": "application/json", "x-worker-token": token }, body: JSON.stringify({ ...s.body, workerId }) },
        c.env,
        execCtx as never,
      );
      const json = (await res.json().catch(() => null)) as {
        success?: boolean; code?: string; error?: string; blockedBy?: unknown[]; currentDept?: string; cardDept?: string;
        data?: { alreadyComplete?: boolean; fromStock?: boolean; pendingApproval?: boolean; workerName?: string; completedBy?: string[] };
      } | null;
      if (json?.success) {
        const { alreadyComplete, fromStock, pendingApproval, workerName, completedBy } = json.data ?? {};
        const mine = !!alreadyComplete && !!workerName && (completedBy ?? []).includes(workerName);
        return { key: s.key, ok: true, already: !!alreadyComplete, ...(mine ? { mine } : {}), ...(fromStock ? { fromStock } : {}), pending: !!pendingApproval };
      }
      if (json?.code === "ALREADY_PIC1" || json?.code === "ALREADY_PIC2") return { key: s.key, ok: true, already: true, mine: true };
      if (json?.code === STEP_FROM_STOCK.code || json?.code === DEAD_STOCK_LOCKED.code) return { key: s.key, ok: true, already: true, fromStock: true };
      if (res.status >= 500) return { key: s.key, ok: false, ...TRY_AGAIN };
      const { code, error, blockedBy, currentDept, cardDept } = json ?? {};
      return {
        key: s.key, ok: false, code, error,
        ...(blockedBy ? { blockedBy } : {}), ...(currentDept ? { currentDept } : {}), ...(cardDept ? { cardDept } : {}),
      };
    } catch (e) {
      console.error(`[scan-batch] ${s.route} of ${s.poId} failed`, e);
      return { key: s.key, ok: false, ...TRY_AGAIN };
    }
  };
}

export async function completeStickerBatch(c: Context<Env>, raw: unknown): Promise<Response> {
  const workerId = await resolveWorkerToken(c.var.DB, c.req.header("x-worker-token"));
  if (!workerId) return c.json({ success: false, code: "SIGN_IN", error: "Sign in again." }, 401);
  const stickers = readStickers(raw);
  if (typeof stickers === "string") return c.json({ success: false, error: stickers }, 400);
  const started = Date.now();
  const db = freshReads(c.var.DB);
  let together = new Set<string>();
  try {
    together = await saveTogether(c, db, workerId, stickers, started);
  } catch (e) {
    console.error("[scan-batch] could not be saved together, one by one instead", e);
  }
  const call = await makeRouteCall(c, workerId);
  const data: BatchAnswer[] = [];
  let tried = 0;
  for (const s of stickers) {
    if (together.has(s.key)) data.push({ key: s.key, ok: true });
    else if (tried > 0 && Date.now() - started > TIME_BUDGET_MS) data.push({ key: s.key, ok: false, notDone: true });
    else {
      tried++;
      data.push(await call(s));
    }
  }
  return c.json({ success: true, data });
}
