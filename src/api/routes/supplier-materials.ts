// ---------------------------------------------------------------------------
// D1-backed supplier-materials route.
//
// Mirrors src/api/routes/supplier-materials.ts. Backed by the
// `supplier_material_bindings` table (per-SKU price bindings with a validity
// window and main-supplier flag) — this is DIFFERENT from `supplier_materials`
// (which is the catalogue field nested in each Supplier, see suppliers.ts).
//
// Schema column `isMainSupplier` is INTEGER 0/1; we return it as boolean.
// ---------------------------------------------------------------------------
import { fabricCodeKey } from "../../lib/fabric-fifo";
import { Hono } from "hono";
import type { Env } from "../worker";
import { requirePermission, requireAnyRead } from "../lib/rbac";
import { SUPPLIERS_READ } from "../lib/read-gates";
import { ensureUnitPricePrecision } from "../lib/unit-price-precision";
import { ensureCnyCurrency } from "../lib/currency-checks";
import { normaliseCurrencyCode } from "../../lib/currency-code";
import { getOrgId } from "../lib/tenant";
import { actorName } from "../lib/actor-name";
import { emitAudit } from "../lib/audit";
import { todayYmdMY } from "../../lib/utils";
import {
  duplicateBindingMessage,
  ensureBindingUniqueIndex,
  findSameBinding,
  isUniqueViolation,
  listDuplicateBindings,
} from "../lib/supplier-binding-unique";
import { demoteOtherMainsStatement, listMultiMainItems } from "../lib/supplier-main-binding";
import { ensureSupplierPriceColumns, fillInvoicePrices, findInvoicePrices } from "../lib/supplier-invoice-price";

const app = new Hono<Env>();

type BindingRow = {
  id: string;
  supplierId: string;
  materialCode: string;
  materialName: string;
  supplierSku: string;
  // Supplier-side description for the SKU. Internal materialName describes
  // what we call the item; supplierDescription is what the supplier prints
  // on their PI/quote (often more detailed: pack size, finish, etc).
  // Wei Siang 2026-05-10: needed alongside Internal/Supplier code pair.
  supplierDescription: string | null;
  unitPrice: number;
  // MYR or CNY (the yuan, owner 2026-10-20); an old RMB reads as CNY.
  currency: string | null;
  leadTimeDays: number;
  paymentTerms: string | null;
  moq: number;
  // Legacy validity window (deprecated). Kept on the row so historical
  // bindings still read; the price model is now effective-dated (effectiveFrom).
  priceValidFrom: string | null;
  priceValidTo: string | null;
  // The date THIS price takes effect (effective-dated model, like Customer
  // Quotation / maintenance-config). Current price = newest effectiveFrom
  // <= today. Older bindings predate the column → fall back to priceValidFrom
  // (which was where the "from" date used to live).
  effectiveFrom: string | null;
  isMainSupplier: number;
  /** The invoice number the price was taken from; empty = a person typed it (supplier-invoice-price.ts). */
  priceSource?: string | null;
  price_source?: string | null;
  orgId?: string | null;
};

function rowToBinding(r: BindingRow) {
  // Effective date: prefer the new column; fall back to the legacy
  // priceValidFrom for rows that predate the migration (so existing bindings
  // surface a sensible "Effective From" instead of blank).
  const effectiveFrom = r.effectiveFrom ?? r.priceValidFrom ?? "";
  return {
    id: r.id,
    supplierId: r.supplierId,
    materialCode: r.materialCode,
    materialName: r.materialName,
    supplierSku: r.supplierSku,
    supplierDescription: r.supplierDescription ?? "",
    unitPrice: r.unitPrice,
    currency: normaliseCurrencyCode(r.currency),
    leadTimeDays: r.leadTimeDays,
    paymentTerms: r.paymentTerms ?? "NET30",
    moq: r.moq,
    effectiveFrom,
    // Legacy fields kept in the response for any remaining old consumers; new
    // UI reads effectiveFrom. priceValidFrom mirrors effectiveFrom so nothing
    // that still references the old key breaks.
    priceValidFrom: effectiveFrom,
    priceValidTo: r.priceValidTo ?? "",
    isMainSupplier: r.isMainSupplier === 1,
    priceSource: r.priceSource ?? r.price_source ?? "",
  };
}

