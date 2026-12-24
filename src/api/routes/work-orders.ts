// ---------------------------------------------------------------------------
// /api/work-orders — the Production Order document (PRD-YYMM-NNN), and
// /api/worker/work-order — the same document on the worker's phone.
//
// Rules: docs/PRODUCTION-ORDER-MODULE.md. This file checks who may do it, calls
// the libraries, then refreshes the sheets and writes the audit log.
// ---------------------------------------------------------------------------
import { Hono } from "hono";
import type { Context } from "hono";
import type { Env } from "../worker";
import { parseWorkOrderCode, splitWorkOrderCode } from "../../lib/work-order-code";
import type { WorkerWorkOrder, WorkOrderBulkResult, WorkOrderCreateBody } from "../../lib/work-order-types";
import { emitAudit } from "../lib/audit";
import { freshReads } from "../lib/db-reads";
import { invalidateProductionListCaches } from "../lib/po-list-cache";
import { requirePermission } from "../lib/rbac";
import { invalidateOrderCascadeSnapshots } from "../lib/snapshot";
import { SPARE_DEPT_NAMES, spareDeptName } from "../lib/spare-wip";
import { offerStockToOrders, spareActor } from "../lib/spare-wip-hooks";
import { DEFAULT_ORG_ID, getOrgId } from "../lib/tenant";
import { loadNeed } from "../lib/work-order-need";
import { completeCounts, readCounts } from "../lib/work-order-scan";
import { settleStockPieces } from "../lib/work-order-stock";
import {
  closeWorkOrder, createWorkOrder, findWorkOrder, hasOpenCards, isWorkOrderDept, listWorkOrders, loadWorkOrderDetail,
  loadWorkOrderNumbers, loadWorkOrders, openCustomerOrders, openStockOrders, sendWorkOrder, type OrderRow,
} from "../lib/work-orders";
import { applyPoStatusChange, ensurePendingMigrations } from "./production-orders/_helpers";
import { resolveWorkerToken } from "./worker-auth";

const MAX_BULK = 100;
const MAX_DETAILS = 50;
const MAX_NUMBERS = 5000;

const app = new Hono<Env>();
// What is shown right after a save must be what was saved, not a cached read
// from a minute ago (bug class C29).
app.use("*", async (c, next) => {
  c.set("DB", freshReads(c.var.DB));
  await next();
});

const readBody = async (c: Context<Env>): Promise<Record<string, unknown>> => {
  const body: unknown = await c.req.json().catch(() => null);
  return body && typeof body === "object" ? (body as Record<string, unknown>) : {};
};
const readIds = (raw: unknown): string[] =>
  Array.isArray(raw) ? [...new Set(raw.filter((x): x is string => typeof x === "string" && x !== ""))] : [];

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
  if (!["open", "done", "cancelled", "all"].includes(status)) {
    return c.json({ success: false, error: "status must be open, done, cancelled or all." }, 400);
  }
  const page = Math.max(1, Math.floor(Number(c.req.query("page")) || 1));
  const limit = Math.min(200, Math.max(1, Math.floor(Number(c.req.query("limit")) || 50)));
  const { data, total } = await listWorkOrders(c.var.DB, getOrgId(c), {
    status, page, limit, dept: (c.req.query("dept") ?? "").toUpperCase(), q: (c.req.query("q") ?? "").trim().slice(0, 100),
  });
  return c.json({ success: true, data, total });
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

