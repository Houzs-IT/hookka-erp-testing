// ---------------------------------------------------------------------------
// D1-backed purchase-orders route.
//
// Mirrors the old src/api/routes/purchase-orders.ts response shape so the SPA
// frontend does not need any changes. `items` is a nested array joined from
// the purchase_order_items table.
//
// Schema-note: D1 stores timestamps as `created_at`/`updated_at` (snake_case)
// but the TS type exposes `createdAt`/`updatedAt` (camelCase); the row->API
// mapper handles the rename.
// ---------------------------------------------------------------------------
import { tuples } from "../lib/sql-values";
import { todayYmdMY } from "../../lib/utils";
import { Hono } from "hono";
import type { Context } from "hono";
import { runSelfApply, memoizeSelfApply } from "../lib/self-apply";
import { ensureUnitPricePrecision } from "../lib/unit-price-precision";
import type { Env } from "../worker";
import { requirePermission } from "../lib/rbac";
import { textCapError, PO_HEADER_CAPS, PO_ITEM_CAPS } from "../lib/text-caps";
import { getOrgId } from "../lib/tenant";
import { poLineUnit, rmUnitMap } from "../../lib/material-variants";
import { emitAudit } from "../lib/audit";
import { editSides } from "../lib/audit-lines";
import { idempotent } from "../lib/idempotency";
import { availableQty as computeAvailableQty } from "../../lib/convert-chain";
import { createPurchaseOrderMirror, mirrorNotMade } from "../lib/intercompany-mirror-create";
import { openPoIdsDeliveredInFull } from "../lib/po-delivered";
import { ensureGrnItemPoRef, GRN_OF_PO_SQL } from "./grn";
import { editConflictMessage } from "../lib/edit-conflict";
import { mytYymm } from "../../lib/doc-number";
import {
  inactiveCodesFromRows,
  inactiveMaterialError,
  newlyAddedCodes,
  type RmActiveRow,
} from "../../lib/po-inactive-material";
import { pickSupplierDateSlot, readSupplierDates } from "../../lib/po-supplier-dates";
import { summarizePoGrns, type GrnHeaderLite, type GrnLineLink } from "../../lib/po-grn-refs";
import { nextMonthlyNumber } from "../lib/monthly-number";

const app = new Hono<Env>();

type PurchaseOrderRow = {
  id: string;
  poNo: string;
  supplierId: string;
  supplierName: string | null;
  subtotalSen: number;
  totalSen: number;
  status: string;
  orderDate: string | null;
  expectedDate: string | null;
  receivedDate: string | null;
  notes: string | null;
  // 3.1 — manual "Email to Supplier" button stamps this on each send so
  // the FE can show "Last sent: …" + a Resend affordance. Nullable until
  // first send. Column added by ensurePendingMigrations() below.
  lastEmailedAt: string | null;
  // Per-document purchase company override (HOOKKA / OHANA / HOUZS …).
  // Defaults from the supplier's purchaseOrgCode on create when omitted,
  // backfilled to HOOKKA for legacy rows by ensurePendingMigrations().
  purchase_org_code?: string | null;
  purchaseOrgCode?: string | null;
  createdAt: string | null;
  updatedAt: string | null;
};

type PurchaseOrderItemRow = {
  id: string;
  purchaseOrderId: string;
  materialCategory: string | null;
  // toCamel folds the snake_case DB column to materialCode on read; keep both
  // keys so the dual-key read works whether or not the adapter camel-cased it.
  material_code?: string | null;
  materialCode?: string | null;
  materialName: string | null;
  // CORRECTION 2026-08-13: the comment that stood here was wrong on its central
  // claim, and it has been used to reason about this column at least twice. It
  // said the column was created as camelCase `supplierSKU` and folded to
  // `suppliersku`, and that the rename-map entry `supplier_sku` names a column
  // that "never existed". The physical column IS `supplier_sku` —
  // `0001_init.sql:458` creates it and the production schema snapshot
  // `tests/db-schema.json` lists it under `purchase_order_items`.
  //
  // What that means for the read below: the pg shim's `columnFrom`
  // (`db-pg.ts:57`) resolves `supplier_sku` through the INVERSE of
  // `column-rename-map.json`, which has TWO entries pointing at it —
  // `"supplierSKU"` (line 815) and `"supplierSku"` (line 816). `Object.fromEntries`
  // keeps the LAST, so the driver delivers **`supplierSku`**. Both spellings
  // declared here are therefore dead, and `rowToItem`'s
  // `r.supplierSKU ?? r.suppliersku` never sees the stored value. Left as-is
  // deliberately — that is the layer audit's row 18 and fixing the read changes
  // what the PO detail derives per line; see BUG-2026-08-13-052 for the sibling
  // on the GRN side and why the pair needs one coupled change.
  supplierSKU?: string | null;
  suppliersku?: string | null;
  supplierSku?: string | null;
  quantity: number;
  unitPriceSen: number;
  totalSen: number;
  receivedQty: number;
  unit: string | null;
};

// PO lifecycle. RECEIVED → CLOSED added 2026-04-26 to match the
// frontend's "Close PO" action button on procurement/detail.tsx — the
// previous backend transition map ended at RECEIVED with no further
// allowed states, so clicking Close PO returned 400 (the audit caught
// this as a FE/BE drift). CLOSED is terminal: nothing more flows from
// it. CANCELLED is also terminal. HK-0119: CONFIRMED / PARTIAL_RECEIVED →
// CLOSED is the short-close for a PO the supplier under-delivered — the office
// bills from the PO without a GRN, so those POs never reach RECEIVED.
const VALID_TRANSITIONS: Record<string, string[]> = {
  DRAFT: ["SUBMITTED", "CANCELLED"],
  SUBMITTED: ["CONFIRMED", "CANCELLED"],
  CONFIRMED: ["PARTIAL_RECEIVED", "RECEIVED", "CLOSED", "CANCELLED"],
  PARTIAL_RECEIVED: ["RECEIVED", "CLOSED", "CANCELLED"],
  RECEIVED: ["CLOSED"],
  CLOSED: [],
  CANCELLED: [],
};

function rowToItem(r: PurchaseOrderItemRow) {
  // Convert-chain: per-line available-to-receive = quantity − receivedQty
  // (floored at 0). Exposed so the GRN convert picker can show remaining qty.
  const receivedQty = Number(r.receivedQty) || 0;
  return {
    id: r.id,
    materialCategory: r.materialCategory ?? "",
    materialCode: r.materialCode ?? r.material_code ?? "",
    materialName: r.materialName ?? "",
    supplierSKU: r.supplierSKU ?? r.suppliersku ?? "",
    quantity: r.quantity,
    unitPriceSen: r.unitPriceSen,
    totalSen: r.totalSen,
    receivedQty,
    availableQty: computeAvailableQty(Number(r.quantity) || 0, receivedQty),
    unit: r.unit ?? "pcs",
    // Document/paper order (2026-07-04) — the adapter camelCases line_no.
    lineNo: (r as { lineNo?: number | null }).lineNo ?? null,
  };
}

function rowToPO(row: PurchaseOrderRow, items: PurchaseOrderItemRow[] = []) {
  return {
    id: row.id,
    poNo: row.poNo,
    supplierId: row.supplierId,
    supplierName: row.supplierName ?? "",
    items: items.filter((i) => i.purchaseOrderId === row.id).map(rowToItem),
    subtotalSen: row.subtotalSen,
    totalSen: row.totalSen,
    status: row.status,
    orderDate: row.orderDate ?? "",
    expectedDate: row.expectedDate ?? "",
    receivedDate: row.receivedDate,
    notes: row.notes ?? "",
    lastEmailedAt: row.lastEmailedAt ?? null,
    // Dual-keyed read — Postgres folds snake_case to camelCase on some adapters
    // but raw rows stay snake_case. Default to HOOKKA when both are null.
    purchaseOrgCode: row.purchaseOrgCode ?? row.purchase_org_code ?? "HOOKKA",
    // Review H2-8: supplier delivery Date 1 + revised 2/3/4 (null = not given).
    supplierDates: readSupplierDates(row as unknown as Record<string, unknown>),
    createdAt: row.createdAt ?? "",
    updatedAt: row.updatedAt ?? "",
  };
}