const lastOrderedKey = (supplierId: string, code: string | null) => `${supplierId}|${fabricCodeKey(code)}`;

/** Latest PI or PO date per supplier + code, so the PO screen can tell who still supplies an item. */
async function loadLastOrdered(db: D1Database, orgId: string): Promise<Map<string, string>> {
  const [piRes, poRes] = await Promise.all([
    db
      .prepare(
        `SELECT pi.supplierId AS "supplierId", pii.materialCode AS "code", MAX(pi.invoiceDate) AS "at"
           FROM purchase_invoice_items pii
           JOIN purchase_invoices pi ON pi.id = pii.piId
          WHERE pi.orgId = ? AND pi.status <> 'CANCELLED' AND pii.materialCode IS NOT NULL
          GROUP BY pi.supplierId, pii.materialCode`,
      )
      .bind(orgId)
      .all<{ supplierId: string; code: string; at: string | null }>(),
    db
      .prepare(
        `SELECT po.supplierId AS "supplierId", poi.material_code AS "code", MAX(po.orderDate) AS "at"
           FROM purchase_order_items poi
           JOIN purchase_orders po ON po.id = poi.purchaseOrderId
          WHERE po.orgId = ? AND po.status <> 'CANCELLED' AND poi.material_code IS NOT NULL
          GROUP BY po.supplierId, poi.material_code`,
      )
      .bind(orgId)
      .all<{ supplierId: string; code: string; at: string | null }>(),
  ]);
  const out = new Map<string, string>();
  for (const r of [...(piRes.results ?? []), ...(poRes.results ?? [])]) {
    const key = lastOrderedKey(r.supplierId, r.code);
    const at = String(r.at ?? "").slice(0, 10);
    if (at > (out.get(key) ?? "")) out.set(key, at);
  }
  return out;
}

function todayIso(): string {
  return todayYmdMY();
}

function genId(): string {
  return `smb-${crypto.randomUUID().slice(0, 8)}`;
}

// Runtime self-apply (same pattern as ensureQrTokenColumns / ensureNotifyEmail
// Columns): the `supplier_description` column was referenced by this route's
// POST/PUT since 2026-05-10 but never migrated in, so EVERY create/edit of a
// SKU binding threw on the missing column and returned 400 "Invalid request
// body" (supplier-code edits silently did nothing). Land it on first use;
// migration 0174 makes it permanent. Idempotent + once per worker instance.
let bindingColumnsEnsured = false;
async function ensureBindingColumns(db: D1Database): Promise<void> {
  if (bindingColumnsEnsured) return;

  // Each ALTER is in its own try/catch so one failing column doesn't block
  // the others (the column may already exist or DDL may transiently reject).
  try {
    await db
      .prepare(
        "ALTER TABLE supplier_material_bindings ADD COLUMN IF NOT EXISTS supplier_description TEXT",
      )
      .run();
  } catch {
    /* already exists / transient — ignore */
  }
  // Effective-dated pricing (migration 0183): the date this price takes
  // effect. Current price = newest effectiveFrom <= today. Append-only audit
  // trail lives in price_histories (also carrying effective_from so the
  // Price Change Log shows the real effective date, not the system clock).
  try {
    await db
      .prepare(
        "ALTER TABLE supplier_material_bindings ADD COLUMN IF NOT EXISTS effective_from TEXT",
      )
      .run();
  } catch {
    /* already exists / transient — ignore */
  }
  try {
    await db
      .prepare(
        "ALTER TABLE price_histories ADD COLUMN IF NOT EXISTS effective_from TEXT",
      )
      .run();
  } catch {
    /* already exists / transient — ignore */
  }
  // price_source / made_from: a person's save clears both, so they must exist first.
  await ensureSupplierPriceColumns(db);
  bindingColumnsEnsured = true;
}

