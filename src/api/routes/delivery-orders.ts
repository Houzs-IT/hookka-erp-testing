// ---------------------------------------------------------------------------
// D1-backed delivery-orders route.
//
// Mirrors the old src/api/routes/delivery-orders.ts response shape so the SPA
// frontend doesn't need any changes. `items` is returned as a nested array
// joined from delivery_order_items. JSON columns (`fgUnitIds`,
// `proofOfDelivery`) are parsed on read and stringified on write.
//
// Phase coverage: full CRUD (phase 3) + the phase-4 stocking cascade —
// fg_units stamping on LOADED, FIFO COGS + SO status cascade + auto-
// invoice on DELIVERED, and the LOADED → DRAFT reversal that unstamps
// fg_units when the operator reopens the DO. The header used to flag
// these as deferred but the work landed; only the comment was stale.
// ---------------------------------------------------------------------------
import { ordersToDeliver } from "../lib/orders-needed";
import { loadDeadStockOrderIds } from "../lib/dead-stock-marks";
import { groupSoDos } from "../../lib/so-sent-dos";
import { loadUnappliedCustomerAdvancesUntimed } from "../lib/customer-advances";
import { loadOverdueLocks, overdueLockBody } from "../lib/overdue-lock";
import { fewTrips, freshReads } from "../lib/db-reads";
import { loadStayedQty, markNothingToInvoice } from "../lib/do-all-returned";
import { cameBackRefusal, restCameBackRefusal } from "../../lib/delivery-return-qty";
import { availableQty } from "../../lib/convert-chain";
import { isDoPickFor, loadDoPickList, loadDoPickListForSo, type DoPickFor } from "../lib/do-pick-list";
import { casGuardSql, isCasMiss, staleStatusMessage } from "../lib/status-cas";
import { ensureStockOrderSchema } from "../lib/stock-orders";
import { podAfterUndo } from "../../lib/pod-history";
import { DO_STATUS_LABEL } from "../../lib/status-labels";
import { Hono } from "hono";
import { allWordsClause } from "../lib/search-words-sql";
import type { Context } from "hono";
import type { Env } from "../worker";
import {
  // loadDoValueMap is referenced in the comments below (it's the resolver this
  // file's pricing mirrors) but every call here goes through the cached variant.
  // The dead import blocked the commit hook; it's still imported where it's
  // genuinely used (lib/delivery-agent.ts).
  loadDoValueMapCached,
  loadPoValueMap,
} from "../lib/do-value";
import { requireAnyRead, requirePermission, requireReadOrDashboardTab } from "../lib/rbac";
import { idempotent } from "../lib/idempotency";
import { customerScopeSql, salesOrderScopeSql, isCustomerScoped, denyForeignRecord, foreignRecordIds, denyForeignSourceOrders } from "../lib/customer-scope";
import { DO_STATUS_BATCH } from "../../lib/bulk-do-status";
import { getOrgId } from "../lib/tenant";
import { runWatched } from "../lib/entity-audit";
import { deliveryOrderWatch } from "../lib/entity-audit-routes";
import { emitRequest } from "../lib/observability";
import { emitAudit } from "../lib/audit";
import { checkDeliveryOrderLocked, issuedNotesOnInvoice } from "../lib/lock-helpers";
import {
  nextInvoiceNo,
  buildInvoiceVoidStatements,
  type InvoiceRow,
} from "./invoices";
import { actorFromUserId } from "../lib/fg-stock-events";
import { createPackingListCore } from "./packing-lists";
import { fetchFilteredPOs, attachCustomerSO } from "./production-orders";
import {
  buildReadyPlanning,
  type ReadyPlanningPO,
  type ReadyPORow,
} from "../../lib/delivery-pipeline";
import {
  groupPosByCustomerHub,
  projectCreditFailure,
} from "../lib/pl-first-grouping";
import {
  ensureDoPartialInvoiceColumns,
  loadDoBillingState,
  doBillingRefusal,
} from "../lib/do-partial-invoice";
// Server-side render of the SAME unified DO / Invoice the FE downloads and
// e-mails. Workers-pure (pdf-lib), so the pure-backend notice path (a
// transition with no client render) produces the identical document instead
// of the simplified branded fallback. buildSimpleTablePdf stays the ULTIMATE
// fallback if the unified render ever throws on Workers.
import { getOrCreateQrToken, qrScanUrl } from "../lib/do-qr-token";
import {
  ensurePodPhotosTable,
  listPodPhotos,
  MAX_POD_PHOTOS,
  podPhotoProblem,
} from "../lib/pod-photos";
import { parseStatusList, startOfMonthMYT } from "../../lib/delivery-list-filters";
// Company office number — the driver-contact fallback on dispatch notices
// (owner rule: no driver phone on file → give the company's number).


import {
  loadHubStateMap,
  loadDoInvoiceMap,
  loadProductM3Map,
  loadRepairScopeByPo,
  rowToOrderList,
  buildDoDeliveredSoAndInvoice,
  fetchOrderWithItems,
  loadServiceOrderHubMeta,
  createDeliveryOrderForPOs,
  computeDoPrintExtras,
  noPriceHold,
  ensureNotifyEmailColumns,
  ensureDeliveryIncompleteColumn,
  queueDoCustomerNotice,
  applyDeliveryOrderUpdate,
  readAheadOfScan,
  fireCustomerNoticeBestEffort,
  buildDoUndeliverStatements,
  SO_DO_STAMP_HANDBACK_SQL,
  validateDoComposition,
  parseJson,
} from "./delivery-orders/_helpers";
import { findReviveRefusal, type RevivableDo } from "./delivery-orders/_revive";
import type {
  DeliveryOrderRow,
  DeliveryOrderItemRow,
  DoCreateOutcome,
} from "./delivery-orders/_helpers";

// Re-export the helpers that external modules / tests import from this route
// module, so importers of ".../delivery-orders" keep working with no changes.
export {
  fireCustomerNoticeBestEffort,
  loadHubStateMap,
  loadProductM3Map,
  resolveDoSalesOrderIds,
  computeDoInvoiceLines,
  loadServiceOrderHubMeta,
  ensureDeliveryIncompleteColumn,
  queueDoCustomerNotice,
  applyDeliveryOrderUpdate,
  readAheadOfScan,
  // invoices.ts calls this on void / DRAFT-delete to hand the DO (and its SOs)
  // back for re-invoicing. Re-exported here because invoices.ts reaches this
  // module via the existing call-time `import("./delivery-orders")` cycle-break.
  buildInvoiceDeathReleaseStatements,
  resolveSalesOrderDoIds,
  reclaimVoidedInvoiceNo,
  cancelledInvoiceDateForDo,
} from "./delivery-orders/_helpers";

const app = new Hono<Env>();