// Supplier SKU lives on the (supplier, material) binding in supplier_materials,
// but a single internal code can have SEVERAL supplier SKUs under one supplier
// (e.g. PC151-01 → "COMFY IVORY SAND" @ RM7.50, "VANILLA" @ RM12, "STONE" @
// RM12). PO lines were meant to snapshot the chosen SKU but every line came
// back blank on prod (BUG-2026-07-02-002). So on read we RECOVER the SKU from
// the binding using supplier + code + PRICE — a match is used only when it is
// UNAMBIGUOUS (exactly one binding for the code, OR exactly one at the line's
// price). Same-price variants (VANILLA/STONE both RM12) stay blank rather than
// risk showing the wrong colour. A non-blank stored value always wins.
type SkuBinding = { sku: string; priceSen: number };
async function loadSupplierSkuBindings(
  db: D1Database,
  supplierIds: string[],
): Promise<Map<string, SkuBinding[]>> {
  const m = new Map<string, SkuBinding[]>();
  const ids = Array.from(new Set(supplierIds.filter(Boolean)));
  if (ids.length === 0) return m;
  const ph = ids.map(() => "?").join(", ");
  const res = await db
    .prepare(`SELECT * FROM supplier_material_bindings WHERE supplierId IN (${ph})`)
    .bind(...ids)
    .all<Record<string, unknown>>();
  for (const r of res.results ?? []) {
    const sid = String(r.supplierId ?? r.supplier_id ?? "");
    const code = String(r.materialCode ?? r.material_code ?? "").trim().toUpperCase();
    const sku = String(r.supplierSku ?? r.supplierSKU ?? r.supplier_sku ?? "").trim();
    const priceSen = Number(r.unitPrice ?? r.unit_price ?? 0) || 0;
    if (!sid || !code || !sku) continue;
    const key = `${sid}::${code}`;
    const list = m.get(key);
    if (list) list.push({ sku, priceSen });
    else m.set(key, [{ sku, priceSen }]);
  }
  return m;
}

// Fill any BLANK line Supplier SKU from the bindings — only when the match is
// unambiguous (see loadSupplierSkuBindings). Mutates the built PO objects.
function fillBlankSupplierSku(
  pos: Array<ReturnType<typeof rowToPO>>,
  bindings: Map<string, SkuBinding[]>,
): void {
  for (const po of pos) {
    if (!po.supplierId) continue;
    for (const it of po.items) {
      if (it.supplierSKU) continue;
      const code = String(it.materialCode ?? "").trim().toUpperCase();
      if (!code) continue;
      const cands = bindings.get(`${po.supplierId}::${code}`);
      if (!cands || cands.length === 0) continue;
      let pick = "";
      if (cands.length === 1) {
        pick = cands[0].sku; // one binding for this code → unambiguous
      } else {
        const priceMatches = cands.filter((c) => c.priceSen === it.unitPriceSen);
        if (priceMatches.length === 1) pick = priceMatches[0].sku; // price disambiguates
      }
      if (pick) it.supplierSKU = pick;
    }
  }
}

function genPoId(): string {
  return `po-${crypto.randomUUID().slice(0, 8)}`;
}
/** HK-0037: baseUOM of every raw material named by these lines (org-scoped). */
async function rmBaseUoms(
  db: D1Database,
  orgId: string,
  items: Array<Record<string, unknown>>,
): Promise<{ uom: Map<string, string>; inactive: Set<string> }> {
  const codes = [...new Set(items.map((i) => String(i.materialCode ?? "").trim().toUpperCase()).filter(Boolean))];
  if (codes.length === 0) return { uom: new Map(), inactive: new Set() };
  // D1 caps bound parameters at 100 per statement: orgId + 90 codes per query.
  // isActive / status ride along for review C2-8 (inactive codes) — same read.
  const rows: Array<{ itemCode: string; baseUOM: string | null } & RmActiveRow> = [];
  for (let i = 0; i < codes.length; i += 90) {
    const chunk = codes.slice(i, i + 90);
    const { results } = await db
      .prepare(
        `SELECT itemCode, baseUOM, isActive, status FROM raw_materials WHERE orgId = ? AND UPPER(TRIM(itemCode)) IN (${chunk.map(() => "?").join(",")})`,
      )
      .bind(orgId, ...chunk)
      .all<{ itemCode: string; baseUOM: string | null } & RmActiveRow>();
    rows.push(...(results ?? []));
  }
  return { uom: rmUnitMap(rows), inactive: inactiveCodesFromRows(rows) };
}

/**
 * Review C2-8 — the material codes on the payload that the PO does not carry
 * yet and whose every raw-material row is deactivated.
 */
function inactiveNewMaterials(
  inactive: Set<string>,
  items: Array<Record<string, unknown>>,
  existingCodes: Iterable<unknown> = [],
): string[] {
  return newlyAddedCodes(items as Array<{ materialCode?: unknown }>, existingCodes).filter((c) => inactive.has(c));
}

function genItemId(): string {
  return `poi-${crypto.randomUUID().slice(0, 8)}`;
}

// Compute the next-suffix poNo for the current YYMM prefix. Pure scan-and-
// increment — concurrency safety lives in the retry wrapper below.
export async function nextPoNoCandidate(db: D1Database): Promise<string> {
  const yymm = mytYymm();
  return nextMonthlyNumber(db, { table: "purchase_orders", column: "poNo" }, `PO-${yymm}-`);
}

// 5.3 — concurrency-safe poNo generator. Two simultaneous POSTs in the
// same month would otherwise collide on the bare scan above — both see
// the same max suffix, both compute the same next number, the second
// INSERT trips the new ux_purchase_orders_po_no UNIQUE index. We catch
// that 23505 / "UNIQUE" error path, re-scan, and retry up to 5 times
// (each retry races against any other in-flight inserts so it's not a
// fixed answer — re-scan picks up whichever insert just landed).
//
// NOTE: callers consume this poNo immediately in the same INSERT. If
// the INSERT fails with a UNIQUE collision, the caller catches and
// retries via tryGeneratePoNoAndInsert below.
const generatePoNo = nextPoNoCandidate;

const PO_NO_RETRY_LIMIT = 5;

// H3 B4: raised inside the PUT batch when the PO moved after it was read.
const PO_EDIT_CONFLICT = "PO_EDIT_CONFLICT";

function isPoNoUniqueViolation(err: unknown): boolean {
  if (!err) return false;
  const msg = err instanceof Error ? err.message : String(err);
  // Postgres 23505 / SQLite "UNIQUE constraint failed" / generic "duplicate"
  // are all surfaced through the same DB layer here.
  return (
    msg.includes("23505") ||
    msg.includes("UNIQUE constraint failed") ||
    /duplicate key/i.test(msg) ||
    /ux_purchase_orders_po_no/i.test(msg)
  );
}

// ── line_no: document/paper order for PO items (owner 2026-07-04) ──────────
// Item ids are RANDOM (`poi-<uuid8>`), so no existing column encodes the
// paper order, yet GRN receive matches lines positionally (poItemIndex).
// line_no is set from the request's array index on POST/PUT; pre-existing
// rows are backfilled in legacy id-order so saved GRN poItemIndex values keep
// pointing at the same lines. Runtime self-apply (migration files are inert
// on deploy). One DDL round-trip per isolate.
export const PO_ITEMS_ORDER = "ORDER BY line_no NULLS LAST, id";
let poItemLineNoEnsured = false;
export async function ensurePoItemLineNo(db: D1Database): Promise<void> {
  if (poItemLineNoEnsured) return;
  try {
    await db
      .prepare(
        "ALTER TABLE purchase_order_items ADD COLUMN IF NOT EXISTS line_no INTEGER",
      )
      .run();
    await db
      .prepare(
        `UPDATE purchase_order_items p
            SET line_no = r.rn
           FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY purchaseOrderId ORDER BY id) AS rn
                   FROM purchase_order_items
                  WHERE line_no IS NULL) r
          WHERE p.id = r.id AND p.line_no IS NULL`,
      )
      .run();
    poItemLineNoEnsured = true;
  } catch (err) {
    // Never block the request path — reads fall back to NULLS LAST, id.
    console.error("[purchase-orders] ensurePoItemLineNo failed:", err);
  }
}

async function fetchPOWithItems(db: D1Database, id: string) {
  await ensurePoItemLineNo(db);
  const [po, itemsRes] = await Promise.all([
    db
      .prepare("SELECT * FROM purchase_orders WHERE id = ?")
      .bind(id)
      .first<PurchaseOrderRow>(),
    db
      // Canonical item order (2026-07-04): line_no = document/paper order for
      // new POs; backfilled as the legacy id-order for pre-existing rows so
      // saved GRN poItemIndex values keep meaning the same lines. GRN receive
      // matches lines by poItemIndex against grn.ts reads using the SAME
      // ORDER BY — every consumer must agree or quantities land on the wrong
      // line. Postgres heap order is otherwise unguaranteed.
      .prepare(`SELECT * FROM purchase_order_items WHERE purchaseOrderId = ? ${PO_ITEMS_ORDER}`)
      .bind(id)
      .all<PurchaseOrderItemRow>(),
  ]);
  if (!po) return null;
  const built = rowToPO(po, itemsRes.results ?? []);
  // Recover blank line Supplier SKUs from the supplier binding (supplier + code
  // + price, unambiguous only). See loadSupplierSkuBindings / BUG-2026-07-02-002.
  const bindings = await loadSupplierSkuBindings(db, [built.supplierId]);
  fillBlankSupplierSku([built], bindings);
  return built;
}