app.get("/:id", async (c) => {
  const denied = await requirePermission(c, "production-orders", "read");
  if (denied) return denied;
  const data = await loadWorkOrderDetail(c.var.DB, getOrgId(c), c.req.param("id"));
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
  await sendWorkOrder(c.var.DB, order, await spareActor(c));
  await auditSent(c, order);
  return { ok: true };
}

async function cancel(c: Context<Env>, order: OrderRow): Promise<Step> {
  if (order.cancelled) return { ok: true };
  const db = c.var.DB;
  await ensurePendingMigrations(db);
  if (!(await hasOpenCards(db, order.id))) {
    return { ok: false, status: 409, error: `${order.orderNo} is finished, so there is nothing left to cancel.` };
  }
  const freed = await openCustomerOrders(db, order.id);
  // The unfinished extra pieces first, through the normal cancel. If one is
  // refused the order stays open, and cancelling again carries on from there.
  for (const poId of await openStockOrders(db, order.id)) {
    const res = await applyPoStatusChange(c, poId, "CANCELLED");
    if (res.ok) continue;
    // Finished or cancelled by somebody else in the meantime is fine.
    if ((await openStockOrders(db, order.id)).includes(poId)) {
      const why = (await res.json().catch(() => null)) as { error?: string } | null;
      return { ok: false, status: 409, error: `${order.orderNo} is not cancelled: ${why?.error || "an extra piece could not be cancelled."}` };
    }
  }
  await closeWorkOrder(db, order, await spareActor(c));
  // The customers' pieces are waiting again, so they can take stock again.
  await offerStockToOrders(c, { wantedBy: freed });
  await emitAudit(c, {
    resource: "work-orders", resourceId: order.id, action: "cancel",
    before: { cancelled: false }, after: { orderNo: order.orderNo, cancelled: true },
  });
  return { ok: true };
}

const STEPS = { send, cancel };

async function runOne(c: Context<Env>, step: keyof typeof STEPS): Promise<Response> {
  const orgId = getOrgId(c);
  const order = await findWorkOrder(c.var.DB, orgId, { id: c.req.param("id") ?? "" });
  if (!order) return c.json({ success: false, error: "Production order not found." }, 404);
  const out = await STEPS[step](c, order);
  if (!out.ok) return c.json({ success: false, error: out.error }, out.status);
  await refreshSheets(c, orgId);
  const [data] = await loadWorkOrders(c.var.DB, orgId, [order.id]);
  return c.json({ success: true, data });
}

app.post("/:id/send", async (c) => {
  const denied = await requirePermission(c, "production-orders", "update");
  if (denied) return denied;
  return runOne(c, "send");
});

app.post("/:id/cancel", async (c) => {
  const denied = await requirePermission(c, "production-orders", "update");
  if (denied) return denied;
  return runOne(c, "cancel");
});

/** Send or cancel many. Each order is saved on its own: one failure never
 *  undoes or stops the others. */
app.post("/bulk", async (c) => {
  const denied = await requirePermission(c, "production-orders", "update");
  if (denied) return denied;
  const orgId = getOrgId(c);
  const body = await readBody(c);
  const action = body.action;
  const ids = readIds(body.ids);
  if (action !== "send" && action !== "cancel") return c.json({ success: false, error: "action must be send or cancel." }, 400);
  if (ids.length === 0) return c.json({ success: false, error: "Pick at least one production order." }, 400);
  if (ids.length > MAX_BULK) return c.json({ success: false, error: `At most ${MAX_BULK} production orders at once.` }, 400);
  const data: WorkOrderBulkResult = { done: [], failed: [] };
  for (const id of ids) {
    let orderNo = "";
    try {
      const order = await findWorkOrder(c.var.DB, orgId, { id });
      if (!order) {
        data.failed.push({ id, orderNo, error: "Production order not found." });
        continue;
      }
      orderNo = order.orderNo;
      const out = await STEPS[action](c, order);
      if (out.ok) data.done.push(id);
      else data.failed.push({ id, orderNo, error: out.error });
    } catch (e) {
      console.error(`[work-order] bulk ${action} of ${orderNo || id} failed`, e);
      data.failed.push({ id, orderNo, error: "This production order could not be saved. Try again." });
    }
  }
  await refreshSheets(c, orgId);
  return c.json({ success: true, data });
});

// ---------------------------------------------------------------------------
// The worker's phone. /api/worker/* has no office session: the token decides.
// ---------------------------------------------------------------------------
const worker = new Hono<Env>();
const rawDbs = new WeakMap<object, D1Database>();
worker.use("*", async (c, next) => {
  const db = freshReads(c.var.DB);
  rawDbs.set(db, c.var.DB);
  c.set("DB", db);
  await next();
});

type Phone = { order: OrderRow; lineNo: number | null; workerId: string };
async function openOnPhone(c: Context<Env>, code: unknown): Promise<Phone | Response> {
  const parts = parseWorkOrderCode(String(code ?? "")) ? splitWorkOrderCode(String(code)) : null;
  const [workerId, order] = await Promise.all([
    resolveWorkerToken(c.var.DB, c.req.header("x-worker-token")),
    parts ? findWorkOrder(c.var.DB, DEFAULT_ORG_ID, { token: parts.token }) : null,
  ]);
  if (!workerId) return c.json({ success: false, error: "Sign in again." }, 401);
  if (!parts) return c.json({ success: false, error: "This is not a production order barcode." }, 400);
  if (!order) return c.json({ success: false, error: "Production order not found." }, 404);
  if (order.cancelled) return c.json({ success: false, error: `${order.orderNo} is cancelled.` }, 409);
  return { order, lineNo: parts.lineNo, workerId };
}

worker.get("/", async (c) => {
  const open = await openOnPhone(c, c.req.query("code"));
  if (open instanceof Response) return open;
  const [full] = await loadWorkOrders(c.var.DB, DEFAULT_ORG_ID, [open.order.id]);
  const data: WorkerWorkOrder = {
    orderNo: full.orderNo, dept: full.dept, deptName: spareDeptName(full.dept), lineNo: open.lineNo,
    lines: full.lines.map(({ lineNo, wipCode, partName, sizeLabel, fabricCode, special, qty, doneQty }) =>
      ({ lineNo, wipCode, partName, sizeLabel, fabricCode, special, qty, doneQty })),
  };
  return c.json({ success: true, data });
});

worker.post("/complete", async (c) => {
  const body = await readBody(c);
  const open = await openOnPhone(c, body.code);
  if (open instanceof Response) return open;
  const requestId = String(body.requestId ?? "").trim();
  if (!requestId || requestId.length > 100) return c.json({ success: false, error: "requestId is required." }, 400);
  const counts = readCounts(body.lines);
  if (typeof counts === "string") return c.json({ success: false, error: counts }, 400);
  const out = await completeCounts(c, {
    orgId: DEFAULT_ORG_ID, order: open.order, workerId: open.workerId, requestId, counts, rawDb: rawDbs.get(c.var.DB) ?? c.var.DB,
  });
  if (!out.ok) return c.json({ success: false, code: out.code, error: out.error }, out.status);
  return c.json({ success: true, data: out.result });
});

export { app as workOrdersAdmin, worker as workOrdersWorker };
export default app;
