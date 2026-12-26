// ---------------------------------------------------------------------------
// /api/work-orders — the Production Order document (PRD-YYMM-NNN), and
// /api/worker/work-order — the same document on the worker's phone.
//
// Rules: docs/PRODUCTION-ORDER-MODULE.md. This file checks who may do it, calls
// the libraries, then refreshes the sheets and writes the audit log.
// ---------------------------------------------------------------------------
import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import type { Env } from "../worker";
import { parseWorkOrderCode, splitWorkOrderCode } from "../../lib/work-order-code";
import type { WorkerWorkOrder, WorkOrderBulkResult, WorkOrderCreateBody, WorkOrderMaterialsBody } from "../../lib/work-order-types";
import { productionOrdersOn } from "../../lib/production-orders-switch";
import { todayYmdMY } from "../../lib/utils";
import { emitAudit } from "../lib/audit";
import { freshReads } from "../lib/db-reads";
import { invalidateProductionListCaches } from "../lib/po-list-cache";
import { requirePermission } from "../lib/rbac";
import { completeStickerBatch } from "../lib/scan-batch";
import { loadWorkersAtDept } from "../lib/scan-gate";
import { invalidateOrderCascadeSnapshots } from "../lib/snapshot";
import { SPARE_DEPT_NAMES, spareDeptName } from "../lib/spare-wip";
import { offerStockToOrders, spareActor } from "../lib/spare-wip-hooks";
import { DEFAULT_ORG_ID, getOrgId } from "../lib/tenant";
import { loadNeed } from "../lib/work-order-need";
import { planReduce, removeCards } from "../lib/work-order-reduce";
import { completeCounts, readCounts } from "../lib/work-order-scan";
import { settleStockPieces } from "../lib/work-order-stock";
import { col, str, type Row } from "../lib/work-order-tables";
import {
  closeWorkOrder, createWorkOrder, findWorkOrder, findWorkOrders, hasOpenCards, isWorkOrderDept, listWorkOrders, loadWorkOrderDetail,
  loadWorkOrderNumbers, loadWorkOrders, openCustomerOrders, openStockOrders, previewMaterials,
  sendWorkOrders, setDueDate, type OrderRow,
} from "../lib/work-orders";
import { applyPoStatusChange, ensurePendingMigrations } from "./production-orders/_helpers";
import { resolveWorkerToken } from "./worker-auth";

const MAX_BULK = 100;
const MAX_DETAILS = 50;
const MAX_NUMBERS = 5000;

const app = new Hono<Env>();
// What is shown right after a save must be what was saved, not a cached read
// from a minute ago (bug class C29).
const rawDbs = new WeakMap<object, D1Database>();
const fresh: MiddlewareHandler<Env> = async (c, next) => {
  const db = freshReads(c.var.DB);
  rawDbs.set(db, c.var.DB);
  c.set("DB", db);
  await next();
};
/** Not approved for the live system yet: nothing can be opened or changed there. */
const switchedOn: MiddlewareHandler<Env> = async (c, next) =>
  productionOrdersOn(new URL(c.req.url).hostname)
    ? next()
    : c.json({ success: false, code: "NOT_AVAILABLE", error: "Production orders are not switched on in this system yet." }, 404);
app.use("*", switchedOn);
app.use("*", fresh);

const readBody = async (c: Context<Env>): Promise<Record<string, unknown>> => {
  const body: unknown = await c.req.json().catch(() => null);
  return body && typeof body === "object" ? (body as Record<string, unknown>) : {};
};
const readIds = (raw: unknown): string[] =>
  Array.isArray(raw) ? [...new Set(raw.filter((x): x is string => typeof x === "string" && x !== ""))] : [];

const isDate = (v: unknown): v is string =>
  typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().startsWith(v);

