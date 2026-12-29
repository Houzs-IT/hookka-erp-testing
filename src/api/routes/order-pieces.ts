// ---------------------------------------------------------------------------
// /api/order-pieces — finished pieces standing in WIP: give one to another
// order (Swap), and the list the Damaged line of a stock adjustment picks from.
// Rules and writes: lib/order-pieces.ts.
// ---------------------------------------------------------------------------
import { Hono, type Context } from "hono";
import type { Env } from "../worker";
import { emitAudit } from "../lib/audit";
import { foreignRecordIds, salesOrderScopeSql } from "../lib/customer-scope";
import { listFinishedPieces, loadSwapCandidates, MAX_PAIRS, PIECE_DEPTS, swapPieces } from "../lib/order-pieces";
import { requirePermission } from "../lib/rbac";
import { refreshAfterPieces, spareActor } from "../lib/spare-wip-hooks";
import { getOrgId } from "../lib/tenant";
import { ensurePendingMigrations } from "./production-orders/_helpers";

const app = new Hono<Env>();
// A salesperson sees and moves pieces of their own and unassigned customers'
// orders only (lib/customer-scope.ts). Every other role keeps every order.
const anyForeign = async (c: Context<Env>, ids: string[]): Promise<boolean> =>
  (await foreignRecordIds(c, "job_card", ids)).size > 0;
const notFound = (c: Context<Env>) => c.json({ success: false, error: "Not found" }, 404);
const readBody = async (c: Context<Env>): Promise<Record<string, unknown>> => {
  const body: unknown = await c.req.json().catch(() => null);
  return body && typeof body === "object" ? (body as Record<string, unknown>) : {};
};

app.get("/finished", async (c) => {
  const denied = await requirePermission(c, "production-orders", "read");
  if (denied) return denied;
  const dept = (c.req.query("dept") ?? "").toUpperCase();
  if (dept && !PIECE_DEPTS.includes(dept)) return c.json({ success: false, error: "Pick one of the five shared departments." }, 400);
  const { data, total } = await listFinishedPieces(c.var.DB, getOrgId(c), {
    dept, q: (c.req.query("q") ?? "").trim().slice(0, 100),
    page: Math.max(1, Math.floor(Number(c.req.query("page")) || 1)),
    limit: Math.min(200, Math.max(1, Math.floor(Number(c.req.query("limit")) || 50))),
    scope: await salesOrderScopeSql(c, "po.sales_order_id", "po.consignment_order_id"),
  });
  return c.json({ success: true, data, total });
});

/** What each of these unfinished pieces could take. Saves nothing. */
app.post("/candidates", async (c) => {
  const denied = await requirePermission(c, "production-orders", "read");
  if (denied) return denied;
  const raw = (await readBody(c)).toJobCardIds;
  const ids = Array.isArray(raw) ? [...new Set(raw.filter((x): x is string => typeof x === "string" && x !== ""))] : [];
  if (ids.length === 0) return c.json({ success: false, error: "Pick at least one piece." }, 400);
  if (ids.length > MAX_PAIRS) return c.json({ success: false, error: `At most ${MAX_PAIRS} pieces at once.` }, 400);
  if (await anyForeign(c, ids)) return notFound(c);
  const data = await loadSwapCandidates(c.var.DB, getOrgId(c), ids);
  const foreign = await foreignRecordIds(c, "job_card", data.flatMap((d) => d.from.map((f) => f.jobCardId)));
  return c.json({ success: true, data: data.map((d) => ({ ...d, from: d.from.filter((f) => !foreign.has(f.jobCardId)) })) });
});

app.post("/swap", async (c) => {
  const denied = await requirePermission(c, "production-orders", "update");
  if (denied) return denied;
  const body = await readBody(c);
  // Every card named, on either side; a longer list is refused by swapPieces.
  if (Array.isArray(body.pairs) && body.pairs.length <= MAX_PAIRS) {
    const named = body.pairs.flatMap((p) => [String(p?.toJobCardId ?? ""), String(p?.fromJobCardId ?? "")]);
    if (await anyForeign(c, named)) return notFound(c);
  }
  await ensurePendingMigrations(c.var.DB);
  const out = await swapPieces(c.var.DB, { orgId: getOrgId(c), actor: await spareActor(c), requestId: body.requestId, pairs: body.pairs });
  if (!out.ok) return c.json({ success: false, error: out.error, errors: out.errors }, out.status);
  if (!out.replayed) {
    await Promise.all(out.moves.flatMap((m) => [
      emitAudit(c, {
        resource: m.from.docType, resourceId: m.from.docId, action: "piece-given",
        after: { note: `Piece given to ${m.to.docNo}`, wipCode: m.wipCode, qty: m.qty, from: m.from.poNo, to: m.to.poNo },
      }),
      emitAudit(c, {
        resource: m.to.docType, resourceId: m.to.docId, action: "piece-taken",
        after: { note: `Piece taken from ${m.from.docNo}`, wipCode: m.wipCode, qty: m.qty, from: m.from.poNo, to: m.to.poNo },
      }),
    ]));
    await refreshAfterPieces(c, out.moves.flatMap((m) => [m.from.id, m.to.id]), out.moves.map((m) => m.from.id));
  }
  return c.json({ success: true, data: out.result, replayed: out.replayed });
});

export default app;