// GET /api/supplier-materials?supplierId=...&materialCode=...
//
// LEFT JOIN suppliers so each binding carries supplierName + supplierCode in
// the response — the mobile Price Comparison view (Raw Material detail) shows
// supplier NAMES, not opaque sup-XXX ids. Desktop reads supplierId direct so
// the addition is purely additive.
app.get("/", async (c) => {
  const refused = await requireAnyRead(c, SUPPLIERS_READ);
  if (refused) return refused;
  // The supplier price list is where a sub-cent price is TYPED, so opening it
  // is one of the paths that must guarantee the column can hold one.
  await ensureUnitPricePrecision(c.var.DB);
  const supplierId = c.req.query("supplierId");
  const materialCode = c.req.query("materialCode");
  const orgId = getOrgId(c);
  const where: string[] = ["b.orgId = ?"];
  const binds: unknown[] = [orgId];
  if (supplierId) {
    where.push("b.supplierId = ?");
    binds.push(supplierId);
  }
  if (materialCode) {
    where.push("b.materialCode = ?");
    binds.push(materialCode);
  }
  const sql = `
    SELECT b.*, s.name AS _supplier_name, s.code AS _supplier_code
    FROM supplier_material_bindings b
    LEFT JOIN suppliers s ON s.id = b.supplierId
    WHERE ${where.join(" AND ")}
    ORDER BY b.materialCode, b.unitPrice ASC`;
  const res = await c.var.DB.prepare(sql)
    .bind(...binds)
    .all<BindingRow & { _supplierName?: string | null; _supplierCode?: string | null }>();
  const lastOrdered = await loadLastOrdered(c.var.DB, orgId);
  const data = (res.results ?? []).map((r) => ({
    ...rowToBinding(r),
    supplierName: r._supplierName ?? "",
    supplierCode: r._supplierCode ?? "",
    lastOrderedAt: lastOrdered.get(lastOrderedKey(r.supplierId, r.materialCode)) ?? "",
  }));
  return c.json({ success: true, data });
});