/** After the save: a stale sheet must not turn a saved order into an error. */
async function refreshSheets(c: Context<Env>, orgId: string): Promise<void> {
  try {
    await invalidateOrderCascadeSnapshots(c.var.DB, orgId, "sales");
    await invalidateProductionListCaches(c, orgId);
  } catch (e) {
    console.error("[work-order] saved, but the sheets could not be refreshed", e);
  }
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------
app.get("/need", async (c) => {
  const denied = await requirePermission(c, "production-orders", "read");
  if (denied) return denied;
  const dept = (c.req.query("dept") ?? "").toUpperCase();
  if (!isWorkOrderDept(dept)) return c.json({ success: false, error: "Pick a department." }, 400);
  const groups = await loadNeed(c.var.DB, getOrgId(c));
  const counts: Record<string, number> = Object.fromEntries(Object.keys(SPARE_DEPT_NAMES).map((d) => [d, 0]));
  const data = [];
  for (const g of groups.values()) {
    const d = g.sample.card.departmentCode;
    if (d in counts) counts[d] += g.row.toMakeQty;
    if (d === dept) data.push(g.row);
  }
  data.sort((a, b) => (a.firstDue ?? "9999").localeCompare(b.firstDue ?? "9999") || a.wipCode.localeCompare(b.wipCode));
  return c.json({ success: true, data, counts });
});

app.get("/", async (c) => {
  const denied = await requirePermission(c, "production-orders", "read");
  if (denied) return denied;
  const status = c.req.query("status") || "open";
  if (!["open", "overdue", "done", "cancelled", "all"].includes(status)) {
    return c.json({ success: false, error: "status must be open, overdue, done, cancelled or all." }, 400);
  }
  const page = Math.max(1, Math.floor(Number(c.req.query("page")) || 1));
  const limit = Math.min(200, Math.max(1, Math.floor(Number(c.req.query("limit")) || 50)));
  const { data, total, counts } = await listWorkOrders(c.var.DB, getOrgId(c), {
    status, page, limit, dept: (c.req.query("dept") ?? "").toUpperCase(), q: (c.req.query("q") ?? "").trim().slice(0, 100),
  });
  return c.json({ success: true, data, total, counts });
});

/** Which production order each card is on, for a reprint. Writes nothing. */
app.post("/numbers", async (c) => {
  const denied = await requirePermission(c, "production-orders", "read");
  if (denied) return denied;
  const ids = readIds((await readBody(c)).jobCardIds);
  if (ids.length > MAX_NUMBERS) return c.json({ success: false, error: `At most ${MAX_NUMBERS} job cards at once.` }, 400);
  return c.json({ success: true, data: await loadWorkOrderNumbers(c.var.DB, getOrgId(c), ids) });
});

/** Many orders at once, for printing. Writes nothing. */
app.post("/details", async (c) => {
  const denied = await requirePermission(c, "production-orders", "read");
  if (denied) return denied;
  const ids = readIds((await readBody(c)).ids);
  if (ids.length === 0) return c.json({ success: false, error: "Pick at least one production order." }, 400);
  if (ids.length > MAX_DETAILS) return c.json({ success: false, error: `At most ${MAX_DETAILS} production orders at once.` }, 400);
  return c.json({ success: true, data: await loadWorkOrders(c.var.DB, getOrgId(c), ids) });
});

/** What lines would need, before the order is opened. Writes nothing. */
app.post("/materials", async (c) => {
  const denied = await requirePermission(c, "production-orders", "read");
  if (denied) return denied;
  const out = await previewMaterials(c.var.DB, getOrgId(c), (await readBody(c)) as unknown as WorkOrderMaterialsBody);
  return out.ok ? c.json({ success: true, data: out.result }) : c.json({ success: false, error: out.error, errors: out.errors }, 400);
});

app.get("/:id", async (c) => {
  const denied = await requirePermission(c, "production-orders", "read");
  if (denied) return denied;
  const data = await loadWorkOrderDetail(c.var.DB, getOrgId(c), c.req.param("id"), c.req.query("materials") !== "0");
  return data ? c.json({ success: true, data }) : c.json({ success: false, error: "Production order not found." }, 404);
});

// ---------------------------------------------------------------------------
// Open, send, cancel
// ---------------------------------------------------------------------------
app.post("/", async (c) => {
  const denied = await requirePermission(c, "production-orders", "create");
  if (denied) return denied;
  const orgId = getOrgId(c);
  const db = c.var.DB;
  const body = (await readBody(c)) as unknown as WorkOrderCreateBody;
  const out = await createWorkOrder(db, { orgId, actor: await spareActor(c), body });
  if (!out.ok) return c.json({ success: false, error: out.error, errors: out.errors }, out.status);
  if (!out.replayed && (out.result.id || out.sentOrders.length > 0)) await refreshSheets(c, orgId);
  for (const o of out.sentOrders) await auditSent(c, o);
  if (!out.replayed && out.result.id) {
    await settleStockPieces(db, orgId).catch((e) => console.error("[work-order] finished extras could not be settled", e));
    // The earlier steps of the extra pieces can use what is in stock, after the
    // customers waiting for the same pieces.
    await offerStockToOrders(c, { wantedBy: out.stockSoIds });
    await emitAudit(c, {
      resource: "work-orders", resourceId: out.result.id, action: "create",
      after: { ...out.result, dept: body.dept, source: body.source, sent: !!body.markSent, jobCardIds: out.cardIds },
    });
  }
  return c.json({ success: true, data: out.result });
});

type Step = { ok: true } | { ok: false; status: 404 | 409; error: string };

const auditSent = (c: Context<Env>, order: OrderRow): Promise<void> =>
  emitAudit(c, {
    resource: "work-orders", resourceId: order.id, action: "send",
    before: { sentAt: order.sentAt || null }, after: { orderNo: order.orderNo, sent: true },
  });

async function send(c: Context<Env>, order: OrderRow): Promise<Step> {
  if (order.cancelled) return { ok: false, status: 409, error: `${order.orderNo} is cancelled.` };
  await sendWorkOrders(c.var.DB, [order], await spareActor(c));
  await auditSent(c, order);
  return { ok: true };
}

/** The unfinished extra pieces, through the normal cancel. "" when they are all
 *  gone; if one is refused the rest stays, and trying again carries on there. */
async function cancelExtras(c: Context<Env>, order: OrderRow, poIds: string[]): Promise<string> {
  for (const poId of poIds) {
    const res = await applyPoStatusChange(c, poId, "CANCELLED");
    if (res.ok) continue;
    // Finished or cancelled by somebody else in the meantime is fine.
    if ((await openStockOrders(c.var.DB, order.id)).includes(poId)) {
      const why = (await res.json().catch(() => null)) as { error?: string } | null;
      return why?.error || "an extra piece could not be cancelled.";
    }
  }
  return "";
}

/** `free` collects the customers' orders that can take stock again; without it
 *  the stock is offered here. */
async function cancel(c: Context<Env>, order: OrderRow, free?: string[]): Promise<Step> {
  if (order.cancelled) return { ok: true };
  const db = c.var.DB;
  await ensurePendingMigrations(db);
  if (!(await hasOpenCards(db, order.id))) {
    return { ok: false, status: 409, error: `${order.orderNo} is finished, so there is nothing left to cancel.` };
  }
  const freed = await openCustomerOrders(db, order.id);
  const refused = await cancelExtras(c, order, await openStockOrders(db, order.id));
  if (refused) return { ok: false, status: 409, error: `${order.orderNo} is not cancelled: ${refused}` };
  await closeWorkOrder(db, order, await spareActor(c));
  // The customers' pieces are waiting again, so they can take stock again.
  if (free) free.push(...freed);
  else await offerStockToOrders(c, { wantedBy: freed });
  await emitAudit(c, {
    resource: "work-orders", resourceId: order.id, action: "cancel",
    before: { cancelled: false }, after: { orderNo: order.orderNo, cancelled: true },
  });
  return { ok: true };
}

/** Take unfinished pieces off. With nothing left the order is cancelled. */
async function reduce(c: Context<Env>, order: OrderRow, body: Record<string, unknown>): Promise<Step | { ok: false; status: 400; error: string }> {
  const db = c.var.DB;
  await ensurePendingMigrations(db);
  const plan = await planReduce(db, order, body);
  if (!plan.ok) return plan;
  if (plan.cards.length + plan.extras.length === 0) return { ok: true };
  if (plan.all) return cancel(c, order);
  const refused = await cancelExtras(c, order, plan.extras.map((p) => p.poId));
  if (refused) return { ok: false, status: 409, error: `Not every piece could be taken off ${order.orderNo}: ${refused}` };
  if (!(await removeCards(db, order, [...plan.cards, ...plan.extras].map((p) => p.cardId)))) {
    return { ok: false, status: 409, error: "Some of these pieces were just finished or are being reported on a phone. Reload and try again." };
  }
  await offerStockToOrders(c, { wantedBy: [...new Set(plan.cards.map((p) => p.poId))] });
  await emitAudit(c, {
    resource: "work-orders", resourceId: order.id, action: "reduce",
    after: { orderNo: order.orderNo, takenOff: [...plan.cards, ...plan.extras].map((p) => ({ poNo: p.poNo, lineNo: p.lineNo, qty: p.qty, jobCardId: p.cardId })) },
  });
  return { ok: true };
}

type Change = (c: Context<Env>, order: OrderRow) => Promise<Step | { ok: false; status: 400; error: string }>;
async function runOne(c: Context<Env>, step: Change): Promise<Response> {
  const orgId = getOrgId(c);
  const order = await findWorkOrder(c.var.DB, orgId, { id: c.req.param("id") ?? "" });
  if (!order) return c.json({ success: false, error: "Production order not found." }, 404);
  const out = await step(c, order);
  if (!out.ok) return c.json({ success: false, error: out.error }, out.status);
  await refreshSheets(c, orgId);
  const [data] = await loadWorkOrders(c.var.DB, orgId, [order.id]);
  return c.json({ success: true, data });
}

app.post("/:id/send", async (c) => {
  const denied = await requirePermission(c, "production-orders", "update");
  if (denied) return denied;
  return runOne(c, send);
});

app.post("/:id/cancel", async (c) => {
  const denied = await requirePermission(c, "production-orders", "update");
  if (denied) return denied;
  return runOne(c, (_, order) => cancel(c, order));
});

app.post("/:id/reduce", async (c) => {
  const denied = await requirePermission(c, "production-orders", "update");
  if (denied) return denied;
  const body = await readBody(c);
  return runOne(c, async (_, order) => {
    if (order.cancelled) {
      // The same request again after it emptied the order.
      const again = (Array.isArray(body.lines) && body.lines.every((l) => l?.qty === 0)) || Array.isArray(body.jobCardIds);
      return again ? { ok: true } : { ok: false, status: 409, error: `${order.orderNo} is cancelled.` };
    }
    return reduce(c, order, body);
  });
});

/** Finish pieces from the office, with the date and who did it. The same save
 *  as on the production sheet, so its lock, materials and labour apply. */
app.post("/:id/complete", async (c) => {
  const denied = await requirePermission(c, "production-orders", "update");
  if (denied) return denied;
  const orgId = getOrgId(c);
  const db = c.var.DB;
  const body = await readBody(c);
  const bad = (error: string) => c.json({ success: false, error }, 400);
  const requestId = str(body.requestId).trim();
  if (!requestId || requestId.length > 100) return bad("requestId is required.");
  const date = body.completedDate;
  if (!isDate(date)) return bad("The completion date must be YYYY-MM-DD.");
  if (date > todayYmdMY()) return bad("The completion date cannot be in the future.");
  const pic1Id = str(body.pic1Id);
  const pic2Id = str(body.pic2Id) || null;
  if (!pic1Id) return bad("Pick who did it (PIC 1).");
  if (pic1Id === pic2Id) return bad("PIC 1 and PIC 2 must be two different people.");
  const counts = readCounts(body.lines);
  if (typeof counts === "string") return bad(counts);
  const order = await findWorkOrder(db, orgId, { id: c.req.param("id") });
  if (!order) return c.json({ success: false, error: "Production order not found." }, 404);
  if (order.cancelled) return c.json({ success: false, error: `${order.orderNo} is cancelled.` }, 409);
  const people = pic2Id ? [pic1Id, pic2Id] : [pic1Id];
  const staff = await db
    .prepare(`SELECT id, status, resignedAt FROM workers WHERE id IN (${people.map(() => "?").join(", ")})`)
    .bind(...people)
    .all<Row>();
  // Somebody who left can still be entered for a day they worked.
  const worked = (staff.results ?? []).filter((w) => w.status === "ACTIVE" || str(col(w, "resigned_at")).slice(0, 10) >= date);
  if (worked.length !== people.length) return bad("Pick people who worked here on that date.");
  const out = await completeCounts(c, {
    orgId, order, workerId: pic1Id, pic2Id, requestId, counts, rawDb: rawDbs.get(db) ?? db,
    office: { date, userId: (c as unknown as { get: (k: string) => string | undefined }).get("userId") ?? null },
  });
  if (!out.ok) return c.json({ success: false, code: out.code, error: out.error }, out.status);
  await emitAudit(c, {
    resource: "work-orders", resourceId: order.id, action: "complete",
    after: { orderNo: order.orderNo, completedDate: date, pic1Id, pic2Id, lines: counts, completed: out.result.completed },
  });
  return c.json({ success: true, data: out.result });
});

/** Send, cancel or re-date many. One order's failure never undoes or stops the
 *  others. */
app.post("/bulk", async (c) => {
  const denied = await requirePermission(c, "production-orders", "update");
  if (denied) return denied;
  const orgId = getOrgId(c);
  const db = c.var.DB;
  const body = await readBody(c);
  const { action } = body;
  const ids = readIds(body.ids);
  if (action !== "send" && action !== "cancel" && action !== "due") {
    return c.json({ success: false, error: "action must be send, cancel or due." }, 400);
  }
  if (ids.length === 0) return c.json({ success: false, error: "Pick at least one production order." }, 400);
  if (ids.length > MAX_BULK) return c.json({ success: false, error: `At most ${MAX_BULK} production orders at once.` }, 400);
  const dueDate = body.dueDate as string | null;
  if (action === "due" && dueDate !== null && !isDate(dueDate)) {
    return c.json({ success: false, error: "The production date must be YYYY-MM-DD, or null for none." }, 400);
  }

  const data: WorkOrderBulkResult = { done: [], failed: [] };
  const found = await findWorkOrders(db, orgId, ids);
  const orders: OrderRow[] = [];
  for (const id of ids) {
    const o = found.get(id);
    if (!o) data.failed.push({ id, orderNo: "", error: "Production order not found." });
    else if (o.cancelled && action !== "cancel") data.failed.push({ id, orderNo: o.orderNo, error: `${o.orderNo} is cancelled.` });
    else orders.push(o);
  }

  if (action === "due" && orders.length > 0) {
    await setDueDate(db, orders.map((o) => o.id), dueDate);
    await Promise.all(orders.map((o) =>
      emitAudit(c, { resource: "work-orders", resourceId: o.id, action: "due-date", after: { orderNo: o.orderNo, dueDate } })));
    data.done.push(...orders.map((o) => o.id));
    return c.json({ success: true, data });
  }

  let left = orders;
  if (action === "send" && orders.length > 1) {
    try {
      await sendWorkOrders(db, orders, await spareActor(c));
      await Promise.all(orders.map((o) => auditSent(c, o)));
      data.done.push(...orders.map((o) => o.id));
      left = [];
    } catch (e) {
      console.error("[work-order] the orders could not be sent together, one by one instead", e);
    }
  }
  const free: string[] = [];
  for (const order of left) {
    const { id, orderNo } = order;
    try {
      const out = action === "send" ? await send(c, order) : await cancel(c, order, free);
      if (out.ok) data.done.push(id);
      else data.failed.push({ id, orderNo, error: out.error });
    } catch (e) {
      console.error(`[work-order] bulk ${action} of ${orderNo} failed`, e);
      data.failed.push({ id, orderNo, error: "This production order could not be saved. Try again." });
    }
  }
  await offerStockToOrders(c, { wantedBy: [...new Set(free)] });
  await refreshSheets(c, orgId);
  return c.json({ success: true, data });
});

// ---------------------------------------------------------------------------
// The worker's phone. /api/worker/* has no office session: the token decides.
// ---------------------------------------------------------------------------
const worker = new Hono<Env>();
// A list of scanned stickers ({ stickers }) completes through the same address.
// It is scanning, not Production Orders, so it stands before the switch.
worker.post("/complete", async (c, next) => {
  const { stickers } = await readBody(c);
  return stickers === undefined ? next() : completeStickerBatch(c, stickers);
});
worker.use("*", switchedOn);
worker.use("*", fresh);

type Phone = { order: OrderRow; lineNo: number | null; workerId: string };
async function openOnPhone(c: Context<Env>, code: unknown): Promise<Phone | Response> {
  const parts = parseWorkOrderCode(String(code ?? "")) ? splitWorkOrderCode(String(code)) : null;
  const [workerId, order] = await Promise.all([
    resolveWorkerToken(c.var.DB, c.req.header("x-worker-token")),
    parts ? findWorkOrder(c.var.DB, DEFAULT_ORG_ID, { token: parts.token }) : null,
  ]);
  if (!workerId) return c.json({ success: false, code: "SIGN_IN", error: "Sign in again." }, 401);
  if (!parts) return c.json({ success: false, code: "NOT_A_SHEET", error: "This is not a production order barcode." }, 400);
  if (!order) return c.json({ success: false, code: "SHEET_GONE", error: "Production order not found." }, 404);
  if (order.cancelled) return c.json({ success: false, code: "SHEET_CANCELLED", error: `${order.orderNo} is cancelled.` }, 409);
  return { order, lineNo: parts.lineNo, workerId };
}

worker.get("/", async (c) => {
  const open = await openOnPhone(c, c.req.query("code"));
  if (open instanceof Response) return open;
  const [[full], here] = await Promise.all([
    loadWorkOrders(c.var.DB, DEFAULT_ORG_ID, [open.order.id]),
    loadWorkersAtDept(c.var.DB, open.order.dept),
  ]);
  if (open.lineNo !== null && !full.lines.some((l) => l.lineNo === open.lineNo)) {
    return c.json({ success: false, code: "SHEET_LINE_GONE", error: `This line was taken off ${full.orderNo}.` }, 409);
  }
  const data: WorkerWorkOrder = {
    orderNo: full.orderNo, dept: full.dept, deptName: spareDeptName(full.dept), lineNo: open.lineNo,
    lines: full.lines.map(({ lineNo, wipCode, partName, sizeLabel, fabricCode, special, qty, doneQty }) =>
      ({ lineNo, wipCode, partName, sizeLabel, fabricCode, special, qty, doneQty })),
    workers: here.filter((w) => w.id !== open.workerId),
  };
  return c.json({ success: true, data });
});

worker.post("/complete", async (c) => {
  const body = await readBody(c);
  const open = await openOnPhone(c, body.code);
  if (open instanceof Response) return open;
  const requestId = String(body.requestId ?? "").trim();
  if (!requestId || requestId.length > 100) return c.json({ success: false, error: "requestId is required." }, 400);
  const pic2Id = str(body.pic2Id) || null;
  if (pic2Id === open.workerId) return c.json({ success: false, error: "The second person must be somebody else." }, 400);
  const counts = readCounts(body.lines);
  if (typeof counts === "string") return c.json({ success: false, error: counts }, 400);
  const out = await completeCounts(c, {
    orgId: DEFAULT_ORG_ID, order: open.order, workerId: open.workerId, pic2Id, requestId, counts, rawDb: rawDbs.get(c.var.DB) ?? c.var.DB,
  });
  if (!out.ok) {
    const { code, error, okDepts, currentDept, cardDept } = out;
    return c.json({ success: false, code, error, okDepts, currentDept, cardDept }, out.status);
  }
  return c.json({ success: true, data: out.result });
});

export { app as workOrdersAdmin, worker as workOrdersWorker };
export default app;