// GET /api/purchase-orders — list all POs + items
app.get("/", async (c) => {
  // RBAC gate (P3.3-followup) — purchase-orders:read.
  const denied = await requirePermission(c, "purchase-orders", "read");
  if (denied) return denied;
  const orgId = getOrgId(c);
  await ensurePoItemLineNo(c.var.DB);
  // Opening the list is enough to widen the unit-price column — the schema fix
  // must not wait for somebody to save a document. Cheap after the first time.
  await ensureUnitPricePrecision(c.var.DB);

  // Opt-in pagination (mirrors sales-orders.ts). `?page=N&limit=M` applies SQL
  // LIMIT/OFFSET and scopes items to the page's POs; the response then carries
  // { total, page, limit }. Omitting BOTH preserves the full-list behavior the
  // list page falls back to whenever a filter/search is active — so a search
  // always sees EVERY PO, never just the current page (the search-safe rule).
  // 2026-08-01.
  const pageParam = c.req.query("page");
  const limitParam = c.req.query("limit");
  const paginate = pageParam !== undefined || limitParam !== undefined;
  const page = Math.max(1, parseInt(pageParam ?? "1", 10) || 1);
  const limit = Math.min(500, Math.max(1, parseInt(limitParam ?? "50", 10) || 50));

  let total: number | undefined;
  if (paginate) {
    const cnt = await c.var.DB
      .prepare("SELECT COUNT(*) AS n FROM purchase_orders WHERE orgId = ?")
      .bind(orgId)
      .first<{ n: number }>();
    total = Number(cnt?.n ?? 0);
  }

  const pos = paginate
    ? await c.var.DB
        .prepare(
          "SELECT * FROM purchase_orders WHERE orgId = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?",
        )
        .bind(orgId, limit, (page - 1) * limit)
        .all<PurchaseOrderRow>()
    : await c.var.DB
        .prepare(
          "SELECT * FROM purchase_orders WHERE orgId = ? ORDER BY created_at DESC, id DESC",
        )
        .bind(orgId)
        .all<PurchaseOrderRow>();
  const poRows = pos.results ?? [];
  // Scope items to the POs we return — was `WHERE orgId` with no LIMIT, loading
  // every item for the org on each render. Guard the "IN ()" case.
  const poIds = poRows.map((p) => p.id);
  const items = poIds.length
    ? await c.var.DB
        .prepare(
          `SELECT * FROM purchase_order_items WHERE purchaseOrderId IN (${poIds.map(() => "?").join(", ")}) ${PO_ITEMS_ORDER}`,
        )
        .bind(...poIds)
        .all<PurchaseOrderItemRow>()
    : { results: [] as PurchaseOrderItemRow[] };
  // Bucket the items by purchaseOrderId ONCE (was O(POs×items): rowToPO
  // re-filtered the whole items array for every PO). Byte-identical — rowToPO
  // still filters, now over the pre-scoped bucket, so PO_ITEMS_ORDER's ordering
  // rides through untouched.
  //
  // Measured on prod 2026-08-13: 165 POs × 369 items = 60,885 comparisons,
  // 1.3 ms → 0.1 ms. Cheap today; fixed because this list has no LIMIT unless
  // the caller opts into ?page, so the cost is ~2.24·N² in PO count and grows
  // with purchasing forever.
  const itemsByPoId = new Map<string, PurchaseOrderItemRow[]>();
  for (const it of items.results ?? []) {
    const arr = itemsByPoId.get(it.purchaseOrderId);
    if (arr) arr.push(it);
    else itemsByPoId.set(it.purchaseOrderId, [it]);
  }
  const data = poRows.map((p) =>
    rowToPO(p, itemsByPoId.get(p.id) ?? []),
  );
  // Recover blank line Supplier SKUs from the supplier bindings (one query for
  // every supplier in the page). See loadSupplierSkuBindings / BUG-2026-07-02-002.
  const bindings = await loadSupplierSkuBindings(
    c.var.DB,
    poRows.map((p) => p.supplierId),
  );
  fillBlankSupplierSku(data, bindings);
  // Review H2-3 / C2-7: each PO's GRN number(s) + received date (read-only).
  await attachPoGrnRefs(c.var.DB, data);
  return c.json(
    paginate
      ? { success: true, data, total, page, limit }
      : { success: true, data },
  );
});

/**
 * Review H2-3 / C2-7 — add `grnRefs` / `grnNumbers` / `grnDate` to each PO in
 * the list (in place). Two read-only queries over the returned POs (header poId, and the
 * line po_id of multi-PO receipts). A failure leaves the columns blank rather
 * than failing the list.
 */
export async function attachPoGrnRefs<T extends { id: string }>(
  db: D1Database,
  pos: T[],
): Promise<void> {
  const ids = pos.map((p) => p.id);
  let grns: GrnHeaderLite[] = [];
  let links: GrnLineLink[] = [];
  if (ids.length) {
    try {
      await ensureGrnItemPoRef(db);
      const ph = ids.map(() => "?").join(", ");
      const [gRes, lRes] = await Promise.all([
        db
          .prepare(
            `SELECT id, grnNumber, poId, receiveDate, status FROM grns WHERE poId IN (${ph}) OR id IN (SELECT grnId FROM grn_items WHERE po_id IN (${ph}))`,
          )
          .bind(...ids, ...ids)
          .all<Record<string, unknown>>(),
        db
          .prepare(`SELECT grnId, po_id FROM grn_items WHERE po_id IN (${ph})`)
          .bind(...ids)
          .all<Record<string, unknown>>(),
      ]);
      grns = (gRes.results ?? []).map((r) => ({
        id: String(r.id ?? ""),
        grnNumber: String(r.grnNumber ?? r.grn_number ?? ""),
        poId: String(r.poId ?? r.po_id ?? ""),
        receiveDate: String(r.receiveDate ?? r.receive_date ?? ""),
        status: String(r.status ?? ""),
      }));
      links = (lRes.results ?? []).map((r) => ({
        grnId: String(r.grnId ?? r.grn_id ?? ""),
        poId: String(r.poId ?? r.po_id ?? ""),
      }));
    } catch (err) {
      console.warn("[purchase-orders] GRN refs:", err);
    }
  }
  const summary = summarizePoGrns(ids, grns, links);
  for (const p of pos) {
    Object.assign(p, summary.get(p.id) ?? { grnRefs: [], grnNumbers: "", grnDate: "" });
  }
}

// GET /api/purchase-orders/stats — whole-dataset PO header rows (NO line items),
// so the list page's summary widgets (Draft / Confirmed counts, the overdue
// aging widget) always reflect EVERY PO even when the main list is showing a
// single paginated page. Items are the heavy, unbounded part and the widgets
// never need them — rowToPO reads status / expectedDate / totalSen straight
// off the PO row, so an items-less map is correct + cheap. The frontend reuses
// its existing isOverdue / aging logic over this payload unchanged. Registered
// BEFORE `/:id` so Hono doesn't route "stats" as an id. 2026-08-01.
app.get("/stats", async (c) => {
  const denied = await requirePermission(c, "purchase-orders", "read");
  if (denied) return denied;
  const orgId = getOrgId(c);
  const pos = await c.var.DB
    .prepare(
      "SELECT * FROM purchase_orders WHERE orgId = ? ORDER BY created_at DESC, id DESC",
    )
    .bind(orgId)
    .all<PurchaseOrderRow>();
  const delivered = await openPoIdsDeliveredInFull(c.var.DB, orgId);
  const rows = (pos.results ?? []).map((p) => ({
    ...rowToPO(p),
    deliveredInFull: delivered.has(p.id),
  }));
  return c.json({ success: true, data: rows, total: rows.length });
});