// POST /api/supplier-materials — create a new price binding
app.post("/", async (c) => {
  const denied = await requirePermission(c, "supplier-materials", "create");
  if (denied) return denied;
  await ensureBindingColumns(c.var.DB);
  // O4: unique (org, supplier, material) backstop — created only when no old
  // duplicates exist; never throws, never touches existing rows.
  await ensureBindingUniqueIndex(c.var.DB);
  const orgId = getOrgId(c);
  let codeLabel = "";
  try {
    const body = await c.req.json();
    const { supplierId, materialCode, materialName, supplierSku, unitPrice } =
      body;
    if (
      !supplierId ||
      !materialCode ||
      !materialName ||
      !supplierSku ||
      unitPrice == null
    ) {
      return c.json(
        {
          success: false,
          error:
            "supplierId, materialCode, materialName, supplierSku, and unitPrice are required",
        },
        400,
      );
    }
    // O4: a supplier is bound to an item once. Refuse with the row to edit.
    codeLabel = String(materialCode);
    const same = await findSameBinding(c.var.DB, orgId, String(supplierId), String(materialCode));
    if (same) {
      return c.json(
        {
          success: false,
          code: "DUPLICATE_BINDING",
          existingBindingId: same.id,
          error: duplicateBindingMessage(same.supplierName, String(materialCode)),
        },
        409,
      );
    }
    const id = genId();
    // Effective date: when this price takes effect. Accept effectiveFrom; fall
    // back to the legacy priceValidFrom key, then to today. Owner ruling:
    // "today's price effective today" — a blank value means now.
    const effectiveFrom =
      body.effectiveFrom ?? body.priceValidFrom ?? todayIso();
    const row = {
      id,
      supplierId: String(supplierId),
      materialCode: String(materialCode),
      materialName: String(materialName),
      supplierSku: String(supplierSku),
      supplierDescription:
        body.supplierDescription != null ? String(body.supplierDescription) : "",
      unitPrice: Number(unitPrice),
      currency: normaliseCurrencyCode(body.currency) === "CNY" ? "CNY" : "MYR",
      // BUG-2026-08-13-154. These were `|| 7` and `|| 1`: leaving the fields
      // blank on the create form stored a lead time and an MOQ the supplier
      // never gave, and `/planning/mrp` then printed them UNDER THE SUPPLIER'S
      // NAME. The read side now renders "—" for the never-filled value, but a
      // read-side "—" cannot undo a literal already written to the table.
      //
      // 0 is the never-filled representation: both columns are
      // `INTEGER NOT NULL DEFAULT 0` (migrations 0001_init.sql:273,275), so
      // blank has no other encoding, and 0 is what the MRP read path already
      // treats as unknown. The PUT path (:336-341) was always honest — it
      // writes only what was supplied — so this makes POST match it.
      leadTimeDays: Number(body.leadTimeDays) || 0,
      paymentTerms: body.paymentTerms ?? "NET30",
      moq: Number(body.moq) || 0,
      effectiveFrom: String(effectiveFrom),
      isMainSupplier: body.isMainSupplier ? 1 : 0,
    };
    // Write both effectiveFrom (new) and priceValidFrom (legacy mirror) so the
    // column is populated either way and old reads still resolve. priceValidTo
    // is no longer collected; we leave it NULL going forward.
    // A CNY price first widens both tables' old ('MYR','RMB') CHECK.
    if (row.currency === "CNY") {
      await ensureCnyCurrency(c.var.DB, "supplier_material_bindings");
      await ensureCnyCurrency(c.var.DB, "price_histories");
    }
    const insertBinding = c.var.DB.prepare(
      `INSERT INTO supplier_material_bindings (id, orgId, supplierId, materialCode,
         materialName, supplierSku, supplierDescription, unitPrice, currency, leadTimeDays,
         paymentTerms, moq, effectiveFrom, priceValidFrom, isMainSupplier)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        row.id,
        orgId,
        row.supplierId,
        row.materialCode,
        row.materialName,
        row.supplierSku,
        row.supplierDescription,
        row.unitPrice,
        row.currency,
        row.leadTimeDays,
        row.paymentTerms,
        row.moq,
        row.effectiveFrom,
        row.effectiveFrom,
        row.isMainSupplier,
      );
    // H2 B1: saving as MAIN demotes the item's other main(s) in the same batch.
    if (row.isMainSupplier === 1) {
      await c.var.DB.batch([
        demoteOtherMainsStatement(c.var.DB, row.materialCode, id, orgId),
        insertBinding,
      ]);
    } else {
      await insertBinding.run();
    }
    // Seed the Price Change Log with the opening price (old = 0 → "first
    // price"). Append-only audit row carries the effective date so the log
    // shows the real effective date, not the system clock. Best-effort.
    try {
      await c.var.DB.prepare(
        `INSERT INTO price_histories (id, bindingId, supplierId, materialCode,
           oldPrice, newPrice, currency, changedDate, effectiveFrom, changedBy,
           reason, approvalStatus)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          `ph-${crypto.randomUUID().slice(0, 8)}`,
          id,
          row.supplierId,
          row.materialCode,
          0,
          row.unitPrice,
          row.currency,
          todayIso(),
          row.effectiveFrom,
          await actorName(c, body.changedBy),
          "Initial price",
          "APPROVED",
        )
        .run();
    } catch {
      /* history is best-effort; the binding create already succeeded */
    }
    const created = await c.var.DB.prepare(
      "SELECT * FROM supplier_material_bindings WHERE id = ?",
    )
      .bind(id)
      .first<BindingRow>();
    if (!created) {
      return c.json(
        { success: false, error: "Failed to create binding" },
        500,
      );
    }
    await emitAudit(c, { resource: "supplier-materials", resourceId: id, action: "create", after: rowToBinding(created) });
    return c.json({ success: true, data: rowToBinding(created) }, 201);
  } catch (err) {
    // Two creates of the same pair in the same second: the index refuses the
    // second one. Same message as the pre-check, not a generic failure.
    if (isUniqueViolation(err)) {
      return c.json(
        { success: false, code: "DUPLICATE_BINDING", error: duplicateBindingMessage("", codeLabel) },
        409,
      );
    }
    return c.json({ success: false, error: "Invalid request body" }, 400);
  }
});

// GET /api/supplier-materials/duplicates — READ-ONLY (O4). Every supplier +
// material pair bound more than once in this org: these block the unique index
// (ensureBindingUniqueIndex skips it while any exist). Nothing is deleted or
// merged here — cleaning them is the owner's call. Registered before "/:id".
app.get("/duplicates", async (c) => {
  const denied = await requirePermission(c, "supplier-materials", "read");
  if (denied) return denied;
  const groups = await listDuplicateBindings(c.var.DB, getOrgId(c));
  return c.json({
    success: true,
    data: groups,
    summary: {
      pairs: groups.length,
      surplusRows: groups.reduce((n, g) => n + g.count - 1, 0),
    },
  });
});