// GET /api/delivery-orders — list all, nested items
//
// Opt-in pagination via ?page=N&limit=M. When either is supplied, SQL
// LIMIT/OFFSET is applied and delivery_order_items is scoped to the
// page's DO IDs. Default limit=50, cap=500. Omitting both params returns
// the full list (backward compatible).
//
// ?includeArchive=true — phase-5 historical toggle. delivery_orders has
// no archive table (phase 5 only archives production + sales), so this
// flag is currently a no-op here — accepted for API symmetry with the
// other three list endpoints but never changes the result set. Left as
// a param so callers can pass the same query string uniformly.
app.get("/", async (c) => {
  // RBAC gate — listing DOs requires delivery-orders:read. The five-step progress of a
  // service case reads status and dates only, so handling cases is enough for that.
  const fields = c.req.query("fields");
  const denied = fields === "case-pipeline"
    ? await requireAnyRead(c, ["delivery-orders", "service-cases"])
    : await requirePermission(c, "delivery-orders", "read");
  if (denied) return denied;

  const db = c.var.DB;
  const orgId = getOrgId(c);
  const pageParam = c.req.query("page");
  const limitParam = c.req.query("limit");
  const paginate = pageParam !== undefined || limitParam !== undefined;

  // Owner 2026-08-05: "如果是 DO，他会看到那一整张单的东西。所以基本上只要那张单
  // 上有他的顾客，他就可以直接看完整张 DO."
  //
  // So the unit of visibility is the DOCUMENT, not the line. Narrow the ORDERS
  // and then keep every line of the orders that survive — filtering lines would
  // hand someone half a delivery note and a total that does not add up.
  const doScope = await customerScopeSql(c, "customerId");
  const doClause = doScope.clause ? ` AND ${doScope.clause}` : "";

  // ── ?fields=case-pipeline&scope=<soIds> — its OWN narrow read ────────────
  //
  // perf 2026-08-13 (BUG-2026-08-13-022). The Service Case detail page fetched
  // this endpoint BARE — 1.07 MB / ~393 DOs (PERF-BACKLOG P6) — so a five-step
  // stepper could read at most a handful of rows. Its sibling production-order
  // fetch three lines below it was scoped in BUG-2026-08-13-003; this one was
  // missed (audit finding D1).
  //
  // computeCasePipeline (src/lib/case-pipeline.ts) is the ONLY consumer of that
  // response on the page — verified by call chain, not by grep: `doResp` appears
  // at exactly three lines in service-cases/detail.tsx (the hook, the `dos:`
  // argument, and the useMemo dep). The helper reads five fields
  // ({salesOrderId, status, createdAt, dispatchedAt, deliveredAt}, plus `id` for
  // React keys) and its FIRST act (case-pipeline.ts:131) is
  // `input.dos.filter(d => !!d.salesOrderId && svIds.has(d.salesOrderId))` —
  // exactly the filter `scope=` applies in SQL.
  //
  // Output identity, by construction:
  //   • rowToOrderList emits `salesOrderId: row.salesOrderId ?? ""`, so a NULL
  //     became "" and was dropped by the `!!d.salesOrderId` guard. `IN (...)`
  //     drops NULL the same way, and no caller can pass "" (empty ids are
  //     filtered out below). Multi-SO DOs carry a NULL salesOrderId (the POST
  //     leaves it unset — see resolveDoSalesOrderIds) and were ALREADY invisible
  //     to this stepper; that is unchanged, deliberately, because changing it
  //     would move the pipeline's dates.
  //   • the four remaining values are straight passthroughs in rowToOrder:
  //     `status`, `dispatchedAt`, `deliveredAt` raw (null preserved) and
  //     `createdAt: row.createdAt ?? ""` — reproduced verbatim below.
  //   • ROW ORDER is irrelevant here and does not need reproducing: the helper
  //     folds these rows only through `earliest()` / `latest()` over the whole
  //     set (case-pipeline.ts:186-190). The ORDER BY is kept anyway so the
  //     payload is stable between calls.
  //   • the customer-scope clause is applied identically, so a customer-scoped
  //     user sees the same subset it saw after the client-side filter.
  //
  // Deliberately NOT snapshot-cached: this is a handful of rows off an indexed
  // equality filter, and a snapshot keyed per scope-set would be a new cache
  // that invalidates on every delivery_orders write for no benefit.
  if (c.req.query("fields") === "case-pipeline") {
    const scopeIds = (c.req.query("scope") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    // No scope → no rows. This projection exists only for the scoped read; a
    // bare `?fields=case-pipeline` must never silently become the whole-org
    // pull this replaces.
    if (scopeIds.length === 0) {
      return c.json({ success: true, data: [], total: 0 });
    }
    const holes = scopeIds.map(() => "?").join(", ");
    const res = await db
      .prepare(
        `SELECT id, salesOrderId, status, created_at, dispatchedAt, deliveredAt
           FROM delivery_orders
          WHERE orgId = ? AND salesOrderId IN (${holes})${doClause}
          ORDER BY created_at DESC`,
      )
      .bind(orgId, ...scopeIds, ...doScope.binds)
      .all<Record<string, unknown>>();
    // Dual-keyed reads: the pg shim camelCases columns, but never assume it.
    const g = (r: Record<string, unknown>, camel: string, snake: string) =>
      r[camel] ?? r[snake];
    const data = (res.results ?? []).map((r) => ({
      id: String(g(r, "id", "id") ?? ""),
      salesOrderId: String(g(r, "salesOrderId", "sales_order_id") ?? ""),
      status: g(r, "status", "status") as string,
      createdAt: String(g(r, "createdAt", "created_at") ?? ""),
      dispatchedAt: (g(r, "dispatchedAt", "dispatched_at") ?? null) as string | null,
      deliveredAt: (g(r, "deliveredAt", "delivered_at") ?? null) as string | null,
    }));
    return c.json({ success: true, data, total: data.length });
  }

  // ?fields=pick — the "choose a delivery order" lists (../lib/do-pick-list).
  if (c.req.query("fields") === "pick") {
    const salesOrderId = c.req.query("salesOrderId");
    const pickFor = c.req.query("for");
    if (!salesOrderId && !isDoPickFor(pickFor)) {
      return c.json({ success: false, error: "Say which delivery orders: salesOrderId, or for=invoice, return or search" }, 400);
    }
    await ensureDeliveryIncompleteColumn(db);
    // Fresh, or a delivery order marked delivered a moment ago is not offered.
    const fresh = freshReads(db);
    const data = salesOrderId
      ? await loadDoPickListForSo(fresh, orgId, doScope, salesOrderId)
      : await loadDoPickList(fresh, orgId, doScope, pickFor as DoPickFor);
    return c.json({ success: true, data, total: data.length });
  }

  if (!paginate) {
    const [orders, items, valueMap] = await Promise.all([
      db
        .prepare(`SELECT * FROM delivery_orders WHERE orgId = ?${doClause} ORDER BY created_at DESC`)
        .bind(orgId, ...doScope.binds)
        .all<DeliveryOrderRow>(),
      db
        .prepare(
          `SELECT * FROM delivery_order_items WHERE orgId = ?${
            doScope.clause
              ? ` AND deliveryOrderId IN (SELECT id FROM delivery_orders WHERE orgId = ? AND ${doScope.clause})`
              : ""
          }`,
        )
        .bind(orgId, ...(doScope.clause ? [orgId, ...doScope.binds] : []))
        .all<DeliveryOrderItemRow>(),
      loadDoValueMapCached(db, orgId, c),
    ]);
    const itemRows = items.results ?? [];
    const orderRows = orders.results ?? [];
    const [m3Map, hubStateMap, invoiceMap, repairScopeByPo] = await Promise.all([
      loadProductM3Map(db, itemRows.map((i) => i.productCode)),
      loadHubStateMap(db, orderRows.map((o) => o.hubId)),
      loadDoInvoiceMap(db, orgId),
      loadRepairScopeByPo(db, itemRows.map((i) => i.productionOrderId)),
    ]);
    // De-quadratic (2026-06-04): group items by deliveryOrderId ONCE so each
    // rowToOrderList gets only its own items instead of re-scanning ALL items
    // (rowToOrder + rowToOrderList each filter the full array per row). GET
    // /api/delivery-orders was P95 10-19s — this O(orders × items) scan was a
    // top driver. Output byte-identical: the per-row filters still run, over a
    // pre-narrowed list.
    const itemsByDO = new Map<string, DeliveryOrderItemRow[]>();
    for (const it of itemRows) {
      const arr = itemsByDO.get(it.deliveryOrderId);
      if (arr) arr.push(it);
      else itemsByDO.set(it.deliveryOrderId, [it]);
    }
    const data = orderRows.map((o) => {
      const order = rowToOrderList(o, itemsByDO.get(o.id) ?? [], m3Map, hubStateMap, repairScopeByPo);
      order.valueSen = valueMap.get(o.id) ?? 0;
      order.invoiceNo = invoiceMap.get(o.id) ?? "";
      return order;
    });
    await markNothingToInvoice(db, data);
    return c.json({ success: true, data, total: data.length });
  }

  const page = Math.max(1, parseInt(pageParam ?? "1", 10) || 1);
  const rawLimit = parseInt(limitParam ?? "50", 10) || 50;
  // Search term resolved before `limit` so an active search can lift the page
  // cap and return every match in one shot (the delivery page sends a high
  // limit while searching so results aren't trapped on page 2/3).
  const dq = (c.req.query("search") || c.req.query("q") || "").trim();
  const limit = Math.min(dq ? 2000 : 500, Math.max(1, rawLimit));
  const offset = (page - 1) * limit;

  // Optional search (?search= / ?q=). Matches the operator's real lookup keys,
  // not just DO no. + customer name: our company SO, customer PO, and vehicle
  // plate live on delivery_orders; the per-line SO numbers and the customer's
  // own SO / Reference live on the items and their sales_orders (a DO can span
  // several SOs), so those go through an EXISTS subquery. Fires only when a
  // term is present, so the unsearched list path is byte-identical to before.
  let dWhere = "";
  let dBinds: string[] = [];
  // Multi-word (2026-11-08, ../lib/search-words-sql): every word must match
  // one of these keys; a one-word term binds exactly as before.
  if (dq) {
    const s = allWordsClause(
      dq,
      "(do_no ILIKE ? OR customer_name ILIKE ? OR company_so ILIKE ?" +
        " OR company_so_id ILIKE ? OR customer_po_id ILIKE ? OR vehicle_no ILIKE ?" +
        " OR EXISTS (SELECT 1 FROM delivery_order_items di" +
        " LEFT JOIN sales_orders so2 ON so2.company_so_id = di.sales_order_no" +
        " WHERE di.delivery_order_id = delivery_orders.id" +
        " AND (di.sales_order_no ILIKE ? OR so2.customer_po_id ILIKE ?" +
        " OR so2.customer_so_id ILIKE ? OR so2.reference ILIKE ?)))",
    );
    dWhere = ` AND ${s.clause}`;
    dBinds = s.binds;
  }
  // ?status=DRAFT,LOADED — the delivery page's stage tabs fetch ONLY their own
  // statuses (2026-09-22). Before this, every tab paged through the newest 200
  // DOs of EVERY status and filtered in the browser, so "Delivered" showed just
  // the delivered rows that happened to fall inside that window, and the page
  // count counted every status. Bound, never interpolated; an unknown value
  // simply matches nothing.
  const statusList = parseStatusList(c.req.query("status"));
  if (statusList.length > 0) {
    dWhere += ` AND status IN (${statusList.map(() => "?").join(", ")})`;
    dBinds.push(...statusList);
  }
  // Same customer scope as the unpaginated path above (doClause).
  dWhere += doClause;
  dBinds.push(...doScope.binds);

  const [countRes, pageRes] = await Promise.all([
    db
      .prepare(`SELECT COUNT(*) AS n FROM delivery_orders WHERE orgId = ?${dWhere}`)
      .bind(orgId, ...dBinds)
      .first<{ n: number }>(),
    db
      .prepare(
        `SELECT * FROM delivery_orders WHERE orgId = ?${dWhere} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      )
      .bind(orgId, ...dBinds, limit, offset)
      .all<DeliveryOrderRow>(),
  ]);
  const total = countRes?.n ?? 0;
  const orderRows = pageRes.results ?? [];

  let items: DeliveryOrderItemRow[] = [];
  if (orderRows.length > 0) {
    const ids = orderRows.map((o) => o.id);
    const placeholders = ids.map(() => "?").join(",");
    const itemsRes = await db
      .prepare(
        `SELECT * FROM delivery_order_items WHERE orgId = ? AND deliveryOrderId IN (${placeholders})`,
      )
      .bind(orgId, ...ids)
      .all<DeliveryOrderItemRow>();
    items = itemsRes.results ?? [];
  }
  const [m3Map, hubStateMap, valueMap, invoiceMap, repairScopeByPo] =
    await Promise.all([
      loadProductM3Map(db, items.map((i) => i.productCode)),
      loadHubStateMap(db, orderRows.map((o) => o.hubId)),
      loadDoValueMapCached(db, orgId, c),
      loadDoInvoiceMap(db, orgId),
      loadRepairScopeByPo(db, items.map((i) => i.productionOrderId)),
    ]);
  // De-quadratic: same per-DO grouping as the full-list branch above.
  const itemsByDO = new Map<string, DeliveryOrderItemRow[]>();
  for (const it of items) {
    const arr = itemsByDO.get(it.deliveryOrderId);
    if (arr) arr.push(it);
    else itemsByDO.set(it.deliveryOrderId, [it]);
  }
  const data = orderRows.map((o) => {
    const order = rowToOrderList(o, itemsByDO.get(o.id) ?? [], m3Map, hubStateMap, repairScopeByPo);
    order.valueSen = valueMap.get(o.id) ?? 0;
    order.invoiceNo = invoiceMap.get(o.id) ?? "";
    return order;
  });
  await markNothingToInvoice(db, data);
  return c.json({ success: true, data, page, limit, total });
});

// ---------------------------------------------------------------------------
// GET /api/delivery-orders/stats — whole-dataset status bucket counts.
//
// Returns { byStatus: Record<string, number>, total }. Used by the delivery
// list page summary cards + tab badges so counts reflect the full table
// rather than only the current paginated page. Registered BEFORE /:id
// (Hono route ordering: static routes before wildcards).
// ---------------------------------------------------------------------------
app.get("/stats", async (c) => {
  // RBAC gate — stats are aggregate reads of the same data, gated identically.
  // A role whose dashboard Sales tab reads it (Order Pipeline card) passes too,
  // see DASHBOARD_TABS_BY_ROLE in role-policy.ts.
  const denied = await requireReadOrDashboardTab(c, "delivery-orders", "sales");
  if (denied) return denied;

  const orgId = getOrgId(c);

  // The snapshot is keyed by org, so a scoped caller must not read it (or the
  // tab totals would be everybody's) and must not write into it. Same reason
  // the Sales Orders cards were showing 1,229 over an empty grid.
  const statsScope = await customerScopeSql(c, "customerId");
  const scopeAnd = statsScope.clause ? ` AND ${statsScope.clause}` : "";

  // "Delivered (MTD)" card (2026-09-22). Deliberately OUTSIDE the snapshot: the
  // snapshot is keyed by the data signature, not by the date, so a month
  // rollover would never invalidate it. One COUNT; deliveredAt is ISO TEXT, so
  // the string compare is exact. INVOICED counts too — an invoiced DO is still
  // a delivered DO (the Delivered tab's rule). Was counted in the browser off
  // the paginated browse page, which no longer holds delivered rows on any
  // other tab.
  const mtdRow = await c.var.DB.prepare(
    `SELECT COUNT(*) AS n FROM delivery_orders
      WHERE orgId = ? AND status IN ('DELIVERED', 'INVOICED') AND deliveredAt >= ?${scopeAnd}`,
  )
    .bind(orgId, startOfMonthMYT(), ...statsScope.binds)
    .first<{ n: number }>();
  const deliveredMtd = Number(mtdRow?.n ?? 0);

  // PR 3 (2026-05-20) — cache-aside snapshot. See lib/delivery-snapshot.ts
  // for the architecture. Mirror of the pattern in routes/dashboard-overview.ts.
  if (!statsScope.clause) {
    const { readDeliveryStatsSnapshot, getDeliveryStatsSignature, isSnapshotFresh } =
      await import("../lib/delivery-snapshot");
    const [snap, sig] = await Promise.all([
      readDeliveryStatsSnapshot(c.var.DB, orgId),
      // Signature = timestamp AND row count. A deleted delivery order never
      // moves MAX(updated_at), so the timestamp alone kept it on the board.
      getDeliveryStatsSignature(c.var.DB),
    ]);
    if (isSnapshotFresh(snap, sig.maxUpdatedAt, sig.rowCount) && snap) {
      return c.json({ success: true, ...snap.data, deliveredMtd });
    }
  }

  // Per-status count + RM value. Value = exact goods value (the SAME
  // per-DO resolver loadDoValueMap feeds the per-row Amount column), so
  // the column sums to the tab total to the cent and "Delivered"
  // reconciles with the Sales Orders "Delivered" total — no SQL-join
  // double-count, no invoiced-amount anchoring. Counts come from one
  // row-per-DO read (exact, no item-join multiplication).
  const [statusRes, valueMap] = await Promise.all([
    c.var.DB.prepare(
      `SELECT id, status FROM delivery_orders WHERE orgId = ?${scopeAnd}`,
    )
      .bind(orgId, ...statsScope.binds)
      .all<{ id: string; status: string }>(),
    // Cached (snapshot + SWR) — same exact per-DO figure as the direct
    // loadDoValueMap, just off the cold-recompute path so /stats stops
    // paying the whole-org price-index scan on a cold read.
    loadDoValueMapCached(c.var.DB, orgId, c),
  ]);
  const byStatus: Record<string, number> = {};
  const valueByStatus: Record<string, number> = {};
  let total = 0;
  for (const row of statusRes.results ?? []) {
    byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
    valueByStatus[row.status] =
      (valueByStatus[row.status] ?? 0) + (valueMap.get(row.id) ?? 0);
    total += 1;
  }
  const payload = { byStatus, valueByStatus, total };

  // PR 3 write-back. Errors swallowed — cache is perf, not load-bearing.
  // NEVER from a scoped caller: the snapshot is keyed by org, so one
  // salesperson's narrowed totals would become the whole company's.
  if (!statsScope.clause) try {
    const { writeDeliveryStatsSnapshot, getDeliveryStatsSignature } =
      await import("../lib/delivery-snapshot");
    const sig = await getDeliveryStatsSignature(c.var.DB);
    await writeDeliveryStatsSnapshot(
      c.var.DB,
      orgId,
      payload as Record<string, unknown>,
      sig.maxUpdatedAt ?? new Date().toISOString(),
      sig.rowCount,
    );
  } catch (e) {
    console.warn("[delivery-stats-snapshot] write-back failed:", e);
  }

  return c.json({ success: true, ...payload, deliveredMtd });
});

// ---------------------------------------------------------------------------
// GET /api/delivery-orders/po-values — exact value per production order
// (its own SO-line unit price × qty). The Planning / Pending Delivery
// tabs are PO-based (goods not yet on a DO); this lets the page show the
// exact Sales Figure from the same resolver the DO/invoice path uses,
// instead of guessing price by product code. Registered BEFORE /:id.
// ---------------------------------------------------------------------------
app.get("/po-values", async (c) => {
  const denied = await requirePermission(c, "delivery-orders", "read");
  if (denied) return denied;
  const orgId = getOrgId(c);

  // PR 3 (2026-05-20) — cache-aside snapshot. /po-values is the heaviest
  // delivery endpoint (per-PO resolver runs through every SO line of every
  // active PO), so this is the highest-value snapshot in PR 3. Layer 2
  // watches delivery_orders + delivery_order_items + sales_orders +
  // sales_order_items — a price edit on any line correctly invalidates.
  {
    const { readDeliveryPoValuesSnapshot, getDeliveryPoValuesSignature, isSnapshotFresh } =
      await import("../lib/delivery-snapshot");
    const [snap, sig] = await Promise.all([
      readDeliveryPoValuesSnapshot(c.var.DB, orgId),
      // Signature = timestamp AND row count. A deleted delivery order never
      // moves MAX(updated_at), so the timestamp alone kept it on the board.
      getDeliveryPoValuesSignature(c.var.DB),
    ]);
    if (isSnapshotFresh(snap, sig.maxUpdatedAt, sig.rowCount) && snap) {
      return c.json({ success: true, ...snap.data });
    }
  }

  const map = await loadPoValueMap(c.var.DB, orgId);
  const payload = { values: Object.fromEntries(map) };

  try {
    const { writeDeliveryPoValuesSnapshot, getDeliveryPoValuesSignature } =
      await import("../lib/delivery-snapshot");
    const sig = await getDeliveryPoValuesSignature(c.var.DB);
    await writeDeliveryPoValuesSnapshot(
      c.var.DB,
      orgId,
      payload as Record<string, unknown>,
      sig.maxUpdatedAt ?? new Date().toISOString(),
      sig.rowCount,
    );
  } catch (e) {
    console.warn("[delivery-po-values-snapshot] write-back failed:", e);
  }

  return c.json({ success: true, ...payload });
});

// COMPLETE set of production-order ids already carried on a non-cancelled
// Delivery Order — the AUTHORITATIVE "already delivered" set, NOT capped by the
// list page size. The Pending-Delivery list + Command Center MUST use this to
// decide what is still un-delivered. A capped DO fetch (page 1, limit 200)
// silently re-surfaced already-delivered orders (e.g. SO-2603-157, delivered on
// March DOs) once total DOs grew past one page — BUG-2026-06-27, root fix. One
// cheap DISTINCT, no row payload, so every consumer can hold the full set.
app.get("/linked-po-ids", async (c) => {
  const denied = await requirePermission(c, "delivery-orders", "read");
  if (denied) return denied;
  const orgId = getOrgId(c);
  const res = await c.var.DB
    .prepare(
      `SELECT DISTINCT doi.productionOrderId AS poId
         FROM delivery_order_items doi
         JOIN delivery_orders d ON d.id = doi.deliveryOrderId
        WHERE doi.orgId = ?
          AND doi.productionOrderId IS NOT NULL
          AND doi.productionOrderId <> ''
          AND d.status <> 'CANCELLED'`,
    )
    .bind(orgId)
    .all<{ poId?: string | null }>();
  const poIds = (res.results ?? [])
    .map((r) => r.poId)
    .filter((x): x is string => !!x);
  // Which DOs already carry part of each sales order (owner 2026-12-21): Pending Delivery shows them on the
  // lines still waiting. A failed read only loses that hint, never the list above.
  let soDos = {};
  try {
    const rows = await c.var.DB.prepare(
      `SELECT DISTINCT doi.salesOrderNo AS "salesOrderNo", d.doNo AS "doNo", d.status AS "status"
         FROM delivery_order_items doi
         JOIN delivery_orders d ON d.id = doi.deliveryOrderId
        WHERE doi.orgId = ?
          AND doi.salesOrderNo IS NOT NULL
          AND doi.salesOrderNo <> ''
          AND d.status <> 'CANCELLED'`,
    )
      .bind(orgId)
      .all<{ salesOrderNo: string | null; doNo: string | null; status: string | null }>();
    soDos = groupSoDos(rows.results ?? []);
  } catch {
    /* the hint is optional */
  }
  return c.json({ success: true, poIds, soDos });
});

// ---------------------------------------------------------------------------
// GET /api/delivery-orders/ready-planning — server-side Planning / Ready lists.
//
// Perf 2026-07-13: the Delivery page used to pull the whole ~1.2MB
// /api/production-orders?fields=minimal&include=jobCards ONLY to derive its
// Planning + "Ready for DO" rows client-side. This assembles the SAME inputs
// server-side and runs the SHARED buildReadyPlanning (src/lib/delivery-pipeline.ts,
// extracted verbatim from the page's mapPO) → the rows are byte-identical by
// construction (same code, same data). The page now fetches this small result
// instead of the 1.2MB payload. Registered BEFORE /:id (Hono static-first).
//
// 2026-08-13: the body below moved into loadDeliveryReadyPlanning() so the
// Command Center's Pending-Delivery figure (/pending-value, further down) can
// reuse the SAME assembly + the SAME snapshot instead of re-deriving the money
// from a second set of inputs. One compute, one cache, one number.
// ---------------------------------------------------------------------------
export async function loadDeliveryReadyPlanning(
  c: Context<Env>,
): Promise<{ ready: ReadyPORow[]; planning: ReadyPORow[] }> {
  const orgId = getOrgId(c);
  const db = c.var.DB;

  // Runtime self-apply — migration files are inert on deploy, so the snapshot
  // table must be created here (awaited) before withSnapshot reads/writes it.
  // Exact generic-withSnapshot schema (org_id + cache_key composite PK).
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS delivery_ready_planning_snapshot (
         org_id        TEXT NOT NULL,
         cache_key     TEXT NOT NULL DEFAULT '',
         data          JSONB NOT NULL,
         built_from    TIMESTAMP NOT NULL,
         built_at      TIMESTAMP NOT NULL DEFAULT NOW(),
         refresh_count INTEGER NOT NULL DEFAULT 0,
         PRIMARY KEY (org_id, cache_key)
       )`,
    )
    .run();

  // Snapshot-cached + serve-stale: the compute below does the whole-org PO+JC
  // load + join (same cost the production-orders list pays), so without a cache
  // the delivery page would block its cold paint on an ~8s request. withSnapshot
  // serves the last good {ready,planning} instantly and refreshes in the
  // background; freshness tracks production_orders / job_cards / delivery_order_items.
  // The Planning and Pending-Delivery tabs are built here, and this response is
  // shaped {ready, planning} rather than {data} — so the response filter never
  // looked at it at all. It has to narrow in SQL, and it must not touch the
  // org-keyed snapshot while scoped (owner 2026-08-05: "他 deliveryOrder
  // planning 跟 planning delivery 还是会看到别的顧客的").
  const rpPoScope = await salesOrderScopeSql(c, "salesOrderId");
  const rpSoScope = await customerScopeSql(c, "customerId");
  const rpSoClause = rpSoScope.clause ? ` AND ${rpSoScope.clause}` : "";
  const { withSnapshot } = await import("../lib/snapshot");
  const compute = async () => {
  const [pos, soRes, itemRes, linkedRes, poValMap, deadStockPOIds] = await Promise.all([
    fetchFilteredPOs(db, orgId, null, true, false, true, null, null, null, null, false, null, ordersToDeliver(orgId, rpPoScope)),
    db
      .prepare(
        `SELECT id, companySOId, customerId, customerSO, customerSOId, customerPO, customerPOId, reference, hookkaExpectedDD FROM sales_orders WHERE orgId = ?${rpSoClause}`,
      )
      .bind(orgId, ...rpSoScope.binds)
      .all<{
        id: string;
        companySOId?: string;
        customerId?: string;
        customerSO?: string;
        customerSOId?: string;
        customerPO?: string;
        customerPOId?: string;
        reference?: string;
        hookkaExpectedDD?: string;
      }>(),
    db
      .prepare(
        "SELECT salesOrderId, productCode, unitPriceSen FROM sales_order_items WHERE orgId = ?",
      )
      .bind(orgId)
      .all<{
        salesOrderId: string;
        productCode?: string;
        unitPriceSen?: number;
      }>(),
    db
      .prepare(
        `SELECT DISTINCT doi.productionOrderId AS poId
           FROM delivery_order_items doi
           JOIN delivery_orders d ON d.id = doi.deliveryOrderId
          WHERE doi.orgId = ?
            AND doi.productionOrderId IS NOT NULL
            AND doi.productionOrderId <> ''
            AND d.status <> 'CANCELLED'`,
      )
      .bind(orgId)
      .all<{ poId?: string | null }>(),
    loadPoValueMap(db, orgId),
    loadDeadStockOrderIds(db),
  ]);

  // Enrich customerSO / customerPOId / hookkaExpectedDD onto the POs — the SAME
  // attachCustomerSO the /api/production-orders payload runs, so the po fields
  // the row builder reads match the page's poRaw exactly.
  await attachCustomerSO(
    db,
    pos as Array<{
      salesOrderId: string;
      consignmentOrderId: string;
      customerSO: string;
    }>,
  );

  const linkedPOIds = new Set(
    (linkedRes.results ?? [])
      .map((r) => r.poId)
      .filter((x): x is string => !!x),
  );

  const itemsBySo = new Map<
    string,
    { productCode?: string; unitPriceSen?: number }[]
  >();
  for (const it of itemRes.results ?? []) {
    const arr = itemsBySo.get(it.salesOrderId);
    if (arr) arr.push(it);
    else itemsBySo.set(it.salesOrderId, [it]);
  }

  const soMap = new Map<
    string,
    { hookkaExpectedDD: string; companySOId: string; customerId: string }
  >();
  const soRefMap = new Map<
    string,
    { customerSO: string; reference: string; customerPO: string }
  >();
  const soPriceByProduct = new Map<string, Map<string, number>>();
  for (const so of soRes.results ?? []) {
    soMap.set(so.id, {
      hookkaExpectedDD: so.hookkaExpectedDD || "",
      companySOId: so.companySOId || "",
      customerId: so.customerId || "",
    });
    // Dual-keyed + *Id-first, mirroring the page's soRefMap builder.
    const v = {
      customerSO: so.customerSOId || so.customerSO || "",
      reference: so.reference || "",
      customerPO: so.customerPOId || so.customerPO || "",
    };
    soRefMap.set(so.id, v);
    if (so.companySOId) soRefMap.set(so.companySOId, v);
    const priceMap = new Map<string, number>();
    for (const it of itemsBySo.get(so.id) ?? []) {
      if (it.productCode)
        priceMap.set(it.productCode, Number(it.unitPriceSen) || 0);
    }
    soPriceByProduct.set(so.id, priceMap);
  }

  const productM3Map = await loadProductM3Map(
    db,
    (pos as Array<{ productCode?: string }>).map((p) => p.productCode),
  );

  const { ready, planning } = buildReadyPlanning({
    allPOs: pos as unknown as ReadyPlanningPO[],
    linkedPOIds,
    deadStockPOIds,
    soMap,
    soRefMap,
    poValMap,
    soPriceByProduct,
    productM3Map,
  });
    return { ready, planning };
  };

  // A scoped caller computes fresh and never enters the shared snapshot.
  if (isCustomerScoped(c)) return compute();
  const data = await withSnapshot(
    db,
    {
      tableName: "delivery_ready_planning_snapshot",
      sourceTables: [
        "production_orders",
        "job_cards",
        "delivery_order_items",
        "delivery_orders",
        "sales_orders",
        "sales_order_items",
        "consignment_orders",
      ],
    },
    orgId,
    compute,
    "v5", // 2026-12-29: every row has a set figure; rows cached under the old key do not show it
    c,
    { staleWhileRevalidate: true },
  );
  return data;
}

app.get("/ready-planning", async (c) => {
  const denied = await requirePermission(c, "delivery-orders", "read");
  if (denied) return denied;
  return c.json({ success: true, ...(await loadDeliveryReadyPlanning(c)) });
});

// ---------------------------------------------------------------------------
// GET /api/delivery-orders/pending-value — the Command Center's PENDING
// DELIVERY money, computed server-side.
//
// The /dashboard tile used to derive this in the browser from FOUR whole-org
// fetches: /api/production-orders?fields=minimal&include=jobCards (~2,500 POs
// WITH every job card — megabytes), /po-values, /linked-po-ids and
// /api/sales-orders?fields=price-index. On prod that PO fetch regularly blew
// past the 30s global abort in src/lib/api-client.ts; the abort left the tile's
// loading flag stuck ON, so PENDING DELIVERY rendered a spinner FOREVER while
// every other KPI painted (measured on prod 2026-08-13).
//
// The sum is the same money the Delivery page's "Pending Delivery" tab shows,
// so it is derived from the SAME rows: loadDeliveryReadyPlanning() → the shared
// buildReadyPlanning() → poReadyForDelivery(). Nothing is re-expressed in SQL —
// translating that predicate would risk drifting on sofa upholstery cards,
// ACCESSORY POs with no UPHOLSTERY step (BUG-2026-06-20-001), ON_HOLD,
// CANCELLED, consignment POs and POs already on a DO. Each row's valueSen is
// the identical `poValMap.get(po.id) ?? soLinePrice × qty` expression the tile
// summed client-side (delivery-pipeline.ts mapPO), so the ringgit figure is
// unchanged by construction — tests/pending-delivery-value.test.mjs asserts the
// two summations agree row-for-row.
//
// Money is integer sen throughout: valueSen is an int and a sum of ints stays
// exact — no float ever enters. Registered BEFORE /:id (Hono static-first).
// ---------------------------------------------------------------------------
app.get("/pending-value", async (c) => {
  // One total, read by the dashboard Sales tab's Order Pipeline card, so a role
  // whose dashboard tab map includes Sales passes too.
  const denied = await requireReadOrDashboardTab(c, "delivery-orders", "sales");
  if (denied) return denied;
  const { ready } = await loadDeliveryReadyPlanning(c);
  let pendingDeliveryValueSen = 0;
  for (const r of ready) pendingDeliveryValueSen += r.valueSen || 0;
  return c.json({
    success: true,
    pendingDeliveryValueSen,
    readyCount: ready.length,
  });
});

// ---------------------------------------------------------------------------
// GET /api/delivery-orders/pending-sos
//
// Confirmed / in-production / ready-to-ship Sales Orders that have NO delivery
// order yet. These are exactly what the mobile Delivery "Planning" (not yet
// ready) and "Pending Delivery" (ready-to-ship) tabs show — a DO only exists
// from *Pending Dispatch* onward (design 2026-07 / INDEX rule 7: "Planning and
// Pending Delivery show confirmed SOs that are ready but have no DO yet — never
// show a DO in Planning / Pending Delivery"). "Has a DO" = the SO is the DO's
// primary salesOrderId OR one of the SOs its production orders belong to (multi-
// SO DOs), across non-cancelled DOs. Registered BEFORE /:id.
// ---------------------------------------------------------------------------
app.get("/pending-sos", async (c) => {
  const denied = await requirePermission(c, "delivery-orders", "read");
  if (denied) return denied;
  const orgId = getOrgId(c);
  // These are SALES ORDERS awaiting a DO, so they narrow like any sales order.
  // The row carries customerName but no customerId, which is why the response
  // filter could not see them and a salesperson owning none of these accounts
  // was shown all 116 (owner 2026-08-05).
  const psScope = await customerScopeSql(c, "customerId");
  const psClause = psScope.clause ? ` AND ${psScope.clause}` : "";
  const res = await c.var.DB.prepare(
    `SELECT id, companySO, companySOId, customerName, customerState,
            customerPO, customerPOId, customerSO, customerSOId, reference,
            hubName, hookkaExpectedDD, totalSen, status
       FROM sales_orders
      WHERE orgId = ?
        AND status IN ('CONFIRMED','IN_PRODUCTION','READY_TO_SHIP')
        AND id NOT IN (
          SELECT salesOrderId FROM delivery_orders
            WHERE orgId = ? AND salesOrderId IS NOT NULL AND salesOrderId <> ''
              AND status <> 'CANCELLED'
          UNION
          SELECT DISTINCT po.salesOrderId
            FROM delivery_order_items doi
            JOIN delivery_orders d ON d.id = doi.deliveryOrderId
            JOIN production_orders po ON po.id = doi.productionOrderId
           WHERE d.status <> 'CANCELLED'
             AND po.salesOrderId IS NOT NULL AND po.salesOrderId <> ''
        )
        ${psClause}
      ORDER BY hookkaExpectedDD ASC`,
  )
    .bind(orgId, orgId, ...psScope.binds)
    .all<Record<string, unknown>>();
  const data = (res.results ?? []).map((r) => ({
    ...r,
    // planTab drives the mobile sub-tab: ready-to-ship → "pending", else "planning".
    planTab: r.status === "READY_TO_SHIP" ? "pending" : "planning",
  }));
  return c.json({ success: true, data });
});

// POST /api/delivery-orders — create
app.post("/", idempotent(), async (c) => {
  // RBAC gate — only roles with delivery-orders:create may insert a new DO.
  const denied = await requirePermission(c, "delivery-orders", "create");
  if (denied) return denied;

  try {
    const body = await c.req.json();
    const notMine = await denyForeignSourceOrders(c, body);
    if (notMine) return notMine;
    // The whole former inline body lives in createDeliveryOrderForPOs —
    // same guards, same error shapes, same audit emit. Map 1:1 back onto
    // the original HTTP responses.
    const result = await createDeliveryOrderForPOs(c, body);
    if (!result.ok) return c.json(result.body, result.status);
    return c.json({ success: true, data: result.created }, 201);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[POST /api/delivery-orders] failed:", msg, err);
    if (err instanceof SyntaxError) {
      return c.json({ success: false, error: "Invalid JSON in request body" }, 400);
    }
    return c.json({ success: false, error: msg || "Internal error creating delivery order" }, 500);
  }
});

// ---------------------------------------------------------------------------
// POST /bulk-status — Mark Dispatched / Mark Delivered on ticked delivery orders.
// Body { ids, status }. Each order goes through the same save as PUT /:id, one after
// the other: two at once took the same invoice number and locked each other's sales
// orders (2026-05-16). It reads ahead and joins its writes as the driver's scan does
// (HK-0225). An order that is refused does not stop the rest.
// ---------------------------------------------------------------------------
app.post("/bulk-status", async (c) => {
  const denied = await requirePermission(c, "delivery-orders", "update");
  if (denied) return denied;
  const body = (await c.req.json().catch(() => null)) as { ids?: unknown; status?: unknown } | null;
  const status = body?.status;
  if (status !== "LOADED" && status !== "DELIVERED") {
    return c.json({ success: false, error: "status must be LOADED or DELIVERED" }, 400);
  }
  const ids: unknown[] = Array.isArray(body?.ids) ? [...new Set(body.ids)] : [];
  if (ids.length < 1 || ids.length > DO_STATUS_BATCH || !ids.every((id) => typeof id === "string" && id !== "")) {
    return c.json({ success: false, error: `Send 1 to ${DO_STATUS_BATCH} delivery orders at a time` }, 400);
  }
  return moveDeliveryOrders(c, ids as string[], status);
});

/** No order is started later than this: the browser stops waiting after 30 s, and what it
 *  reports then must not be overtaken by a save still running here. */
const START_ORDERS_FOR_MS = 15_000;

async function moveDeliveryOrders(c: Context<Env>, ids: string[], status: "LOADED" | "DELIVERED"): Promise<Response> {
  const orgId = getOrgId(c);
  const began = Date.now();
  const results: { id: string; ok: boolean; status: number; error: string | null; invoiceHeld?: string }[] = [];
  const plainDb = c.var.DB;
  c.set("DB", fewTrips(plainDb));
  const pathOf = (id: string) => `/api/delivery-orders/${encodeURIComponent(id)}`;
  try {
    // All asked before the first save: a check that breaks must not hide what was already saved.
    const refused = await Promise.all(ids.map((id) => denyForeignRecord(c, "delivery_order", id)));
    for (const [i, id] of ids.entries()) {
      const start = Date.now();
      let res =
        start - began > START_ORDERS_FOR_MS
          ? c.json({ success: false, error: "Not saved: the server is slow right now. Please try this order again." }, 503)
          : refused[i];
      if (!res) {
        // Started together, so the log's "before" travels with the save's own reads.
        const ahead = c.var.DB !== plainDb ? readAheadOfScan(c.var.DB, id, status, orgId) : null;
        await runWatched(c, { watches: [deliveryOrderWatch(c.var.DB, id)] }, async () => {
          await ahead;
          res = await applyDeliveryOrderUpdate(c, id, { status }, { withoutData: true });
        });
      }
      const said = (await res!.json()) as { error?: string };
      const { ok, status: code } = res!;
      results.push({ id, ok, status: code, error: ok ? null : (said.error ?? null) });
      // The answer is a 200 whatever happened to one order, so its failure is reported by itself.
      if (!ok) emitRequest(c, pathOf(id), code, code >= 500 ? (said.error ?? "").slice(0, 200) : "", [Date.now() - start, 0, 0, 0]);
    }
    if (status === "DELIVERED") {
      // Only a message, as in fetchOrderWithItems: the orders are saved, so it must not fail the answer.
      try {
        const { results: open } = await c.var.DB.prepare(
          `SELECT id, doNo, status, salesOrderId FROM delivery_orders WHERE status = 'DELIVERED' AND id IN (${ids.map(() => "?").join(",")})`,
        )
          .bind(...ids)
          .all<{ id: string; doNo: string; status: string; salesOrderId: string | null }>();
        for (const row of open ?? []) {
          const one = results.find((r) => r.id === row.id && r.ok);
          const why = one && (await noPriceHold(c.var.DB, row));
          if (why) one.invoiceHeld = why;
        }
      } catch (err) {
        console.warn("[delivery-orders] bulk price check failed:", err instanceof Error ? err.message : err);
      }
    }
  } finally {
    // The emails run after the answer and must ask for themselves.
    c.set("DB", plainDb);
  }
  return c.json({ success: true, data: { results } });
}

// ---------------------------------------------------------------------------
// POST /api/delivery-orders/packing-list-first — Packing-List-first dispatch.
//
// The operator multi-selects ready production orders on Pending Delivery
// (possibly spanning customers and hubs), fills the 3PL provider / vehicle /
// driver / delivery date ONCE, and this endpoint:
//   1. Groups the POs by (customerId, hubId) — one DO per customer per hub.
//   2. PRE-VALIDATES everything (CO guard, once-only-delivery, customer
//      resolution, credit limit summed ACROSS each customer's groups)
//      BEFORE creating anything — any failure creates NOTHING.
//   3. Creates one DRAFT DO per group SEQUENTIALLY through the same
//      createDeliveryOrderForPOs core as POST / (genNextDoNo is read-MAX+1,
//      parallel creation would collide on doNo).
//   4. Creates ONE packing list carrying every new DO id via the same
//      createPackingListCore as packing-lists POST /.
// If a creation fails mid-way despite pre-validation (race), every DO this
// request created is deleted again (DRAFT DOs have no inventory or cost
// effects) and the SO hookkaDeliveryOrder stamps are restored — no orphans.
//
// body: { productionOrderIds: string[], providerId?, vehicleId?, driverId?,
//         deliveryDate?, remarks?, preview? }
// preview: true → run steps 1-2 only and return the grouping (the FE dialog
// shows it), so the preview can never drift from what creation would do.
// ---------------------------------------------------------------------------
app.post("/packing-list-first", async (c) => {
  // Same RBAC as DO create (packing-lists POST / uses the same pair too).
  const denied = await requirePermission(c, "delivery-orders", "create");
  if (denied) return denied;
  // Org scope for the packing-list insert — resolved OUTSIDE the try so an
  // unresolved org propagates exactly like packing-lists POST / does.
  const orgId = getOrgId(c);

  try {
    const body = await c.req.json<{
      productionOrderIds?: unknown;
      providerId?: string | null;
      vehicleId?: string | null;
      driverId?: string | null;
      deliveryDate?: string | null;
      remarks?: string | null;
      preview?: boolean;
    }>();
    const productionOrderIds = Array.isArray(body.productionOrderIds)
      ? [
          ...new Set(
            (body.productionOrderIds as unknown[]).filter(
              (x): x is string => typeof x === "string" && x.length > 0,
            ),
          ),
        ]
      : [];
    if (productionOrderIds.length === 0) {
      return c.json(
        { success: false, error: "Select at least one production order." },
        400,
      );
    }

    if ((await foreignRecordIds(c, "production_order", productionOrderIds)).size > 0) {
      return c.json({ success: false, error: "Not found" }, 404);
    }

    // ---- Step 1: load the POs --------------------------------------------
    type PlFirstPoRow = {
      id: string;
      poNo: string | null;
      salesOrderId: string | null;
      consignmentOrderId: string | null;
      serviceOrderId: string | null;
      productCode: string | null;
      quantity: number | null;
      customerName: string | null;
      customerState: string | null;
    };
    const placeholders = productionOrderIds.map(() => "?").join(",");
    const poRes = await c.var.DB.prepare(
      `SELECT id, poNo, salesOrderId, consignmentOrderId, serviceOrderId,
              productCode, quantity, customerName, customerState
         FROM production_orders WHERE id IN (${placeholders})`,
    )
      .bind(...productionOrderIds)
      .all<PlFirstPoRow>();
    const poRows = poRes.results ?? [];
    const poById = new Map(poRows.map((r) => [r.id, r]));
    const missingPoIds = productionOrderIds.filter((id) => !poById.has(id));
    if (missingPoIds.length > 0) {
      return c.json(
        {
          success: false,
          error: `Some selected production orders no longer exist (${missingPoIds.length} of ${productionOrderIds.length}). Refresh and re-select.`,
        },
        400,
      );
    }

    // CO POs route via Consignment Notes — same guard (and wording) as the
    // DO-create core.
    const coPoNos = poRows.filter((r) => r.consignmentOrderId).map((r) => r.poNo);
    if (coPoNos.length > 0) {
      return c.json(
        {
          success: false,
          error: `Consignment-Order POs cannot be added to a Delivery Order. Use a Consignment Note instead. Offending POs: ${coPoNos.join(", ")}`,
        },
        400,
      );
    }

    // Once-only-delivery pre-check across the WHOLE selection. The per-group
    // core re-checks at create time; this catches it before anything exists.
    const dupLinkRes = await c.var.DB.prepare(
      `SELECT DISTINCT di.productionOrderId AS poId, d.doNo AS doNo, d.status AS status
         FROM delivery_order_items di
         JOIN delivery_orders d ON d.id = di.deliveryOrderId
        WHERE di.productionOrderId IN (${placeholders})
          AND d.status != 'CANCELLED'`,
    )
      .bind(...productionOrderIds)
      .all<{ poId: string; doNo: string; status: string }>();
    const alreadyLinked = dupLinkRes.results ?? [];
    if (alreadyLinked.length > 0) {
      const lines = alreadyLinked
        .map(
          (r) => `${poById.get(r.poId)?.poNo ?? r.poId} → ${r.doNo} (${r.status})`,
        )
        .join(", ");
      return c.json(
        {
          success: false,
          error: `These production orders are already on a delivery order (a PO can only be delivered once): ${lines}. Remove them from the selection.`,
        },
        409,
      );
    }

    // ---- Step 2: resolve each PO's (customer, hub) and group --------------
    const soIds = [
      ...new Set(poRows.map((r) => r.salesOrderId ?? "").filter((x) => x !== "")),
    ];
    type SoMetaRow = {
      id: string;
      hubId: string | null;
      hubName: string | null;
      customerId: string | null;
      customerName: string | null;
    };
    const soMetaById = new Map<string, SoMetaRow>();
    if (soIds.length > 0) {
      const ph = soIds.map(() => "?").join(",");
      const soMetaRes = await c.var.DB.prepare(
        `SELECT id, hubId, hubName, customerId, customerName
           FROM sales_orders WHERE id IN (${ph})`,
      )
        .bind(...soIds)
        .all<SoMetaRow>();
      for (const r of soMetaRes.results ?? []) soMetaById.set(r.id, r);
    }

    // Service POs have no parent SO — their destination lives on the service
    // order (stamped at creation; legacy rows live-derive from the source
    // order inside the helper). Same hub source the DO-create core uses, so
    // grouping and the created DOs can't disagree.
    const svcIdsForHub = [
      ...new Set(
        poRows.map((r) => r.serviceOrderId ?? "").filter((x) => x !== ""),
      ),
    ];
    const svcHubMeta = await loadServiceOrderHubMeta(c.var.DB, svcIdsForHub);

    // Customer fallback by PO.customerName — the same chain the DO-create
    // core uses for POs whose parent SO carries no customer.
    const nameToCustomerId = new Map<string, string>();
    const unresolvedNames = new Set<string>();
    for (const po of poRows) {
      const so = po.salesOrderId ? soMetaById.get(po.salesOrderId) : undefined;
      if (!so?.customerId && po.customerName) unresolvedNames.add(po.customerName);
    }
    for (const name of unresolvedNames) {
      const cr = await c.var.DB.prepare(
        `SELECT id FROM customers WHERE name = ? LIMIT 1`,
      )
        .bind(name)
        .first<{ id: string }>();
      if (cr?.id) nameToCustomerId.set(name, cr.id);
    }

    const groupInputs: { poId: string; customerId: string; hubId: string }[] = [];
    for (const poId of productionOrderIds) {
      const po = poById.get(poId);
      if (!po) continue; // unreachable — missing ids rejected above
      const so = po.salesOrderId ? soMetaById.get(po.salesOrderId) : undefined;
      const svc = po.serviceOrderId
        ? svcHubMeta.get(po.serviceOrderId)
        : undefined;
      const customerId =
        so?.customerId ??
        svc?.customerId ??
        (po.customerName ? nameToCustomerId.get(po.customerName) : undefined);
      if (!customerId) {
        return c.json(
          {
            success: false,
            error: `Cannot determine the customer for production order ${po.poNo ?? poId}. Link it to a sales order or set its customer first.`,
          },
          400,
        );
      }
      groupInputs.push({
        poId,
        customerId,
        hubId: so?.hubId ?? svc?.hubId ?? "",
      });
    }
    const groups = groupPosByCustomerHub(groupInputs);

    // ---- Step 3: customers (existence + credit inputs) --------------------
    const customerIds = [...new Set(groups.map((g) => g.customerId))];
    const cph = customerIds.map(() => "?").join(",");
    const custRes = await c.var.DB.prepare(
      `SELECT id, name, creditLimitSen, outstandingSen FROM customers WHERE id IN (${cph})`,
    )
      .bind(...customerIds)
      .all<{
        id: string;
        name: string;
        creditLimitSen: number;
        outstandingSen: number;
      }>();
    const customerById = new Map((custRes.results ?? []).map((r) => [r.id, r]));
    for (const g of groups) {
      if (!customerById.has(g.customerId)) {
        const firstPo = poById.get(g.poIds[0]);
        return c.json(
          {
            success: false,
            error: `Customer not found for production order ${firstPo?.poNo ?? g.poIds[0]}.`,
          },
          400,
        );
      }
    }

    // ---- Step 3b: overdue lock (owner 2026-12-04, src/lib/overdue-lock.ts) --
    // Any customer with an invoice still owed past its term + grace to the
    // 7th blocks the whole batch, like a credit-limit failure.
    {
      const locks = await loadOverdueLocks(c.var.DB, customerIds);
      for (const cid of customerIds) {
        const locked = locks.get(cid);
        if (!locked) continue;
        return c.json(
          overdueLockBody(customerById.get(cid)?.name ?? cid, locked),
          409,
        );
      }
    }

    // ---- Step 4: credit pre-validation per customer ACROSS groups ---------
    // The per-DO gate inside the core only sees one group at a time and
    // outstandingSen doesn't move at DO create, so N same-customer groups
    // would each pass individually even when their SUM blows the limit.
    // projectCreditFailure (pl-first-grouping.ts) checks the sum up front.
    const creditGroups = groups.map((g) => {
      const soSet = new Set<string>();
      const items: { productCode: string; quantity: number }[] = [];
      for (const poId of g.poIds) {
        const po = poById.get(poId);
        if (!po) continue;
        if (po.salesOrderId) soSet.add(po.salesOrderId);
        items.push({
          productCode: po.productCode ?? "",
          quantity: Number(po.quantity) || 0,
        });
      }
      return { customerId: g.customerId, soIds: [...soSet], items };
    });
    let priceRows: {
      salesOrderId: string;
      productCode: string | null;
      unitPriceSen: number;
    }[] = [];
    if (soIds.length > 0) {
      const ph = soIds.map(() => "?").join(",");
      const priceRes = await c.var.DB.prepare(
        `SELECT salesOrderId, productCode, unitPriceSen
           FROM sales_order_items
          WHERE salesOrderId IN (${ph})`,
      )
        .bind(...soIds)
        .all<{
          salesOrderId: string;
          productCode: string | null;
          unitPriceSen: number;
        }>();
      priceRows = priceRes.results ?? [];
    }
    // Net of unapplied receipt advances — the Customers page / Debtor Aging
    // figure (owner 2026-12-04 「DO 的信用额度检查也改成一样的算法」).
    const advByCustomer = await loadUnappliedCustomerAdvancesUntimed(c.var.DB, "");
    const creditFail = projectCreditFailure(
      creditGroups,
      priceRows,
      [...customerById.values()].map((r) => ({
        id: r.id,
        creditLimitSen: Number(r.creditLimitSen) || 0,
        outstandingSen: (Number(r.outstandingSen) || 0) - (advByCustomer.get(r.id)?.sen ?? 0),
      })),
    );
    if (creditFail) {
      const failName =
        customerById.get(creditFail.customerId)?.name ?? creditFail.customerId;
      return c.json(
        {
          success: false,
          error: `Credit limit exceeded for ${failName}. The selected orders together exceed the remaining credit — nothing was created.`,
          code: "CREDIT_LIMIT_EXCEEDED",
          details: {
            customerId: creditFail.customerId,
            customerName: failName,
            limit: creditFail.limitSen,
            outstanding: creditFail.outstandingSen,
            doTotal: creditFail.doTotalSen,
            projected: creditFail.projectedSen,
          },
        },
        409,
      );
    }

    // ---- Step 5: packing_lists storage pre-flight -------------------------
    // Fail BEFORE creating DOs when the table is missing, instead of
    // creating and immediately rolling back. Same 503 packing-lists POST /
    // returns for this condition.
    try {
      await c.var.DB.prepare("SELECT id FROM packing_lists LIMIT 1").first();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/relation .*packing_lists.* does not exist|no such table/i.test(msg)) {
        return c.json(
          {
            success: false,
            error: "Packing list storage is not set up yet. Apply migration 0139.",
          },
          503,
        );
      }
      throw e;
    }

    // Group display metadata for the preview payload + error labels.
    const groupMeta = groups.map((g) => {
      const firstPo = poById.get(g.poIds[0]);
      const so = firstPo?.salesOrderId
        ? soMetaById.get(firstPo.salesOrderId)
        : undefined;
      const cust = customerById.get(g.customerId);
      let unitCount = 0;
      for (const poId of g.poIds) {
        unitCount += Number(poById.get(poId)?.quantity) || 0;
      }
      return {
        customerId: g.customerId,
        customerName: cust?.name ?? firstPo?.customerName ?? g.customerId,
        hubId: g.hubId,
        hubName: g.hubId ? so?.hubName ?? "" : "",
        customerState: firstPo?.customerState ?? "",
        poCount: g.poIds.length,
        unitCount,
        poNos: g.poIds.map((id) => poById.get(id)?.poNo ?? id),
      };
    });

    if (body.preview === true) {
      return c.json({
        success: true,
        preview: true,
        doCount: groups.length,
        groups: groupMeta,
      });
    }

    // ---- Step 6: snapshot SO stamps for surgical rollback ------------------
    // Single-SO DO creation overwrites sales_orders.hookkaDeliveryOrder; if
    // we have to roll back we restore exactly what was there before.
    const soStampPrev = new Map<string, string | null>();
    if (soIds.length > 0) {
      const ph = soIds.map(() => "?").join(",");
      const stampRes = await c.var.DB.prepare(
        `SELECT id, hookkaDeliveryOrder FROM sales_orders WHERE id IN (${ph})`,
      )
        .bind(...soIds)
        .all<{ id: string; hookkaDeliveryOrder: string | null }>();
      for (const r of stampRes.results ?? []) {
        soStampPrev.set(r.id, r.hookkaDeliveryOrder ?? null);
      }
    }

    // ---- Step 7: create one DRAFT DO per group, SEQUENTIALLY ---------------
    const createdDos: {
      id: string;
      doNo: string;
      salesOrderId: string | null;
    }[] = [];
    const rollbackCreatedDos = async () => {
      for (const d of [...createdDos].reverse()) {
        try {
          // Mirrors DELETE /:id for a DRAFT DO (items + header), plus the
          // SO-stamp restore the generic delete doesn't need.
          await c.var.DB.batch([
            c.var.DB.prepare(
              "DELETE FROM delivery_order_items WHERE deliveryOrderId = ?",
            ).bind(d.id),
            c.var.DB.prepare("DELETE FROM delivery_orders WHERE id = ?").bind(
              d.id,
            ),
          ]);
          if (d.salesOrderId) {
            // Restore the SO's previous DO stamp only if WE set it (it still
            // carries our doNo) — never clobber a concurrent change.
            await c.var.DB.prepare(
              "UPDATE sales_orders SET hookkaDeliveryOrder = ? WHERE id = ? AND hookkaDeliveryOrder = ?",
            )
              .bind(
                soStampPrev.get(d.salesOrderId) ?? null,
                d.salesOrderId,
                d.doNo,
              )
              .run();
          }
          await emitAudit(c, {
            resource: "delivery-orders",
            resourceId: d.id,
            action: "delete",
            before: {
              status: "DRAFT",
              doNo: d.doNo,
              reason: "packing-list-first rollback",
            },
          });
        } catch (e) {
          // Best effort — log loudly. A leftover DRAFT DO has no inventory
          // or cost effects and can be deleted from Pending Dispatch.
          console.error(
            "[POST /api/delivery-orders/packing-list-first] rollback failed for DO",
            d.id,
            e,
          );
        }
      }
    };

    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi];
      const meta = groupMeta[gi];
      let result: DoCreateOutcome;
      try {
        result = await createDeliveryOrderForPOs(
          c,
          {
            productionOrderIds: g.poIds,
            providerId: body.providerId ?? null,
            vehicleId: body.vehicleId ?? null,
            driverId: body.driverId ?? null,
            // Pin the group's customer (already validated above). Without
            // this, a multi-SO group would make the core fall back to a
            // PO.customerName lookup, which can fail on rows whose name
            // column is blank even though the SO knows the customer.
            customerId: g.customerId,
            // One DO = one customer + one hub = one drop.
            dropPoints: 1,
            // Pin the group's hub so the delivery address resolves to THAT
            // hub even when the group spans several SOs (the core only
            // auto-resolves the hub for single-SO DOs).
            hubId: g.hubId || undefined,
            deliveryDate:
              typeof body.deliveryDate === "string" ? body.deliveryDate : "",
            remarks: typeof body.remarks === "string" ? body.remarks : "",
          },
          (info) => createdDos.push(info),
        );
      } catch (err) {
        await rollbackCreatedDos();
        throw err;
      }
      if (!result.ok) {
        // Pre-validation should have caught everything; landing here means a
        // concurrent change (race). Undo our partial work, then surface the
        // core's error verbatim with the failing group named.
        await rollbackCreatedDos();
        const label = `${meta.customerName}${meta.hubName ? ` / ${meta.hubName}` : ""}`;
        const origError =
          typeof result.body.error === "string"
            ? result.body.error
            : "Failed to create delivery order.";
        return c.json(
          {
            ...result.body,
            error: `Could not create the delivery order for ${label}: ${origError} Nothing was created.`,
          },
          result.status,
        );
      }
    }

    // ---- Step 8: one packing list carrying every new DO --------------------
    const plResult = await createPackingListCore(c, orgId, {
      doIds: createdDos.map((d) => d.id),
      remarks: typeof body.remarks === "string" ? body.remarks : undefined,
    });
    if (!plResult.ok) {
      await rollbackCreatedDos();
      return c.json(plResult.body, plResult.status);
    }

    return c.json(
      {
        success: true,
        data: {
          packingList: plResult.data,
          deliveryOrders: createdDos.map((d) => ({ id: d.id, doNo: d.doNo })),
        },
      },
      201,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(
      "[POST /api/delivery-orders/packing-list-first] failed:",
      msg,
      err,
    );
    if (err instanceof SyntaxError) {
      return c.json({ success: false, error: "Invalid JSON in request body" }, 400);
    }
    return c.json(
      { success: false, error: msg || "Internal error creating packing list" },
      500,
    );
  }
});

app.get("/:id/print-extras", async (c) => {
  const denied = await requirePermission(c, "delivery-orders", "read");
  if (denied) return denied;
  const id = c.req.param("id");
  const data = await computeDoPrintExtras(c.var.DB, id);
  if (!data) {
    return c.json({ success: false, error: "Delivery order not found" }, 404);
  }
  return c.json({ success: true, data });
});

app.post("/:id/notify-customer", async (c) => {
  // Same RBAC gate as the status transition that triggers it.
  const denied = await requirePermission(c, "delivery-orders", "update");
  if (denied) return denied;

  const id = c.req.param("id");
  const body = (await c.req.json().catch(() => ({}))) as {
    kind?: string;
    pdfBase64?: string;
    pdfFilename?: string;
    itemsBreakdown?: string;
    customerPOIds?: string[];
  };
  return queueDoCustomerNotice(c, id, body);
});

// ---------------------------------------------------------------------------
// POST /api/delivery-orders/:id/resend-notice — operator FORCE re-send of the
// customer DO/Invoice email (2026-06-24).
//
// Why: many DOs were delivered/invoiced BEFORE the backend choke-point trigger
// shipped, so their deliveredEmailAt / dispatchEmailAt stamps are null AND the
// customer was never emailed (Houzs Century alone has 128). The normal notice
// path is one-shot by design (atomic claim on the stamp), so once a stamp is
// set — or the operator simply wants to re-send — there is no way to re-fire.
// This endpoint clears the relevant stamp back to NULL so the atomic claim
// inside queueDoCustomerNotice can win again, then calls that SAME helper
// (recipient chain + server-rendered PDF fallback + no-recipient silent skip
// + the atomic re-claim). There is deliberately NO second send path: the only
// delta vs the auto-notice is that we release the idempotency stamp first.
//
// Body: { kind: "DELIVERED" | "DISPATCHED" }.
//   DELIVERED clears deliveredEmailAt (the invoice notice);
//   DISPATCHED clears dispatchEmailAt (the dispatch notice).
//
// The response surfaces what actually happened so the FE can toast correctly:
//   { success:true, sent:true, to }                 — queued to the outbox
//   { success:true, sent:false, skipped:true, reason } — no email / no invoice
//   { success:false, error }                         — hard failure (4xx/5xx)
//
// ⚠️ Deliberately PER-DO only. An auto-blast of all 128 backlog DOs at once is
// spam + would overwhelm the customer; the operator re-sends the ones they
// actually need from the DO detail page / list row.
// ---------------------------------------------------------------------------
app.post("/:id/resend-notice", async (c) => {
  // Admin gate — same delivery-orders:update permission every DO mutation uses
  // (notify-customer, status transitions, edit). A force re-send is a mutation
  // of the email-sent stamp, so it belongs behind the same gate.
  const denied = await requirePermission(c, "delivery-orders", "update");
  if (denied) return denied;

  const id = c.req.param("id");
  const body = (await c.req.json().catch(() => ({}))) as {
    kind?: string;
    // Optional client-rendered PDF — when the operator re-sends after an edit,
    // the page renders the SAME unified PDF it downloads and passes it here so
    // the customer's re-sent email carries the exact document, not the
    // server-side fallback. Omitted → queueDoCustomerNotice renders its own.
    pdfBase64?: string;
    pdfFilename?: string;
  };
  const kind =
    body.kind === "DISPATCHED" || body.kind === "DELIVERED" ? body.kind : null;
  if (!kind) {
    return c.json(
      { success: false, error: 'kind must be "DISPATCHED" or "DELIVERED"' },
      400,
    );
  }

  try {
    // Guarantee the stamp columns exist before we clear one (a DO delivered
    // before the notify feature shipped may predate the column on some envs).
    await ensureNotifyEmailColumns(c.var.DB);

    const exists = await c.var.DB.prepare(
      "SELECT id FROM delivery_orders WHERE id = ?",
    )
      .bind(id)
      .first<{ id: string }>();
    if (!exists) {
      return c.json(
        { success: false, error: "Delivery order not found" },
        404,
      );
    }

    // Release the idempotency stamp so queueDoCustomerNotice's atomic claim
    // (UPDATE ... WHERE col IS NULL) can win and re-fire. The column name is
    // one of two fixed literals — never user input.
    const stampCol =
      kind === "DISPATCHED" ? "dispatchEmailAt" : "deliveredEmailAt";
    await c.var.DB.prepare(
      `UPDATE delivery_orders SET ${stampCol} = NULL WHERE id = ?`,
    )
      .bind(id)
      .run();

    // Re-fire through the SAME helper the auto-notice + FE trigger use. It
    // owns the recipient chain, the server-rendered invoice-PDF fallback, the
    // no-recipient silent skip, and re-claims the stamp it just had cleared.
    // Forward any client-rendered PDF so an edited invoice re-sends the exact
    // document the operator sees (else the helper renders its own fallback).
    const res = await queueDoCustomerNotice(c, id, {
      kind,
      pdfBase64: body.pdfBase64,
      pdfFilename: body.pdfFilename,
    });
    const j = (await res.json().catch(() => ({}))) as {
      success?: boolean;
      queued?: boolean;
      skipped?: boolean;
      reason?: string;
      to?: string;
      error?: string;
    };

    if (!res.ok || j?.success === false) {
      return c.json(
        { success: false, error: j?.error || "Failed to re-send notice" },
        // Mirror the helper's status (409 status-guard, 404, 500, ...).
        (res.status === 200 ? 500 : res.status) as 400 | 404 | 409 | 500,
      );
    }
    if (j?.skipped) {
      // No recipient / no invoice / nothing to send — re-stamp the cleared
      // column is NOT needed (queueDoCustomerNotice only claims when it sends),
      // so the DO is simply left un-emailed and the FE warns the operator.
      return c.json({
        success: true,
        sent: false,
        skipped: true,
        reason: j?.reason || "skipped",
      });
    }
    return c.json({ success: true, sent: true, to: j?.to });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(
      `[POST /api/delivery-orders/${id}/resend-notice] failed:`,
      msg,
    );
    return c.json(
      { success: false, error: msg || "Failed to re-send notice" },
      500,
    );
  }
});

// ---------------------------------------------------------------------------
// POST /api/delivery-orders/:id/resolve-incomplete — clear the
// "delivered with issues" flag and create the invoice that was withheld.
//
// A DO delivered "with issues" (2nd QR scan, or the office equivalent) sits at
// DELIVERED with delivery_incomplete = 1 and NO invoice. Once the operator has
// sorted the paperwork they call this to (a) clear the flag and (b) run the
// EXACT same buildDoDeliveredSoAndInvoice cascade a complete delivery would
// have — combined invoice across every linked SO, SO→INVOICED, DO→INVOICED,
// ledger post, A/R — with the same invoice-number-collision retry as the PUT
// path. Then it best-effort queues the SAME customer invoice notice. Nothing
// is reimplemented; the only delta vs a normal delivery is the timing.
// ---------------------------------------------------------------------------
app.post("/:id/resolve-incomplete", async (c) => {
  // Same gate as the delivery transition that set the flag.
  const denied = await requirePermission(c, "delivery-orders", "update");
  if (denied) return denied;

  const id = c.req.param("id");
  try {
    await ensureDeliveryIncompleteColumn(c.var.DB);
    const existing = await c.var.DB.prepare(
      "SELECT * FROM delivery_orders WHERE id = ?",
    )
      .bind(id)
      .first<DeliveryOrderRow>();
    if (!existing) {
      return c.json(
        { success: false, error: "Delivery order not found" },
        404,
      );
    }
    // Dual-keyed — same trap as the two sibling readers. Undefined here made
    // this guard reject EVERY resolve attempt with "not marked as
    // delivered-with-issues", so the recovery path was unusable too: the flag
    // could not be set effectively, and could not have been cleared either.
    if (Number(existing.deliveryIncomplete ?? existing.delivery_incomplete) !== 1) {
      return c.json(
        {
          success: false,
          error: "This delivery is not marked as delivered-with-issues.",
        },
        409,
      );
    }
    // The flag only ever rides a DELIVERED DO; guard anyway so a stray state
    // can't slip an INVOICED/CANCELLED row through the cascade.
    if (existing.status !== "DELIVERED") {
      return c.json(
        {
          success: false,
          error: `Cannot resolve: delivery order is "${existing.status}", expected DELIVERED.`,
        },
        409,
      );
    }

    const now = new Date().toISOString();
    const orgId = getOrgId(c);
    const actorUserId =
      (c as unknown as { get: (k: string) => string | undefined }).get(
        "userId",
      ) ?? null;

    // Clear the flag FIRST in the batch; the cascade's DO→INVOICED update (if
    // any) lands after and leaves delivery_incomplete = 0 untouched.
    const statements: D1PreparedStatement[] = [
      c.var.DB.prepare(
        "UPDATE delivery_orders SET delivery_incomplete = 0, updated_at = ? WHERE id = ?",
      ).bind(now, id),
    ];

    // incomplete = false → create the withheld invoice + bill the SOs.
    const dc = await buildDoDeliveredSoAndInvoice(
      c.var.DB,
      existing,
      now,
      orgId,
      actorUserId,
      false,
    );
    let invoiceStmtIdx = -1;
    let rebuildInvoiceInsert: ((no: string) => D1PreparedStatement) | null =
      null;
    if (dc.statements.length > 0) {
      const base = statements.length;
      statements.push(...dc.statements);
      if (dc.invoiceStmtIdx >= 0 && dc.rebuildInvoiceInsert) {
        invoiceStmtIdx = base + dc.invoiceStmtIdx;
        rebuildInvoiceInsert = dc.rebuildInvoiceInsert;
      }
    }

    // Same invoice-number-collision retry as the live PUT path.
    {
      let attempt = 0;
      // eslint-disable-next-line no-constant-condition
      while (true) {
        try {
          await c.var.DB.batch(statements);
          break;
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          const isInvoiceDup =
            /ux_invoices_invoice_no|invoices_invoice_no|duplicate key/i.test(
              msg,
            );
          if (
            isInvoiceDup &&
            rebuildInvoiceInsert &&
            invoiceStmtIdx >= 0 &&
            attempt < 5
          ) {
            attempt++;
            statements[invoiceStmtIdx] = rebuildInvoiceInsert(
              await nextInvoiceNo(c.var.DB),
            );
            continue;
          }
          throw e;
        }
      }
    }

    // The complete path's own notice, sent after the answer: drawing the PDF held it up.
    if (dc.createdInvoice) fireCustomerNoticeBestEffort(c, id, "DELIVERED");

    await emitAudit(c, {
      resource: "delivery-orders",
      resourceId: id,
      action: "update",
      before: { status: "DELIVERED", deliveryIncomplete: true },
      after: {
        status: dc.createdInvoice ? "INVOICED" : "DELIVERED",
        deliveryIncomplete: false,
      },
    });

    const updated = await fetchOrderWithItems(c.var.DB, id);
    return c.json({
      success: true,
      data: updated,
      createdInvoice: dc.createdInvoice,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[POST /api/delivery-orders/:id/resolve-incomplete] failed:", msg);
    return c.json(
      { success: false, error: msg || "Failed to resolve delivery" },
      500,
    );
  }
});

// ---------------------------------------------------------------------------
// POST /:id/revive — bring a CANCELLED delivery order back as a DRAFT under the
// same number (owner 2026-12-26: a wrong cancel used to need a re-keyed DO).
//
// The cancel already returned every unit, movement and ledger row, which is the
// state a DRAFT expects, so reviving writes NO stock. The once-only-delivery
// guard counts the lines of non-cancelled DOs, so the flip itself claims the
// production orders back — hence the same checks as creating a DO: the goods
// are free (validateDoComposition + the advisory-lock backstop) and the
// customer is not locked for overdue payment. findReviveRefusal adds what only
// a DO that lay cancelled can get wrong: its orders moved on without it.
//
// The flip also clears what the undone attempt left on the row: dispatch and
// delivery dates, the proof of delivery (kept as an earlier attempt), the email
// stamps (the new dispatch and the new invoice must reach the customer) and the
// overdue / delivered-with-issues markers.
// ---------------------------------------------------------------------------
app.post("/:id/revive", async (c) => {
  const denied = await requirePermission(c, "delivery-orders", "update");
  if (denied) return denied;
  const id = c.req.param("id");
  await ensureDeliveryIncompleteColumn(c.var.DB);
  await ensureNotifyEmailColumns(c.var.DB);
  await ensureStockOrderSchema(c.var.DB);
  // Fresh reads: the clerk presses again right after doing what a refusal asked.
  const db = freshReads(c.var.DB);
  const statusLabel = (st: string | null | undefined) =>
    st ? (st === "CANCELLED" ? "Cancelled" : DO_STATUS_LABEL[st] ?? st) : null;
  const readDo = () =>
    db
      .prepare(
        `SELECT id, doNo, status, salesOrderId, customerId, customerName, hubId, hubName, proofOfDelivery
           FROM delivery_orders WHERE id = ?`,
      )
      .bind(id)
      .first<RevivableDo & { doNo: string; status: string; proofOfDelivery: string | null }>();
  const existing = await readDo();
  if (!existing) {
    return c.json({ success: false, error: "Delivery order not found" }, 404);
  }
  if (existing.status !== "CANCELLED") {
    return c.json(
      {
        success: false,
        error: `Only a cancelled delivery order can be revived. ${existing.doNo} is ${statusLabel(existing.status)}.`,
      },
      409,
    );
  }

  const moved = await findReviveRefusal(db, existing);
  if (moved) {
    return c.json({ success: false, error: `Cannot revive ${existing.doNo}: ${moved}` }, 409);
  }

  const itemPoRes = await db
    .prepare(
      "SELECT DISTINCT productionOrderId FROM delivery_order_items WHERE deliveryOrderId = ? AND productionOrderId IS NOT NULL AND productionOrderId <> ''",
    )
    .bind(id)
    .all<{ productionOrderId: string }>();
  const poIds = (itemPoRes.results ?? []).map((r) => r.productionOrderId).sort();

  // Plain-words pre-check (names each PO -> DO that would collide).
  const comp = await validateDoComposition(db, poIds, id);
  if (!comp.ok) {
    return c.json(
      { success: false, error: `Cannot revive ${existing.doNo}: ${comp.error}` },
      comp.status,
    );
  }

  // Overdue lock, as on DO create: a cancelled DO is off the board, so bringing
  // it back would be a way round the lock.
  if (existing.customerId) {
    const locked = (await loadOverdueLocks(db, [existing.customerId])).get(existing.customerId);
    if (locked) return c.json(overdueLockBody(existing.customerName ?? "This customer", locked), 409);
  }

  // Same race backstop as DO create: lock each PO, re-check, flip — one batch.
  const now = new Date().toISOString();
  const pod = podAfterUndo(
    parseJson<Record<string, unknown> | null>(existing.proofOfDelivery, null),
    now,
  );
  const statements = poIds.map((poId) =>
    c.var.DB.prepare(`SELECT pg_advisory_xact_lock(hashtext('do_po:' || ?)::bigint)`).bind(poId),
  );
  if (poIds.length > 0) {
    statements.push(
      c.var.DB.prepare(
        `SELECT 1 / CASE WHEN EXISTS (
           SELECT 1 FROM delivery_order_items di
             JOIN delivery_orders d ON d.id = di.deliveryOrderId
            WHERE di.productionOrderId IN (${poIds.map(() => "?").join(",")})
              AND d.status != 'CANCELLED' AND d.id != ?
         ) THEN 0 ELSE 1 END AS "poFree"`,
      ).bind(...poIds, id),
    );
  }
  statements.push(
    c.var.DB.prepare(
      `UPDATE delivery_orders
          SET status = 'DRAFT', overdue = 'PENDING', dispatchedAt = NULL,
              deliveredAt = NULL, delivery_incomplete = 0, proofOfDelivery = ?,
              dispatchEmailAt = NULL, deliveredEmailAt = NULL, updated_at = ?
        WHERE id = ? AND status = 'CANCELLED'`,
    ).bind(pod ? JSON.stringify(pod) : null, now, id),
    c.var.DB.prepare(casGuardSql("delivery_orders")).bind(id, "DRAFT", now),
  );
  // The order shows one DO number: this DO is its live one again.
  if (existing.salesOrderId) {
    statements.push(
      c.var.DB.prepare(
        "UPDATE sales_orders SET hookkaDeliveryOrder = ?, updated_at = ? WHERE id = ?",
      ).bind(existing.doNo, now, existing.salesOrderId),
    );
  }
  try {
    await c.var.DB.batch(statements);
  } catch (err) {
    // Both guards raise a division by zero; anything else is a real fault.
    if (!isCasMiss(err)) throw err;
    const current = await readDo();
    if (current?.status !== "CANCELLED") {
      return c.json(
        {
          success: false,
          error: staleStatusMessage("delivery order", statusLabel(current?.status), "Cancelled"),
          code: "status_changed",
          currentStatus: current?.status ?? null,
        },
        409,
      );
    }
    const again = await validateDoComposition(db, poIds, id);
    return c.json(
      {
        success: false,
        error: `Cannot revive ${existing.doNo}: ${again.ok ? "another delivery order claimed its production orders — refresh and try again." : again.error}`,
      },
      409,
    );
  }

  await emitAudit(c, {
    resource: "delivery-orders",
    resourceId: id,
    action: "revive",
    before: { status: "CANCELLED" },
    after: {
      doNo: existing.doNo,
      status: "DRAFT",
      note: "Cancelled delivery order brought back as a draft. It holds its production orders again.",
    },
  });
  return c.json({ success: true, data: { id, doNo: existing.doNo, status: "DRAFT" } });
});

// ---------------------------------------------------------------------------
// POST /api/delivery-orders/:id/reverse-to-dispatched — HK-0111. A DO marked
// delivered when some pieces never reached the customer goes back to LOADED
// (Dispatched), keeping its DO number, so the office can reverse it on to
// Pending Dispatch, remove the lines that were not sent and deliver again.
//
// Delivering auto-posts an invoice, so the reversal voids that invoice in the
// SAME batch (buildInvoiceVoidStatements — the exact void the invoice page
// runs: GL reversal, A/R, per-line release) and then undoes the delivery
// (buildDoUndeliverStatements). It refuses, writing nothing, when that cannot
// be complete: a payment or an issued credit / debit note on the invoice
// (the money is real — that is a credit note), an e-invoice already sent to
// LHDN, or a Delivery Return that already took goods back from this DO.
// ---------------------------------------------------------------------------
app.post("/:id/reverse-to-dispatched", async (c) => {
  const denied = await requirePermission(c, "delivery-orders", "update");
  if (denied) return denied;

  const id = c.req.param("id");
  try {
    await ensureDeliveryIncompleteColumn(c.var.DB);
    await ensureNotifyEmailColumns(c.var.DB);
    const existing = await c.var.DB.prepare(
      "SELECT * FROM delivery_orders WHERE id = ?",
    )
      .bind(id)
      .first<DeliveryOrderRow>();
    if (!existing) {
      return c.json({ success: false, error: "Delivery order not found" }, 404);
    }
    if (existing.status !== "DELIVERED" && existing.status !== "INVOICED") {
      return c.json(
        {
          success: false,
          error: `Only a delivered DO can be reversed to dispatched — ${existing.doNo} is ${existing.status}.`,
        },
        409,
      );
    }

    // Same best-effort read as the cancel: no tables means no return.
    try {
      const ret = await c.var.DB.prepare(
        // A cancelled return gave everything back already (as in the cancel).
        `SELECT return_no AS "no"
           FROM delivery_returns WHERE delivery_order_id = ? AND status <> 'CANCELLED' LIMIT 1`,
      )
        .bind(id)
        .first<{ no: string }>();
      if (ret) {
        return c.json(
          {
            success: false,
            error: `Cannot reverse ${existing.doNo}: delivery return ${ret.no} already took goods back from it. If that return was a mistake, cancel it first; otherwise use a delivery return for the other lines too.`,
          },
          409,
        );
      }
    } catch {
      /* delivery_return tables not present — no return can exist */
    }

    const invoices =
      (
        await c.var.DB.prepare(
          "SELECT * FROM invoices WHERE deliveryOrderId = ? AND status != 'CANCELLED'",
        )
          .bind(id)
          .all<InvoiceRow>()
      ).results ?? [];
    for (const inv of invoices) {
      if (inv.status === "PAID" || inv.status === "PARTIAL_PAID" || (Number(inv.paidAmount) || 0) > 0) {
        return c.json(
          {
            success: false,
            error: `Cannot reverse ${existing.doNo}: invoice ${inv.invoiceNo} already has a payment recorded. Use a Delivery Return and credit note for the pieces that were not sent.`,
          },
          409,
        );
      }
      const notes = await issuedNotesOnInvoice(c.var.DB, inv.id);
      if (notes.length) {
        return c.json(
          {
            success: false,
            error: `Cannot reverse ${existing.doNo}: invoice ${inv.invoiceNo} has issued note(s) ${notes.join(", ")}. Put them back to Draft first.`,
          },
          409,
        );
      }
      try {
        const einv = await c.var.DB.prepare(
          "SELECT status FROM e_invoices WHERE invoiceId = ? AND status IN ('SUBMITTED','VALID') LIMIT 1",
        )
          .bind(inv.id)
          .first<{ status: string }>();
        if (einv) {
          return c.json(
            {
              success: false,
              error: `Cannot reverse ${existing.doNo}: invoice ${inv.invoiceNo} has an e-invoice already ${einv.status} at LHDN. Cancel the e-invoice first.`,
            },
            409,
          );
        }
      } catch {
        /* e_invoices table not present — nothing was submitted */
      }
    }
    if (invoices.length > 0) {
      const voidDenied = await requirePermission(c, "invoices", "void");
      if (voidDenied) return voidDenied;
    }

    const now = new Date().toISOString();
    const statements: D1PreparedStatement[] = [];
    for (const inv of invoices) {
      statements.push(
        c.var.DB.prepare(
          "UPDATE invoices SET status = 'CANCELLED', updated_at = ? WHERE id = ?",
        ).bind(now, inv.id),
      );
      const voided = await buildInvoiceVoidStatements(
        c,
        inv,
        { ...inv, status: "CANCELLED", updatedAt: now },
        now,
      );
      if (!voided.ok) {
        return c.json({ success: false, error: voided.error }, 500);
      }
      statements.push(...voided.statements);
    }

    const userId = (c as unknown as { get: (k: string) => unknown }).get("userId");
    const undo = await buildDoUndeliverStatements(
      c.var.DB,
      { id, doNo: existing.doNo, salesOrderId: existing.salesOrderId },
      invoices.map((inv) => inv.id),
      actorFromUserId(typeof userId === "string" ? userId : null),
      now,
    );
    statements.push(...undo.statements);

    await c.var.DB.batch(statements);

    await emitAudit(c, {
      resource: "delivery-orders",
      resourceId: id,
      action: "update",
      before: { status: existing.status },
      after: {
        status: "LOADED",
        reversedToDispatched: true,
        voidedInvoices: invoices.map((inv) => inv.invoiceNo),
      },
    });

    const updated = await fetchOrderWithItems(c.var.DB, id);
    return c.json({
      success: true,
      data: updated,
      voidedInvoices: invoices.map((inv) => inv.invoiceNo),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[POST /api/delivery-orders/:id/reverse-to-dispatched] failed:", msg);
    return c.json(
      { success: false, error: msg || "Failed to reverse delivery order" },
      500,
    );
  }
});

// ---------------------------------------------------------------------------
// GET /api/delivery-orders/:id/qr-token — authed QR endpoint for the driver
// scan flow. Lazily mints the DO's unguessable qrtoken (migration 0167,
// runtime self-applied) on first use and returns the public scan URL.
// Scanning the QR with a normal phone camera opens /d/<token> — no login —
// where the crew/driver can Mark Dispatched / Mark Delivered through the
// SAME transition path as the office buttons (routes/public-do-qr.ts).
// ---------------------------------------------------------------------------
app.get("/:id/qr-token", async (c) => {
  // Read-level gate — the QR is printed by whoever can view/print the DO
  // (same gate as /print-extras above). Minting the token is an idempotent
  // internal detail of "show me the QR".
  const denied = await requirePermission(c, "delivery-orders", "read");
  if (denied) return denied;
  const id = c.req.param("id");
  const exists = await c.var.DB.prepare(
    "SELECT id, doNo FROM delivery_orders WHERE id = ?",
  )
    .bind(id)
    .first<{ id: string; doNo: string }>();
  if (!exists) {
    return c.json({ success: false, error: "Delivery order not found" }, 404);
  }
  const token = await getOrCreateQrToken(c.var.DB, "delivery_orders", id);
  if (!token) {
    return c.json({ success: false, error: "Failed to generate QR token" }, 500);
  }
  return c.json({
    success: true,
    data: {
      token,
      url: qrScanUrl(new URL(c.req.url).origin, token),
      doNo: exists.doNo,
    },
  });
});

// ---------------------------------------------------------------------------
// Delivery photos, uploaded the moment they are taken (review H3-4, C2-3).
//   GET    /:id/pod-photos            — the DO's photos not yet in a POD, plus
//                                       the server's clock (`serverNow`), which
//                                       the page burns into each new photo
//   POST   /:id/pod-photos {dataUrl}  — store one (compressed + stamped) photo
//   DELETE /:id/pod-photos/:photoId   — drop one before the POD is confirmed
// The POD write (PUT /:id, proofOfDelivery.photoIds) copies them into the POD
// and deletes the drafts in the same batch. Registered BEFORE /:id.
// ---------------------------------------------------------------------------
app.get("/:id/pod-photos", async (c) => {
  const denied = await requirePermission(c, "delivery-orders", "read");
  if (denied) return denied;
  const id = c.req.param("id");
  const exists = await c.var.DB.prepare("SELECT id FROM delivery_orders WHERE id = ?")
    .bind(id)
    .first<{ id: string }>();
  if (!exists) return c.json({ success: false, error: "Delivery order not found" }, 404);
  const photos = await listPodPhotos(c.var.DB, id);
  return c.json({ success: true, data: photos, serverNow: new Date().toISOString() });
});

app.post("/:id/pod-photos", async (c) => {
  const denied = await requirePermission(c, "delivery-orders", "update");
  if (denied) return denied;
  const id = c.req.param("id");
  let body: { dataUrl?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, error: "Invalid JSON in request body" }, 400);
  }
  const problem = podPhotoProblem(body.dataUrl);
  if (problem) return c.json({ success: false, error: problem }, 400);
  const dataUrl = String(body.dataUrl);
  const existing = await c.var.DB.prepare("SELECT id, status FROM delivery_orders WHERE id = ?")
    .bind(id)
    .first<{ id: string; status: string }>();
  if (!existing) return c.json({ success: false, error: "Delivery order not found" }, 404);
  if (existing.status === "CANCELLED") {
    return c.json({ success: false, error: "This delivery order is cancelled." }, 409);
  }
  await ensurePodPhotosTable(c.var.DB);
  const photoId = `podph-${crypto.randomUUID().slice(0, 12)}`;
  const serverAt = new Date().toISOString();
  const userId = (c.get as unknown as (k: string) => string | undefined)("userId") ?? null;
  // The cap is IN the insert, so two photos sent at once cannot both land
  // past the fifth (refuse-only race guard).
  const res = await c.var.DB.prepare(
    `INSERT INTO delivery_pod_photos (id, org_id, do_id, data_url, server_at, created_by, size_chars)
     SELECT ?, ?, ?, ?, ?, ?, CAST(? AS INTEGER)
      WHERE (SELECT COUNT(*) FROM delivery_pod_photos WHERE do_id = ?) < CAST(? AS INTEGER)`,
  )
    .bind(photoId, getOrgId(c), id, dataUrl, serverAt, userId, dataUrl.length, id, MAX_POD_PHOTOS)
    .run();
  if (Number(res?.meta?.changes ?? 1) === 0) {
    return c.json(
      { success: false, error: `Up to ${MAX_POD_PHOTOS} photos per delivery. Remove one to add another.` },
      409,
    );
  }
  return c.json({ success: true, data: { id: photoId, serverAt }, serverNow: serverAt });
});

app.delete("/:id/pod-photos/:photoId", async (c) => {
  const denied = await requirePermission(c, "delivery-orders", "update");
  if (denied) return denied;
  await ensurePodPhotosTable(c.var.DB);
  await c.var.DB.prepare("DELETE FROM delivery_pod_photos WHERE id = ? AND do_id = ?")
    .bind(c.req.param("photoId"), c.req.param("id"))
    .run();
  return c.json({ success: true });
});

// GET /api/delivery-orders/:id/billable-lines — what is still un-invoiced.
//
// One delivery order can now be billed by SEVERAL invoices (2026-08-07), which
// means "Transfer to Invoice" can no longer just say "create the invoice" — the
// operator has to be able to see, and pick, WHAT is left. This is the read
// behind that dialog: every line with its delivered quantity, how much of it is
// already billed, and what remains.
//
// Registered BEFORE /:id (Hono matches in order).
app.get("/:id/billable-lines", async (c) => {
  const denied = await requirePermission(c, "delivery-orders", "read");
  if (denied) return denied;
  const id = c.req.param("id");
  const doRow = await c.var.DB.prepare(
    "SELECT id, doNo, status, salesOrderId FROM delivery_orders WHERE id = ?",
  )
    .bind(id)
    .first<{ id: string; doNo: string; status: string; salesOrderId: string | null }>();
  if (!doRow) {
    return c.json({ success: false, error: "Delivery order not found" }, 404);
  }
  const held = await noPriceHold(c.var.DB, doRow);
  if (held) return c.json({ success: false, error: held }, 409);
  // The read has to self-apply too: this is the first thing the invoice dialog
  // touches, and on a deployment where nothing has invoiced yet the columns
  // would not exist. Migration files are inert here (CLAUDE.md).
  await ensureDoPartialInvoiceColumns(c.var.DB);
  const st = await loadDoBillingState(c.var.DB, id);
  // The invoice bills only what is with the customer, so the dialog offers that.
  const { stayed, allAway } = await loadStayedQty(freshReads(c.var.DB), id, st.lines);
  const lines = st.lines.map((l, i) => ({ ...l, remainingQty: availableQty(stayed[i], l.invoicedQty) }));
  const remainingQty = lines.reduce((s, l) => s + l.remainingQty, 0);
  const cameBackQty = st.remainingQty - remainingQty;
  return c.json({
    success: true,
    data: {
      doNo: doRow.doNo,
      status: doRow.status,
      lines,
      totalQty: st.totalQty,
      invoicedQty: st.invoicedQty,
      remainingQty,
      // Not billed and not with the customer: billable once re-delivered.
      cameBackQty,
      fullyInvoiced: st.fullyInvoiced,
      liveInvoiceCount: st.liveInvoiceCount,
      // Present ⇒ this delivery predates per-line billing and is owned whole by
      // that one invoice. The dialog says so instead of offering a picker that
      // could not be honoured.
      legacyInvoiceNo: st.legacyInvoice?.invoiceNo ?? null,
      refusal:
        doBillingRefusal(doRow.doNo, st) ??
        (allAway ? cameBackRefusal(doRow.doNo) : null) ??
        (cameBackQty > 0 && remainingQty === 0 ? restCameBackRefusal(doRow.doNo) : null),
    },
  });
});

// GET /api/delivery-orders/:id — single + downstream documents
//
// Reverse link (owner 2026-08-01): delivery_returns.delivery_order_id points
// AT the DO, so a return was only discoverable from the Delivery Returns list.
// The DO page never mentioned returns at all — a delivery could have goods
// coming back (stock reversed, a credit note or a repair service order raised
// off it) and the DO it came from showed a clean DELIVERED/INVOICED document.
// idx_delivery_returns_do already exists (0207), so this is one index seek.
// Same `Promise.all` + `linkedX` shape as sales-orders.ts GET /:id.
app.get("/:id", async (c) => {
  // RBAC gate — single-record reads also require delivery-orders:read.
  const denied = await requirePermission(c, "delivery-orders", "read");
  if (denied) return denied;

  const id = c.req.param("id");
  const [order, lockReason, returnsRes] = await Promise.all([
    fetchOrderWithItems(c.var.DB, id),
    // Lock status (Invoice exists?) — surfaced to the DO detail page so the
    // edit form can disable + render a "locked because Invoice X exists" banner.
    checkDeliveryOrderLocked(c.var.DB, id),
    // return_no / return_type have NO column-rename-map.json entry, so the
    // physical snake_case names are spelled out with quoted camelCase aliases
    // (same convention as delivery-returns.ts HEADER_COLS). Best-effort: the
    // table is runtime-created by the delivery-returns route, so a site that
    // has never opened that module simply reports no returns.
    c.var.DB.prepare(
      `SELECT id, return_no AS "returnNo", status,
              return_type AS "returnType", reason,
              returned_at AS "returnedAt", created_at AS "createdAt"
         FROM delivery_returns
        WHERE delivery_order_id = ?
        ORDER BY created_at DESC`,
    )
      .bind(id)
      .all<{
        id: string;
        returnNo: string | null;
        status: string | null;
        returnType: string | null;
        reason: string | null;
        returnedAt: string | null;
        createdAt: string | null;
      }>()
      .catch(() => ({ results: [] })),
  ]);
  if (!order) {
    return c.json({ success: false, error: "Delivery order not found" }, 404);
  }
  const linkedReturns = (returnsRes.results ?? []).map((r) => ({
    id: r.id,
    returnNo: r.returnNo ?? "",
    status: r.status ?? "",
    returnType: r.returnType ?? "",
    reason: r.reason ?? "",
    returnedAt: r.returnedAt ?? null,
    createdAt: r.createdAt ?? null,
  }));
  return c.json({ success: true, data: order, lockReason, linkedReturns });
});

// PUT /api/delivery-orders/:id — update (supports status transitions, PoD,
// driver/lorry changes, and full item replacement).
app.put("/:id", async (c) => {
  // RBAC gate — every mutation path on the DO row goes through PUT, including
  // status transitions (load / dispatch / deliver / invoice), driver swaps,
  // and POD writes. Single delivery-orders:update gate covers all of them.
  const denied = await requirePermission(c, "delivery-orders", "update");
  if (denied) return denied;

  const id = c.req.param("id");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let body: Record<string, any>;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ success: false, error: "Invalid JSON in request body" }, 400);
  }
  const notMine = await denyForeignSourceOrders(c, body);
  if (notMine) return notMine;
  return applyDeliveryOrderUpdate(c, id, body);
});

// DELETE /api/delivery-orders/:id — only DRAFT rows are deletable.
app.delete("/:id", async (c) => {
  // RBAC gate — DO deletion is destructive, gated by delivery-orders:delete.
  const denied = await requirePermission(c, "delivery-orders", "delete");
  if (denied) return denied;

  const id = c.req.param("id");
  const existing = await c.var.DB.prepare(
    "SELECT id, status, doNo, salesOrderId FROM delivery_orders WHERE id = ?",
  )
    .bind(id)
    .first<{
      id: string;
      status: string;
      doNo: string | null;
      salesOrderId: string | null;
    }>();
  if (!existing) {
    return c.json({ success: false, error: "Delivery order not found" }, 404);
  }
  if (existing.status !== "DRAFT") {
    return c.json(
      {
        success: false,
        error: `Only DRAFT delivery orders can be deleted (current: ${existing.status})`,
      },
      400,
    );
  }
  const statements = [
    c.var.DB.prepare(
      "DELETE FROM delivery_order_items WHERE deliveryOrderId = ?",
    ).bind(id),
    c.var.DB.prepare("DELETE FROM delivery_orders WHERE id = ?").bind(id),
  ];
  if (existing.salesOrderId && existing.doNo) {
    statements.push(
      c.var.DB.prepare(SO_DO_STAMP_HANDBACK_SQL).bind(
        existing.salesOrderId,
        id,
        new Date().toISOString(),
        existing.salesOrderId,
        existing.doNo,
      ),
    );
  }
  await c.var.DB.batch(statements);

  // Audit emit (P3.4) — DO deletion. before-snapshot captures the status so
  // we know what was destroyed.
  await emitAudit(c, {
    resource: "delivery-orders",
    resourceId: id,
    action: "delete",
    before: {
      status: existing.status,
      doNo: existing.doNo,
      salesOrderId: existing.salesOrderId,
    },
  });

  return c.json({ success: true });
});

export default app;