// POST /api/purchase-orders — create PO + items atomically
app.post("/", idempotent(), async (c) => {
  // RBAC gate (P3.3-followup) — purchase-orders:create.
  const denied = await requirePermission(c, "purchase-orders", "create");
  if (denied) return denied;
  // line_no column must exist before the item INSERTs below (self-apply).
  await ensurePoItemLineNo(c.var.DB);
  // 5.3 — make sure the unique-poNo index exists before we rely on it for
  // concurrency safety. Idempotent + cheap; same one-shot promise pattern
  // as sales-orders.ts.
  await ensurePendingMigrations(c.var.DB);
  try {
    const body = await c.req.json();
    // Free-text length caps (hardening batch 2026-11-08) — see lib/text-caps.ts.
    const tooLong = textCapError(body, PO_HEADER_CAPS, PO_ITEM_CAPS);
    if (tooLong) return c.json({ success: false, error: tooLong }, 400);
    const { supplierId, supplierName } = body;
    const rawItems = Array.isArray(body.items) ? body.items : [];
    if (!supplierId || !supplierName || rawItems.length === 0) {
      return c.json(
        {
          success: false,
          error: "supplierId, supplierName, and items are required",
        },
        400,
      );
    }
    const status: string = body.status ?? "DRAFT";
    // A new PO starts open; RECEIVED / CLOSED / CANCELLED are reached through their own checks.
    if (!["DRAFT", "SUBMITTED", "CONFIRMED"].includes(status)) {
      return c.json({ success: false, error: `A new purchase order cannot start as ${status}.` }, 400);
    }

    // Validate supplier exists + grab its default purchase company code so
    // an omitted body field inherits from the supplier rather than nulling.
    // Also read the Phase 3 dual-identity flags (isGroupCompany / group_org_code)
    // so we can decide whether this PO's seller is a sister group company and a
    // mirror SO should be raised. SELECT * so both dual-keyed camel/snake
    // projections are available and a missing column can't break the SELECT.
    const supplier = await c.var.DB.prepare(
      "SELECT * FROM suppliers WHERE id = ?",
    )
      .bind(supplierId)
      .first<{
        id: string;
        name?: string | null;
        purchaseOrgCode?: string | null;
        purchase_org_code?: string | null;
        isGroupCompany?: number | boolean | null;
        is_group_company?: number | boolean | null;
        groupOrgCode?: string | null;
        group_org_code?: string | null;
      }>();
    if (!supplier) {
      return c.json({ success: false, error: "Supplier not found" }, 400);
    }
    // Resolve purchase company: body wins → supplier's → HOOKKA. Never null.
    const supplierOrgCode =
      supplier.purchaseOrgCode ?? supplier.purchase_org_code ?? null;
    const purchaseOrgCode =
      (typeof body.purchaseOrgCode === "string" && body.purchaseOrgCode.trim()
        ? body.purchaseOrgCode.trim()
        : supplierOrgCode && String(supplierOrgCode).trim()
          ? String(supplierOrgCode).trim()
          : "HOOKKA");

    const poId = genPoId();
    const now = new Date().toISOString();
    const today = todayYmdMY();

    const poItems = rawItems as Array<Record<string, unknown>>;
    for (let i = 0; i < poItems.length; i++) {
      const q = Number(poItems[i].quantity);
      const p = Number(poItems[i].unitPriceSen);
      if (!Number.isFinite(q) || q < 0) {
        return c.json({ success: false, error: `items[${i}]: quantity must be a number >= 0` }, 400);
      }
      if (!Number.isFinite(p) || p < 0) {
        return c.json({ success: false, error: `items[${i}]: unitPriceSen must be a number >= 0` }, 400);
      }
    }
    const { uom: rmUom, inactive: rmInactive } = await rmBaseUoms(c.var.DB, getOrgId(c), poItems);
    // Review C2-8: a deactivated material can't be put on a new PO.
    const inactiveNew = inactiveNewMaterials(rmInactive, poItems);
    if (inactiveNew.length > 0) {
      return c.json({ success: false, error: inactiveMaterialError(inactiveNew) }, 400);
    }
    const items = poItems.map((item) => {
      const quantity = Number(item.quantity) || 0;
      const unitPriceSen = Number(item.unitPriceSen) || 0;
      return {
        id: genItemId(),
        materialCategory: (item.materialCategory as string) ?? "",
        materialCode: (item.materialCode as string) ?? "",
        materialName: (item.materialName as string) ?? "",
        supplierSKU: (item.supplierSKU as string) ?? "",
        quantity,
        unitPriceSen,
        totalSen: quantity * unitPriceSen,
        receivedQty: 0,
        unit: poLineUnit(rmUom, item.materialCode, item.unit),
      };
    });
    const subtotalSen = items.reduce((sum, i) => sum + i.totalSen, 0);

    const itemRows = items.map((item, i) => [
      item.id,
      poId,
      item.materialCategory,
      item.materialCode,
      item.materialName,
      item.supplierSKU,
      item.quantity,
      item.unitPriceSen,
      item.totalSen,
      item.receivedQty,
      item.unit,
      i + 1,
    ]);

    // 5.3 — retry-on-unique-collision. Two concurrent POSTs in the same
    // YYMM bucket would otherwise both compute the same suffix and the
    // second INSERT would trip ux_purchase_orders_po_no. We catch the
    // 23505 path, re-scan max+1 (which now includes whichever insert
    // just landed), and try again. After 5 attempts we give up and let
    // the operator retry — by then the contention storm is real.
    let poNo = await generatePoNo(c.var.DB);
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < PO_NO_RETRY_LIMIT; attempt++) {
      const statements = [
        c.var.DB.prepare(
          `INSERT INTO purchase_orders (id, poNo, supplierId, supplierName,
             subtotalSen, totalSen, status, orderDate, expectedDate, receivedDate,
             notes, purchase_org_code, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          poId,
          poNo,
          supplierId,
          supplierName,
          subtotalSen,
          subtotalSen,
          status,
          body.orderDate ?? today,
          body.expectedDate ?? "",
          null,
          body.notes ?? "",
          purchaseOrgCode,
          now,
          now,
        ),
        c.var.DB.prepare(
          `INSERT INTO purchase_order_items (id, purchaseOrderId,
             materialCategory, material_code, materialName, supplierSKU, quantity,
             unitPriceSen, totalSen, receivedQty, unit, line_no)
           VALUES ${tuples(itemRows)}`,
        ).bind(...itemRows.flat()),
      ];

      try {
        await c.var.DB.batch(statements);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (!isPoNoUniqueViolation(err)) {
          throw err;
        }
        // Re-scan to pick up whichever concurrent insert just won.
        poNo = await generatePoNo(c.var.DB);
      }
    }
    if (lastErr) {
      throw new Error(
        "PO number generation failed after 5 retries — concurrent insert storm",
      );
    }

    const created = await fetchPOWithItems(c.var.DB, poId);
    if (!created) {
      return c.json(
        { success: false, error: "Failed to create purchase order" },
        500,
      );
    }
    // Audit emit (P3.4) — PO create. Snapshot the after-state for the journal.
    await emitAudit(c, {
      resource: "purchase-orders",
      resourceId: poId,
      action: "create",
      after: created,
    });

    // Multi-Company Phase 3 — inter-company mirror. If this PO's seller is a
    // SISTER group company (supplier flagged group + its org code != the buyer)
    // and the global auto-mirror config is ON, raise a mirror SALES ORDER under
    // that sister with HOOKKA as the customer. ADDITIVE + non-blocking: any
    // failure here is logged and swallowed so a normal PO create is never
    // affected, and external POs never reach the DB work (the pure decision in
    // intercompany-mirror.ts short-circuits). Idempotent via
    // intercompany_mirror_log — a re-save/retry never double-creates.
    let mirrorError: string | null = null;
    try {
      const cfgRow = await c.var.DB
        .prepare("SELECT auto_create_mirror_docs FROM inter_company_config WHERE id = 1")
        .first<{ auto_create_mirror_docs?: number | boolean | null }>()
        .catch(() => null);
      const autoCreateMirrorDocs =
        cfgRow?.auto_create_mirror_docs === 1 ||
        cfgRow?.auto_create_mirror_docs === true;
      if (autoCreateMirrorDocs) {
        const mirrorResult = await createPurchaseOrderMirror(
          c.var.DB,
          {
            id: poId,
            poNo,
            orderDate: body.orderDate ?? today,
            purchaseOrgCode,
            supplier: {
              isGroupCompany:
                supplier.isGroupCompany === 1 ||
                supplier.isGroupCompany === true ||
                supplier.is_group_company === 1 ||
                supplier.is_group_company === true,
              groupOrgCode:
                supplier.groupOrgCode ?? supplier.group_org_code ?? null,
              name: supplier.name ?? supplierName ?? null,
            },
            items: items.map((it) => ({
              materialCode: it.materialCode,
              materialName: it.materialName,
              quantity: it.quantity,
              unitPriceSen: it.unitPriceSen,
            })),
          },
          { autoCreateMirrorDocs },
        );
        if (mirrorResult.created) {
          console.log(
            `[intercompany-mirror] PO ${poNo} (${poId}) → mirror SO ${mirrorResult.companySOId} (${mirrorResult.mirrorSoId})`,
          );
        } else {
          mirrorError = mirrorNotMade(mirrorResult.reason);
        }
      }
    } catch (mirrorErr) {
      // Never let a mirror failure break the PO create — the PO itself is
      // committed and correct. But "log only" meant the counterpart company
      // silently had no order at all while this side reported 201, so the
      // failure is reported on the response too (additive: absent when the
      // mirror succeeded or was not applicable, so no caller changes).
      const msg =
        mirrorErr instanceof Error ? mirrorErr.message : String(mirrorErr);
      console.error(
        "[intercompany-mirror] mirror creation failed for PO",
        poId,
        msg,
      );
      mirrorError = `Intercompany mirror not created: ${msg}`;
    }

    return c.json(
      mirrorError
        ? { success: true, data: created, movementErrors: [mirrorError] }
        : { success: true, data: created },
      201,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[POST /api/purchase-orders] failed:", msg, err);
    if (err instanceof SyntaxError) {
      return c.json({ success: false, error: "Invalid JSON in request body" }, 400);
    }
    return c.json({ success: false, error: msg || "Internal error creating purchase order" }, 500);
  }
});

// GET /api/purchase-orders/:id — single PO + items + downstream documents
//
// Reverse links (owner 2026-08-01). grns.po_id and purchase_invoices.
// purchase_order_id both point AT this PO, so the relationship was only
// discoverable from the child. The PO detail page compensated by downloading
// the ENTIRE /api/grn and /api/purchase-invoices lists on every render and
// filtering client-side — two unbounded payloads to answer "what came off
// this PO". Both columns are already indexed (idx_grns_po_id,
// idx_purchase_invoices_purchase_order_id), so the reverse lookup here is two
// index seeks. Same `Promise.all` + `linkedX` shape as sales-orders.ts.
app.get("/:id", async (c) => {
  const denied = await requirePermission(c, "purchase-orders", "read");
  if (denied) return denied;
  const id = c.req.param("id");
  await ensureGrnItemPoRef(c.var.DB);
  const [po, grnRes, piRes] = await Promise.all([
    fetchPOWithItems(c.var.DB, id),
    c.var.DB.prepare(
      `SELECT id, grnNumber, status, receiveDate, totalAmount
         FROM grns
        WHERE ${GRN_OF_PO_SQL}
        ORDER BY grnNumber`,
    )
      .bind(id, id)
      .all<{
        id: string;
        grnNumber: string | null;
        status: string | null;
        receiveDate: string | null;
        totalAmount: number | null;
      }>(),
    c.var.DB.prepare(
      `SELECT id, piNo, status, invoiceDate, amountSen
         FROM purchase_invoices
        WHERE purchaseOrderId = ?
        ORDER BY piNo`,
    )
      .bind(id)
      .all<{
        id: string;
        piNo: string | null;
        status: string | null;
        invoiceDate: string | null;
        amountSen: number | null;
      }>(),
  ]);
  if (!po) {
    return c.json({ success: false, error: "Purchase order not found" }, 404);
  }
  return c.json({
    success: true,
    data: po,
    linkedGRNs: (grnRes.results ?? []).map((g) => ({
      id: g.id,
      grnNumber: g.grnNumber ?? "",
      status: g.status ?? "",
      receiveDate: g.receiveDate ?? null,
      totalAmount: g.totalAmount ?? 0,
    })),
    linkedPIs: (piRes.results ?? []).map((p) => ({
      id: p.id,
      piNo: p.piNo ?? "",
      status: p.status ?? "",
      invoiceDate: p.invoiceDate ?? null,
      amountSen: p.amountSen ?? 0,
    })),
  });
});

// PUT /api/purchase-orders/:id — update scalar fields + optionally replace items
app.put("/:id", async (c) => {
  // RBAC gate (P3.3-followup) — base check is purchase-orders:update.
  // Status transitions get stricter row-level checks below:
  //   • SUBMITTED → CONFIRMED  ⇒ purchase-orders:approve
  //   • *         → RECEIVED   ⇒ purchase-orders:receive
  //   • *         → PARTIAL_RECEIVED ⇒ purchase-orders:receive
  const baseDenied = await requirePermission(c, "purchase-orders", "update");
  if (baseDenied) return baseDenied;
  const id = c.req.param("id");
  // line_no column must exist before the item re-INSERTs below (self-apply).
  await ensurePoItemLineNo(c.var.DB);
  try {
    const existing = await c.var.DB.prepare(
      "SELECT * FROM purchase_orders WHERE id = ?",
    )
      .bind(id)
      .first<PurchaseOrderRow>();
    if (!existing) {
      return c.json(
        { success: false, error: "Purchase order not found" },
        404,
      );
    }
    const body = await c.req.json();
    // Free-text length caps (hardening batch 2026-11-08) — see lib/text-caps.ts.
    const tooLong = textCapError(body, PO_HEADER_CAPS, PO_ITEM_CAPS);
    if (tooLong) return c.json({ success: false, error: tooLong }, 400);
    // Read only for the history, so a failure here never stops the save: null = lines left out.
    const linesBefore = body.items === undefined ? null
      : await c.var.DB.prepare(`SELECT * FROM purchase_order_items WHERE purchaseOrderId = ? ${PO_ITEMS_ORDER}`)
          .bind(id).all<PurchaseOrderItemRow>().then((r) => r.results ?? [], () => null);
    const now = new Date().toISOString();
    // Two people saving the same PO: the edit form sends the updatedAt it loaded.
    const staleMsg = editConflictMessage(existing as { updated_at?: unknown; updatedAt?: unknown }, body?.expectedUpdatedAt, "purchase order");
    if (staleMsg) return c.json({ success: false, error: staleMsg, conflict: true }, 409);

    // Lock supplier + line items once goods have been received against this PO.
    // A POSTED/CONFIRMED GRN has written rm_batches + cost_ledger against the
    // original supplier and prices; editing them here would desync stock/cost
    // from the document (and re-reading receivedQty from the body can even zero
    // it). Status / notes / date edits still flow through.
    const wantsSupplierChange =
      body.supplierId !== undefined && body.supplierId !== existing.supplierId;
    const wantsItemChange = body.items !== undefined;
    // The page locks these once a PO is finished; the server must too.
    if ((wantsSupplierChange || wantsItemChange) && ["RECEIVED", "CLOSED", "CANCELLED"].includes(existing.status)) {
      return c.json(
        { success: false, error: `A ${existing.status} purchase order's supplier and line items cannot be changed.` },
        409,
      );
    }
    if (wantsSupplierChange || wantsItemChange) {
      await ensureGrnItemPoRef(c.var.DB);
      const postedGrn = await c.var.DB.prepare(
        `SELECT id FROM grns WHERE ${GRN_OF_PO_SQL} AND status IN ('POSTED','CONFIRMED') LIMIT 1`,
      )
        .bind(id, id)
        .first<{ id: string }>();
      if (postedGrn) {
        return c.json(
          {
            success: false,
            error: "This PO already has a posted goods receipt — its supplier and line items are locked. Reverse/cancel the GRN first.",
          },
          409,
        );
      }
    }

    // Status transition validation
    if (body.status && body.status !== existing.status) {
      const allowed = VALID_TRANSITIONS[existing.status] || [];
      if (!allowed.includes(body.status)) {
        return c.json(
          {
            success: false,
            error: `Cannot transition from ${existing.status} to ${body.status}. Allowed: ${allowed.join(", ") || "none"}`,
          },
          400,
        );
      }

      // Row-level RBAC for the high-impact status flips.
      if (existing.status === "SUBMITTED" && body.status === "CONFIRMED") {
        const denied = await requirePermission(c, "purchase-orders", "approve");
        if (denied) return denied;
      }
      if (body.status === "RECEIVED" || body.status === "PARTIAL_RECEIVED") {
        const denied = await requirePermission(c, "purchase-orders", "receive");
        if (denied) return denied;
      }

      // 2.3 — Block direct PO→RECEIVED unless a POSTED GRN exists. The
      // previous behaviour auto-created an empty DRAFT GRN here as a
      // cascade, but that's worse than useful: it lets operators flip
      // RECEIVED without ever posting receipts to inventory, leaving
      // rm_batches + cost_ledger empty. Now: requires the operator to
      // create + post a GRN first. CONFIRMED is treated as committed
      // for this check (rare but legal — see grn.ts COMMITTED_STATUSES).
      // BUG-2026-11-28-611: PARTIAL_RECEIVED takes the same gate. The manual
      // "Mark Partially Received" flipped CONFIRMED POs with nothing received
      // (20 of the 40 newest PARTIAL_RECEIVED POs live had 0 received, no GRN),
      // and the GRN self-heal back to CONFIRMED only runs on GRN events.
      // Cancel takes the opposite gate: refused once a GRN is posted, because
      // cancelling leaves that GRN's stock + cost in place and hides Create
      // Invoice. Close PO (CLOSED) is the way to end a part-received PO.
      if (
        body.status === "RECEIVED" ||
        body.status === "PARTIAL_RECEIVED" ||
        body.status === "CANCELLED"
      ) {
        await ensureGrnItemPoRef(c.var.DB);
        const postedGrn = await c.var.DB.prepare(
          `SELECT id FROM grns
            WHERE ${GRN_OF_PO_SQL}
              AND status IN ('POSTED','CONFIRMED')
            LIMIT 1`,
        )
          .bind(id, id)
          .first<{ id: string }>();
        if (body.status === "CANCELLED") {
          if (postedGrn) {
            return c.json(
              {
                success: false,
                error:
                  "This PO has a posted goods receipt, so it cannot be cancelled. Use Close PO to end it, or cancel the GRN first.",
              },
              409,
            );
          }
        } else if (!postedGrn) {
          return c.json(
            {
              success: false,
              error:
                body.status === "PARTIAL_RECEIVED"
                  ? "Receive the goods first (create + post a GRN). The PO turns Partially Received by itself when a GRN is posted."
                  : "Create + post a GRN before marking received",
              requiresGrn: true,
            },
            412,
          );
        }
      }
    }

    const statements: D1PreparedStatement[] = [];
    let subtotalSen = existing.subtotalSen;
    let totalSen = existing.totalSen;

    // If items provided, replace them entirely and recompute totals
    if (body.items !== undefined) {
      const rawItems: Array<Record<string, unknown>> = Array.isArray(body.items)
        ? body.items
        : [];
      for (let i = 0; i < rawItems.length; i++) {
        const q = Number(rawItems[i].quantity);
        const p = Number(rawItems[i].unitPriceSen);
        if (!Number.isFinite(q) || q < 0) {
          return c.json({ success: false, error: `items[${i}]: quantity must be a number >= 0` }, 400);
        }
        if (!Number.isFinite(p) || p < 0) {
          return c.json({ success: false, error: `items[${i}]: unitPriceSen must be a number >= 0` }, 400);
        }
      }
      const { uom: rmUom, inactive: rmInactive } = await rmBaseUoms(c.var.DB, getOrgId(c), rawItems);
      // What is stored now decides whether a line was already received: the
      // payload's receivedQty is client-supplied and can be 0 or missing.
      const { results: storedLines } = await c.var.DB
        .prepare(
          "SELECT id, material_code, unit, receivedQty FROM purchase_order_items WHERE purchaseOrderId = ? ORDER BY line_no, id",
        )
        .bind(id)
        .all<{ id: string; material_code: string | null; unit: string | null; receivedQty: number | null }>();
      // Review C2-8: lines already on the PO stay editable; a material the PO
      // does not carry yet must be active.
      const inactiveNew = inactiveNewMaterials(
        rmInactive,
        rawItems,
        (storedLines ?? []).map((l) => l.material_code ?? (l as { materialCode?: string | null }).materialCode ?? ""),
      );
      if (inactiveNew.length > 0) {
        return c.json({ success: false, error: inactiveMaterialError(inactiveNew) }, 400);
      }
      const stored = new Map((storedLines ?? []).map((l) => [l.id, l]));
      // A payload line with no id (or an id we do not hold) is matched to the
      // stored line with the same materialCode, in line order, so a received
      // line is not re-unitised just because the client dropped its id.
      const claimed = new Set(
        rawItems.map((it) => String(it.id ?? "")).filter((x) => stored.has(x)),
      );
      const byCode = new Map<string, Array<{ id: string; unit: string | null; receivedQty: number | null }>>();
      for (const l of storedLines ?? []) {
        if (claimed.has(l.id)) continue;
        const k = String((l as { materialCode?: string | null }).materialCode ?? "").trim().toUpperCase();
        if (!k) continue;
        const q = byCode.get(k) ?? [];
        q.push(l);
        byCode.set(k, q);
      }
      const newItems = rawItems.map((item) => {
        const fallback = stored.has(String(item.id ?? ""))
          ? undefined
          : byCode.get(String(item.materialCode ?? "").trim().toUpperCase())?.shift();
        const prior = stored.get(String(item.id ?? "")) ?? fallback;
        const wasReceived = Number(prior?.receivedQty) > 0 || Number(item.receivedQty) > 0;
        const quantity = Number(item.quantity) || 0;
        const unitPriceSen = Number(item.unitPriceSen) || 0;
        return {
          id: (item.id as string) || genItemId(),
          materialCategory: (item.materialCategory as string) ?? "",
          materialCode: (item.materialCode as string) ?? "",
          materialName: (item.materialName as string) ?? "",
          supplierSKU: (item.supplierSKU as string) ?? "",
          quantity,
          unitPriceSen,
          totalSen: quantity * unitPriceSen,
          receivedQty: Number(item.receivedQty) || 0,
          // A line already (part-)received keeps its recorded unit: no conversion.
          unit: wasReceived
            ? (prior?.unit || (item.unit as string) || "pcs")
            : poLineUnit(rmUom, item.materialCode, item.unit),
        };
      });

      statements.push(
        c.var.DB.prepare(
          "DELETE FROM purchase_order_items WHERE purchaseOrderId = ?",
        ).bind(id),
      );
      let putLineNo = 0;
      for (const item of newItems) {
        putLineNo += 1;
        statements.push(
          c.var.DB.prepare(
            `INSERT INTO purchase_order_items (id, purchaseOrderId,
               materialCategory, material_code, materialName, supplierSKU, quantity,
               unitPriceSen, totalSen, receivedQty, unit, line_no)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).bind(
            item.id,
            id,
            item.materialCategory,
            item.materialCode,
            item.materialName,
            item.supplierSKU,
            item.quantity,
            item.unitPriceSen,
            item.totalSen,
            item.receivedQty,
            item.unit,
            putLineNo,
          ),
        );
      }
      subtotalSen = body.subtotalSen ?? newItems.reduce((s, i) => s + i.totalSen, 0);
      totalSen = body.totalSen ?? subtotalSen;
    } else {
      subtotalSen = body.subtotalSen ?? existing.subtotalSen;
      totalSen = body.totalSen ?? existing.totalSen;
    }

    const existingOrgCode =
      existing.purchaseOrgCode ?? existing.purchase_org_code ?? "HOOKKA";
    const merged = {
      supplierId: body.supplierId ?? existing.supplierId,
      supplierName: body.supplierName ?? existing.supplierName ?? "",
      status: body.status ?? existing.status,
      orderDate: body.orderDate ?? existing.orderDate ?? "",
      expectedDate: body.expectedDate ?? existing.expectedDate ?? "",
      receivedDate:
        body.receivedDate !== undefined
          ? body.receivedDate
          : existing.receivedDate,
      notes: body.notes ?? existing.notes ?? "",
      purchaseOrgCode:
        typeof body.purchaseOrgCode === "string" && body.purchaseOrgCode.trim()
          ? body.purchaseOrgCode.trim()
          : existingOrgCode,
    };

    statements.push(
      c.var.DB.prepare(
        `UPDATE purchase_orders SET
           supplierId = ?, supplierName = ?, subtotalSen = ?, totalSen = ?,
           status = ?, orderDate = ?, expectedDate = ?, receivedDate = ?,
           notes = ?, purchase_org_code = ?, updated_at = ?
         WHERE id = ?`,
      ).bind(
        merged.supplierId,
        merged.supplierName,
        subtotalSen,
        totalSen,
        merged.status,
        merged.orderDate,
        merged.expectedDate,
        merged.receivedDate,
        merged.notes,
        merged.purchaseOrgCode,
        now,
        id,
      ),
    );

    // 2.3 — Procurement cascade removed (formerly auto-created an empty
    // DRAFT GRN on PO→RECEIVED). The pre-flight check above now requires
    // a POSTED GRN before RECEIVED is allowed at all, so the auto-create
    // cascade was a no-op in practice and misleading in code: removed
    // to keep the receipt path single-sourced through grn.ts.

    // H3 B4 (review pass 2): the stale-edit check above compares in memory,
    // so two saves a few ms apart could both pass it. When the form sent
    // the updatedAt it loaded, the batch now opens by row-locking the PO and
    // re-checking updated_at against what this request read — the second
    // save waits for the first, sees the moved stamp and is refused (409).
    const stampRow = existing as { updated_at?: unknown; updatedAt?: unknown };
    const readStamp = stampRow.updatedAt ?? stampRow.updated_at;
    const readIso = readStamp == null || readStamp === "" ? null : new Date(readStamp as string).toISOString();
    if (body?.expectedUpdatedAt != null && body.expectedUpdatedAt !== "" && readIso && !Number.isNaN(Date.parse(readIso))) {
      statements.unshift(
        c.var.DB.prepare(
          `SELECT CASE WHEN date_trunc('milliseconds', updated_at::timestamptz) = date_trunc('milliseconds', ?::timestamptz)
                       THEN 1 ELSE CAST('${PO_EDIT_CONFLICT} ' || id AS INTEGER) END AS ok
             FROM purchase_orders WHERE id = ? FOR UPDATE`,
        ).bind(readIso, id),
      );
    }
    try {
      await c.var.DB.batch(statements);
    } catch (e) {
      if (String(e instanceof Error ? e.message : e).includes(PO_EDIT_CONFLICT)) {
        return c.json(
          { success: false, error: editConflictMessage({ updated_at: "moved" }, "read", "purchase order"), conflict: true },
          409,
        );
      }
      throw e;
    }

    // No supplier email on → SUBMITTED any more (HK-0113): the PO now goes out
    // from the operator's own mailbox via Mail Center with the PDF attached,
    // and a second, PDF-less noreply notice would only confuse the supplier.

    const updated = await fetchPOWithItems(c.var.DB, id);
    // PO create was audited but the edit path was not, even though this same
    // handler drives the status transitions that commit us to buying (SUBMITTED
    // → CONFIRMED → RECEIVED) and can rewrite supplier, prices and line items.
    // Snapshot both sides so a changed unit price or a re-pointed supplier is
    // traceable to who did it.
    await emitAudit(c, {
      resource: "purchase-orders",
      resourceId: id,
      action: "update",
      ...editSides(rowToPO(existing, linesBefore ?? []), updated, !!linesBefore, (l) => `Line ${l.lineNo ?? ""} ${l.materialCode || l.materialName}`, ["quantity", "unit", "unitPriceSen", "totalSen"]),
    });
    return c.json({ success: true, data: updated });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[PUT /api/purchase-orders/:id] failed:", msg, err);
    if (err instanceof SyntaxError) {
      return c.json({ success: false, error: "Invalid JSON in request body" }, 400);
    }
    return c.json({ success: false, error: msg || "Internal error updating purchase order" }, 500);
  }
});

// 3.1 — Self-applying migration for the lastEmailedAt column. Same module-
// level promise pattern as sales-orders.ts:1531. Idempotent ALTER so the
// column appears on first POST per isolate without a separate migration
// deploy. Translated by supabase-compat: lastEmailedAt → last_emailed_at
// (added to column-rename-map.json).
//
// 5.3 — additionally creates the UNIQUE index ux_purchase_orders_po_no so
// concurrent POSTs collide cleanly instead of double-issuing the same
// poNo. CREATE UNIQUE INDEX IF NOT EXISTS is idempotent on Postgres + D1.
// IMPORTANT: this will fail loudly on first run if duplicate poNos already
// exist on the table — that's intentional. The probe at GET
// /api/import/po-no-duplicates must return zero before this rolls out;
// otherwise the catch below swallows the error (best-effort) and the
// subsequent INSERT will keep working without uniqueness protection. To
// detect that case, call the probe explicitly before relying on retry
// behaviour.
let pendingMigrations: Promise<void> | null = null;
function ensurePendingMigrations(db: D1Database): Promise<void> {
  return memoizeSelfApply(() => pendingMigrations, (p) => { pendingMigrations = p; }, async () => {
    // A unit price is a RATE with four decimals of sen. Shared with the PI and
    // GRN routes so the three cannot drift apart again.
    await ensureUnitPricePrecision(db);
    const stmts = [
      "ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS lastEmailedAt TEXT",
      // 5.3 — concurrency guard for generatePoNo. The retry wrapper in
      // POST / depends on this index existing.
      "CREATE UNIQUE INDEX IF NOT EXISTS ux_purchase_orders_po_no ON purchase_orders(poNo)",
      // 0181 — real material_code column so new POs don't mash code into name.
      "ALTER TABLE purchase_order_items ADD COLUMN IF NOT EXISTS material_code TEXT",
      // Sub-cent unit prices moved to api/lib/unit-price-precision.ts — one
      // definition for all three procurement tables, applied from the read
      // paths as well as the write ones. See the call above.
      // 0200 — per-document purchase company override. Defaulted from the
      // supplier on create; never null in writes (HOOKKA fallback).
      "ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS purchase_org_code TEXT",
      "UPDATE purchase_orders SET purchase_org_code = 'HOOKKA' WHERE purchase_org_code IS NULL",
      // Multi-Company Phase 3 — dual-identity link on the supplier side. A
      // supplier that IS one of our group companies carries its org code here
      // (snake_case, default '' = a normal external supplier → nothing changes).
      // Paired with customers.group_org_code (ensured in customers.ts). This is
      // what lets the PO→SO mirror know the seller is a sister group company.
      "ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS group_org_code TEXT NOT NULL DEFAULT ''",
    ];
    await runSelfApply(db, "purchase-orders", stmts);
  });
}

// Review H2-8 — supplier delivery dates (Date 1, revised 2/3/4). Own memo so
// the four columns land even when the main self-apply round already ran.
let supplierDateColumnsEnsured: Promise<void> | null = null;
export function ensureSupplierDateColumns(db: D1Database): Promise<void> {
  return memoizeSelfApply(() => supplierDateColumnsEnsured, (p) => { supplierDateColumnsEnsured = p; }, () =>
    runSelfApply(db, "purchase-orders:supplier-dates", [
      "ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS supplier_date_1 TEXT",
      "ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS supplier_date_2 TEXT",
      "ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS supplier_date_3 TEXT",
      "ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS supplier_date_4 TEXT",
    ]),
  );
}

// POST /api/purchase-orders/:id/supplier-date — review H2-8. Body
// { date: "YYYY-MM-DD", slot?: 1|2|3|4|"next" } records a delivery date the
// supplier gave into the next empty slot (or the named one). A recorded slot
// is never overwritten or cleared: 409. The write is compare-and-set
// (`WHERE supplier_date_N IS NULL`), so two clicks cannot both fill a slot;
// the same date sent again is a no-op. Dates only — nothing is recomputed.
app.post("/:id/supplier-date", async (c) => {
  const denied = await requirePermission(c, "purchase-orders", "update");
  if (denied) return denied;
  const id = c.req.param("id");
  let body: { date?: unknown; slot?: unknown };
  try {
    body = (await c.req.json()) as { date?: unknown; slot?: unknown };
  } catch {
    return c.json({ success: false, error: "Invalid JSON in request body" }, 400);
  }
  // Columns first, before the read that judges the slots and the write.
  await ensureSupplierDateColumns(c.var.DB);
  const row = await c.var.DB
    .prepare("SELECT * FROM purchase_orders WHERE id = ?")
    .bind(id)
    .first<Record<string, unknown>>();
  if (!row) return c.json({ success: false, error: "Purchase order not found" }, 404);
  if (String(row.status ?? "") === "CANCELLED") {
    return c.json({ success: false, error: "This purchase order is cancelled." }, 409);
  }
  const date = String(body.date ?? "").trim();
  const pick = pickSupplierDateSlot(readSupplierDates(row), date, body.slot);
  if (!pick.ok) {
    return c.json({ success: false, code: pick.status === 409 ? "supplier_date_recorded" : undefined, error: pick.error }, pick.status);
  }
  if (pick.unchanged) {
    return c.json({ success: true, unchanged: true, data: await fetchPOWithItems(c.var.DB, id) });
  }
  const col = `supplier_date_${pick.slot}`; // slot is 1..4, validated above
  const now = new Date().toISOString();
  const res = await c.var.DB
    .prepare(`UPDATE purchase_orders SET ${col} = ?, updated_at = ? WHERE id = ? AND ${col} IS NULL`)
    .bind(date, now, id)
    .run();
  if (!res.meta?.changes) {
    return c.json(
      {
        success: false,
        code: "supplier_date_recorded",
        error: "Someone recorded this supplier date a moment ago. Reload the PO to see it.",
      },
      409,
    );
  }
  const updated = await fetchPOWithItems(c.var.DB, id);
  await emitAudit(c, {
    resource: "purchase-orders",
    resourceId: id,
    action: "update",
    before: { [col]: null },
    after: { [col]: date },
  });
  return c.json({ success: true, slot: pick.slot, data: updated });
});

// POST /api/purchase-orders/:id/mark-emailed — stamps lastEmailedAt after the
// PO detail page sent the PO through Mail Center (HK-0113). The mail itself
// goes via POST /api/mail-center/compose from the operator's own mailbox;
// this only records that it happened so "Last sent" shows on the PO.
app.post("/:id/mark-emailed", async (c) => {
  const denied = await requirePermission(c, "purchase-orders", "update");
  if (denied) return denied;
  await ensurePendingMigrations(c.var.DB);

  const id = c.req.param("id");
  const now = new Date().toISOString();
  try {
    const res = await c.var.DB
      .prepare(
        "UPDATE purchase_orders SET lastEmailedAt = ?, updated_at = ? WHERE id = ?",
      )
      .bind(now, now, id)
      .run();
    if (!res.meta?.changes) {
      return c.json({ success: false, error: "Purchase order not found" }, 404);
    }
    return c.json({ success: true, data: { lastEmailedAt: now } });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("[POST /api/purchase-orders/:id/mark-emailed] failed:", msg, err);
    return c.json(
      { success: false, error: msg || "Failed to record the email" },
      500,
    );
  }
});

// DELETE /api/purchase-orders/:id — cascades to items via FK
app.delete("/:id", async (c) => {
  const denied = await requirePermission(c, "purchase-orders", "delete");
  if (denied) return denied;
  const id = c.req.param("id");
  const existing = await fetchPOWithItems(c.var.DB, id);
  if (!existing) {
    return c.json({ success: false, error: "Purchase order not found" }, 404);
  }
  // Only a DRAFT never left the office; anything later is cancelled or closed, not deleted.
  if (existing.status !== "DRAFT") {
    return c.json(
      { success: false, error: `Only a DRAFT purchase order can be deleted (this one is ${existing.status}). Cancel or close it instead.` },
      409,
    );
  }
  try {
    // `AND status = 'DRAFT'`: a submit that lands between the read and here is not deleted.
    const res = await c.var.DB.prepare("DELETE FROM purchase_orders WHERE id = ? AND status = 'DRAFT'")
      .bind(id)
      .run();
    if ((res.meta?.changes ?? 1) === 0) {
      return c.json({ success: false, error: "The purchase order changed while deleting; reload and try again." }, 409);
    }
  } catch (err) {
    console.error("[DELETE /api/purchase-orders/:id]", err);
    return c.json({ success: false, error: "Could not delete the purchase order" }, 500);
  }

  // The delete cascades to purchase_order_items via FK, so the whole document —
  // supplier, prices, quantities — is destroyed in one statement with nothing
  // left behind. This event is the only surviving copy; snapshot the full
  // pre-state including items, not just the id.
  await emitAudit(c, {
    resource: "purchase-orders",
    resourceId: id,
    action: "delete",
    before: existing,
  });
  return c.json({ success: true, data: existing });
});

// ---------------------------------------------------------------------------
// createPurchaseOrdersAtomic — several POs in ONE database batch (owner
// 2026-11-24, MRP Proceed PO 「开 PO 改成服务器一次开完」, as Houzs' /from-sos):
// every PO, every line and the caller's extra statements (supplier bindings)
// commit together or not at all — never "half the suppliers got a PO".
// Same validation, line units and PO numbering as POST / ; consecutive numbers
// in the month, re-scanned on a unique collision. Audit + inter-company mirror
// run per PO after the commit, as POST / does.
export type AtomicPoDraft = {
  supplierId: string;
  supplierName: string;
  status: string;
  expectedDate: string;
  notes: string;
  items: Array<{ materialCategory: string; materialCode: string; materialName: string; supplierSKU: string; quantity: number; unitPriceSen: number; unit: string }>;
};
export type AtomicPoResult =
  | { ok: true; created: Array<{ id: string; poNo: string; supplierName: string; lines: number }>; mirrorErrors: string[] }
  | { ok: false; error: string };
export async function createPurchaseOrdersAtomic(
  c: Context<Env>,
  drafts: AtomicPoDraft[],
  extraStatements: D1PreparedStatement[] = [],
): Promise<AtomicPoResult> {
  const db = c.var.DB;
  await ensurePoItemLineNo(db);
  await ensurePendingMigrations(db);
  if (drafts.length === 0) return { ok: false, error: "Nothing to order" };
  const orgId = getOrgId(c);
  const allItems = drafts.flatMap((d) => d.items) as unknown as Array<Record<string, unknown>>;
  const { uom: rmUom, inactive: rmInactive } = await rmBaseUoms(db, orgId, allItems);
  const inactiveNew = inactiveNewMaterials(rmInactive, allItems);
  if (inactiveNew.length > 0) return { ok: false, error: inactiveMaterialError(inactiveNew) };
  type PreparedItem = AtomicPoDraft["items"][number] & { id: string; totalSen: number };
  type Prepared = { id: string; d: AtomicPoDraft; supplier: Record<string, unknown>; purchaseOrgCode: string; items: PreparedItem[]; subtotalSen: number };
  const prepared: Prepared[] = [];
  // Every supplier in one read (no query per PO).
  const supIds = [...new Set(drafts.map((d) => d.supplierId).filter(Boolean))];
  const supRes = supIds.length
    ? await db.prepare(`SELECT * FROM suppliers WHERE id IN (${supIds.map(() => "?").join(",")})`).bind(...supIds).all<Record<string, unknown>>()
    : { results: [] as Record<string, unknown>[] };
  const supById = new Map((supRes.results ?? []).map((r) => [String(r.id), r]));
  for (const d of drafts) {
    if (!d.supplierId || !d.supplierName || d.items.length === 0) return { ok: false, error: "Each PO needs a supplier and at least one line" };
    const supplier = supById.get(d.supplierId);
    if (!supplier) return { ok: false, error: `Supplier not found: ${d.supplierName}` };
    const orgCode = (supplier.purchaseOrgCode ?? supplier.purchase_org_code ?? null) as string | null;
    const items: PreparedItem[] = [];
    for (let i = 0; i < d.items.length; i++) {
      const it = d.items[i];
      const quantity = Number(it.quantity);
      const unitPriceSen = Number(it.unitPriceSen);
      if (!Number.isFinite(quantity) || quantity <= 0) return { ok: false, error: `${d.supplierName} line ${i + 1}: quantity must be more than 0` };
      if (!Number.isFinite(unitPriceSen) || unitPriceSen < 0) return { ok: false, error: `${d.supplierName} line ${i + 1}: price must be 0 or more` };
      items.push({ ...it, id: genItemId(), quantity, unitPriceSen, totalSen: quantity * unitPriceSen, unit: poLineUnit(rmUom, it.materialCode, it.unit) });
    }
    prepared.push({
      id: genPoId(),
      d,
      supplier,
      purchaseOrgCode: orgCode && String(orgCode).trim() ? String(orgCode).trim() : "HOOKKA",
      items,
      subtotalSen: items.reduce((a, x) => a + x.totalSen, 0),
    });
  }
  const now = new Date().toISOString();
  const today = todayYmdMY();
  let first = await generatePoNo(db);
  let poNos: string[] = [];
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < PO_NO_RETRY_LIMIT; attempt++) {
    const prefix = first.slice(0, first.lastIndexOf("-") + 1);
    const seq0 = Number(first.split("-").pop());
    poNos = prepared.map((_, i) => `${prefix}${String(seq0 + i).padStart(3, "0")}`);
    const statements: D1PreparedStatement[] = [...extraStatements];
    prepared.forEach((p, i) => {
      statements.push(
        db
          .prepare(
            `INSERT INTO purchase_orders (id, poNo, supplierId, supplierName,
               subtotalSen, totalSen, status, orderDate, expectedDate, receivedDate,
               notes, purchase_org_code, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(p.id, poNos[i], p.d.supplierId, p.d.supplierName, p.subtotalSen, p.subtotalSen, p.d.status, today, p.d.expectedDate ?? "", null, p.d.notes ?? "", p.purchaseOrgCode, now, now),
        ...p.items.map((it, idx) =>
          db
            .prepare(
              `INSERT INTO purchase_order_items (id, purchaseOrderId,
                 materialCategory, material_code, materialName, supplierSKU, quantity,
                 unitPriceSen, totalSen, receivedQty, unit, line_no)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(it.id, p.id, it.materialCategory, it.materialCode, it.materialName, it.supplierSKU, it.quantity, it.unitPriceSen, it.totalSen, 0, it.unit, idx + 1),
        ),
      );
    });
    try {
      await db.batch(statements);
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      if (!isPoNoUniqueViolation(err)) throw err;
      first = await generatePoNo(db);
    }
  }
  if (lastErr) throw new Error("PO number generation failed after 5 retries — concurrent insert storm");

  const mirrorErrors: string[] = [];
  const created: Array<{ id: string; poNo: string; supplierName: string; lines: number }> = [];
  const cfgRow = await db
    .prepare("SELECT auto_create_mirror_docs FROM inter_company_config WHERE id = 1")
    .first<{ auto_create_mirror_docs?: number | boolean | null }>()
    .catch(() => null);
  const autoCreateMirrorDocs = cfgRow?.auto_create_mirror_docs === 1 || cfgRow?.auto_create_mirror_docs === true;
  for (let i = 0; i < prepared.length; i++) {
    const p = prepared[i];
    created.push({ id: p.id, poNo: poNos[i], supplierName: p.d.supplierName, lines: p.items.length });
    // The after-state as written (the batch above), without a re-read per PO.
    const after = { id: p.id, poNo: poNos[i], supplierId: p.d.supplierId, supplierName: p.d.supplierName, status: p.d.status, orderDate: today, expectedDate: p.d.expectedDate ?? "", notes: p.d.notes ?? "", subtotalSen: p.subtotalSen, totalSen: p.subtotalSen, purchaseOrgCode: p.purchaseOrgCode, items: p.items };
    await emitAudit(c, { resource: "purchase-orders", resourceId: p.id, action: "create", after });
    if (!autoCreateMirrorDocs) continue;
    try {
      const s = p.supplier;
      const mirror = await createPurchaseOrderMirror(
        db,
        {
          id: p.id,
          poNo: poNos[i],
          orderDate: today,
          purchaseOrgCode: p.purchaseOrgCode,
          supplier: {
            isGroupCompany: s.isGroupCompany === 1 || s.isGroupCompany === true || s.is_group_company === 1 || s.is_group_company === true,
            groupOrgCode: (s.groupOrgCode ?? s.group_org_code ?? null) as string | null,
            name: (s.name as string | null) ?? p.d.supplierName,
          },
          items: p.items.map((it) => ({ materialCode: it.materialCode, materialName: it.materialName, quantity: it.quantity, unitPriceSen: it.unitPriceSen })),
        },
        { autoCreateMirrorDocs },
      );
      const why = mirror.created ? null : mirrorNotMade(mirror.reason);
      if (why) mirrorErrors.push(`${poNos[i]}: ${why}`);
    } catch (mirrorErr) {
      mirrorErrors.push(`${poNos[i]}: intercompany mirror not created: ${mirrorErr instanceof Error ? mirrorErr.message : String(mirrorErr)}`);
    }
  }
  return { ok: true, created, mirrorErrors };
}

export default app;