// GET /api/supplier-materials/multiple-main — READ-ONLY (review pass 2, H2 B1).
// Items that currently carry more than one main supplier binding. New saves
// demote the old main, so this list only shrinks; repairing the rows already
// there is a prod data write the owner decides on (Suppliers → SKU, or an
// approved clean-up). Registered before "/:id".
app.get("/multiple-main", async (c) => {
  const denied = await requirePermission(c, "supplier-materials", "read");
  if (denied) return denied;
  const items = await listMultiMainItems(c.var.DB, getOrgId(c));
  return c.json({
    success: true,
    data: items,
    summary: {
      items: items.length,
      extraMains: items.reduce((n, g) => n + g.count - 1, 0),
    },
  });
});

// GET /api/supplier-materials/price-gaps — READ-ONLY. The prices nobody set that
// the confirmed purchase invoices can fill, and apart from them the ones not
// sure of, with the reason. Registered before "/:id".
app.get("/price-gaps", async (c) => {
  const denied = await requirePermission(c, "supplier-materials", "read");
  if (denied) return denied;
  await ensureSupplierPriceColumns(c.var.DB);
  const { ready, unsure, setByPerson, current } = await findInvoicePrices(c.var.DB, getOrgId(c));
  const count = (action: string) => ready.filter((r) => r.action === action).length;
  return c.json({
    success: true,
    data: { ready, unsure },
    summary: {
      ready: ready.length,
      newRows: count("new"),
      emptyPrices: count("fill"),
      newerInvoice: count("follow"),
      suppliers: new Set(ready.map((r) => r.supplierId)).size,
      unitNotWrittenOnDocument: ready.filter((r) => r.unitFrom === "item").length,
      notSure: unsure.length,
      setByPerson,
      alreadyFilled: current,
    },
  });
});

// POST /api/supplier-materials/price-gaps/fill — fills exactly what the list
// above shows: all of it, or only `ids`. At most 500 a call; safe to repeat.
app.post("/price-gaps/fill", async (c) => {
  // It changes rows and makes new ones.
  const denied = (await requirePermission(c, "supplier-materials", "update")) ?? (await requirePermission(c, "supplier-materials", "create"));
  if (denied) return denied;
  const body = (await c.req.json().catch(() => ({}))) as { ids?: unknown } | null;
  const ids = body?.ids;
  if (ids !== undefined && (!Array.isArray(ids) || ids.some((x) => typeof x !== "string"))) {
    return c.json({ success: false, error: "ids must be a list of the ids shown by price-gaps" }, 400);
  }
  if (Array.isArray(ids) && ids.length > 500) {
    return c.json({ success: false, error: "At most 500 prices can be filled at once" }, 400);
  }
  await ensureBindingColumns(c.var.DB);
  await ensureBindingUniqueIndex(c.var.DB);
  const { filled, remaining } = await fillInvoicePrices(c.var.DB, getOrgId(c), await actorName(c), { ids: ids as string[] | undefined });
  const made = filled.filter((p) => p.action === "new").length;
  if (filled.length > 0) {
    await emitAudit(c, {
      resource: "supplier-materials",
      resourceId: "price-gaps",
      action: "fill-prices",
      after: {
        filled: filled.length,
        newRows: made,
        prices: filled.map((p) => ({ supplier: p.supplierName, item: p.materialCode, priceSen: p.priceSen, was: p.oldPriceSen, invoice: p.invoiceNo })),
      },
    });
  }
  return c.json({ success: true, data: { filled: filled.length, newRows: made, remaining, prices: filled } });
});

// GET /api/supplier-materials/:id
app.get("/:id", async (c) => {
  const refused = await requireAnyRead(c, SUPPLIERS_READ);
  if (refused) return refused;
  const id = c.req.param("id");
  const row = await c.var.DB.prepare(
    "SELECT * FROM supplier_material_bindings WHERE id = ?",
  )
    .bind(id)
    .first<BindingRow>();
  if (!row) return c.json({ success: false, error: "Binding not found" }, 404);
  return c.json({ success: true, data: rowToBinding(row) });
});

// PUT /api/supplier-materials/:id — shallow merge partial update
app.put("/:id", async (c) => {
  const denied = await requirePermission(c, "supplier-materials", "update");
  if (denied) return denied;
  await ensureBindingColumns(c.var.DB);
  await ensureBindingUniqueIndex(c.var.DB);
  const id = c.req.param("id");
  let codeLabel = "";
  const existing = await c.var.DB.prepare(
    "SELECT * FROM supplier_material_bindings WHERE id = ?",
  )
    .bind(id)
    .first<BindingRow>();
  if (!existing) {
    return c.json({ success: false, error: "Binding not found" }, 404);
  }
  try {
    const body = await c.req.json();
    const priceChanged =
      body.unitPrice !== undefined &&
      Number(body.unitPrice) !== Number(existing.unitPrice);
    const existingEffectiveFrom =
      existing.effectiveFrom ?? existing.priceValidFrom ?? "";
    // Effective-dated model: when the PRICE moves we stamp a new effective date
    // (caller-provided effectiveFrom, else today). When price is unchanged we
    // keep the existing effective date so a name/MOQ edit doesn't bump it.
    const newEffectiveFrom = priceChanged
      ? String(body.effectiveFrom ?? body.priceValidFrom ?? todayIso())
      : String(body.effectiveFrom ?? body.priceValidFrom ?? existingEffectiveFrom);
    const merged = {
      supplierId: body.supplierId ?? existing.supplierId,
      materialCode: body.materialCode ?? existing.materialCode,
      materialName: body.materialName ?? existing.materialName,
      supplierSku: body.supplierSku ?? existing.supplierSku,
      supplierDescription:
        body.supplierDescription !== undefined
          ? String(body.supplierDescription)
          : existing.supplierDescription ?? "",
      unitPrice:
        body.unitPrice !== undefined ? Number(body.unitPrice) : existing.unitPrice,
      currency: (() => {
        const typed = body.currency === undefined ? "" : normaliseCurrencyCode(body.currency, "");
        return typed === "MYR" || typed === "CNY" ? typed : normaliseCurrencyCode(existing.currency);
      })(),
      leadTimeDays:
        body.leadTimeDays !== undefined
          ? Number(body.leadTimeDays)
          : existing.leadTimeDays,
      paymentTerms: body.paymentTerms ?? existing.paymentTerms ?? "NET30",
      moq: body.moq !== undefined ? Number(body.moq) : existing.moq,
      effectiveFrom: newEffectiveFrom,
      isMainSupplier:
        body.isMainSupplier === undefined
          ? existing.isMainSupplier
          : body.isMainSupplier
            ? 1
            : 0,
    };
    // O4: moving this binding onto an item the supplier already has would
    // create a second row for the pair — refuse with the row to edit instead.
    codeLabel = String(merged.materialCode);
    if (
      String(merged.supplierId) !== String(existing.supplierId) ||
      String(merged.materialCode) !== String(existing.materialCode)
    ) {
      const same = await findSameBinding(
        c.var.DB,
        String(existing.orgId ?? getOrgId(c)),
        String(merged.supplierId),
        String(merged.materialCode),
        id,
      );
      if (same) {
        return c.json(
          {
            success: false,
            code: "DUPLICATE_BINDING",
            existingBindingId: same.id,
            error: duplicateBindingMessage(same.supplierName, String(merged.materialCode)),
          },
          409,
        );
      }
    }
    if (merged.currency === "CNY") {
      await ensureCnyCurrency(c.var.DB, "supplier_material_bindings");
      await ensureCnyCurrency(c.var.DB, "price_histories");
    }
    // A person who saves a price owns it: no invoice changes it from then on. A
    // save that sends no price (or moves nothing the price is about) leaves that open.
    const keepsSource =
      body.unitPrice === undefined &&
      String(merged.supplierId) === String(existing.supplierId) &&
      String(merged.materialCode) === String(existing.materialCode) &&
      merged.currency === normaliseCurrencyCode(existing.currency);
    // Write effectiveFrom (new) and mirror into priceValidFrom (legacy) so the
    // current price record always carries the effective date in both columns.
    const updateBinding = c.var.DB.prepare(
      `UPDATE supplier_material_bindings SET
         supplierId = ?, materialCode = ?, materialName = ?, supplierSku = ?,
         supplierDescription = ?, unitPrice = ?, currency = ?, leadTimeDays = ?,
         paymentTerms = ?, moq = ?, effectiveFrom = ?, priceValidFrom = ?,
         isMainSupplier = ?, price_source = ?, made_from = NULL
       WHERE id = ?`,
    )
      .bind(
        merged.supplierId,
        merged.materialCode,
        merged.materialName,
        merged.supplierSku,
        merged.supplierDescription,
        merged.unitPrice,
        merged.currency,
        merged.leadTimeDays,
        merged.paymentTerms,
        merged.moq,
        merged.effectiveFrom,
        merged.effectiveFrom,
        merged.isMainSupplier,
        keepsSource ? existing.priceSource ?? existing.price_source ?? null : null,
        id,
      );
    // H2 B1: saving as MAIN demotes the item's other main(s) in the same batch.
    if (merged.isMainSupplier === 1) {
      await c.var.DB.batch([
        demoteOtherMainsStatement(
          c.var.DB,
          String(merged.materialCode),
          id,
          String(existing.orgId ?? getOrgId(c)),
        ),
        updateBinding,
      ]);
    } else {
      await updateBinding.run();
    }
    // Append a price-history entry whenever the unit price moves — the trail is
    // APPEND-ONLY (a new row per change; the prior price is never overwritten),
    // which is what makes the Price Change Log auditable. The row carries
    // effectiveFrom so the log's Effective Date column is the price's effective
    // date, not the system clock. Fire-and-forget inside its own try/catch: a
    // history-write failure must never fail the edit (matches the "binding write
    // throws → 400" gotcha we already guard against).
    if (priceChanged) {
      try {
        await c.var.DB.prepare(
          `INSERT INTO price_histories (id, bindingId, supplierId, materialCode,
             oldPrice, newPrice, currency, changedDate, effectiveFrom, changedBy,
             reason, approvalStatus)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
          .bind(
            `ph-${crypto.randomUUID().slice(0, 8)}`,
            id,
            merged.supplierId,
            merged.materialCode,
            existing.unitPrice,
            merged.unitPrice,
            merged.currency,
            todayIso(),
            merged.effectiveFrom,
            await actorName(c, body.changedBy),
            "Price binding updated",
            "APPROVED",
          )
          .run();
      } catch {
        // history is best-effort; the binding update already succeeded
      }
    }
    const updated = await c.var.DB.prepare(
      "SELECT * FROM supplier_material_bindings WHERE id = ?",
    )
      .bind(id)
      .first<BindingRow>();
    if (!updated) {
      return c.json(
        { success: false, error: "Failed to reload binding" },
        500,
      );
    }
    await emitAudit(c, {
      resource: "supplier-materials",
      resourceId: id,
      action: "update",
      before: rowToBinding(existing),
      after: rowToBinding(updated),
    });
    return c.json({ success: true, data: rowToBinding(updated) });
  } catch (err) {
    if (isUniqueViolation(err)) {
      return c.json(
        { success: false, code: "DUPLICATE_BINDING", error: duplicateBindingMessage("", codeLabel) },
        409,
      );
    }
    return c.json({ success: false, error: "Invalid request body" }, 400);
  }
});

// DELETE /api/supplier-materials/:id
app.delete("/:id", async (c) => {
  const denied = await requirePermission(c, "supplier-materials", "delete");
  if (denied) return denied;
  const id = c.req.param("id");
  const existing = await c.var.DB.prepare(
    "SELECT * FROM supplier_material_bindings WHERE id = ?",
  )
    .bind(id)
    .first<BindingRow>();
  if (!existing) {
    return c.json({ success: false, error: "Binding not found" }, 404);
  }
  // price_histories.bindingId is ON DELETE CASCADE (0001_init), so deleting a
  // binding used to erase its whole price trail. Snapshot the trail into the
  // audit journal first, so "what did we pay and who changed it" survives.
  const trail = await c.var.DB.prepare(
    "SELECT * FROM price_histories WHERE bindingId = ? ORDER BY changedDate",
  )
    .bind(id)
    .all<Record<string, unknown>>()
    .catch(() => ({ results: [] as Record<string, unknown>[] }));
  await emitAudit(c, {
    resource: "supplier-materials",
    resourceId: id,
    action: "delete",
    before: { binding: rowToBinding(existing), priceHistory: trail.results ?? [] },
  });
  await c.var.DB.prepare("DELETE FROM supplier_material_bindings WHERE id = ?")
    .bind(id)
    .run();
  return c.json({ success: true, data: rowToBinding(existing) });
});

export default app;
