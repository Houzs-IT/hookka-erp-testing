// ---------------------------------------------------------------------------
// Sofa combo rules — append-only effective-dated combo deals for sofa modules.
//
// Each row says "if a customer buys these componentSizes together for this
// baseModel at this fabricTier, charge pricesByHeight[seatHeight] instead of
// summing the per-module prices". Resolver (used downstream by sales/create
// detection in Phase 3c — NOT in this PR) picks the newest row scoped by
// (baseModel, componentSizes, fabricTier, customerId) where effectiveFrom
// <= today. customerId NULL = company-wide; set = customer override.
//
// Pattern matches customer-products.ts: same JSON helper, idiomatic
// c.var.DB usage, same { success, data } shape, append-only history.
// componentSizes is canonicalised (sorted ascending) before storage so
// "L+2A" and "2A+L" collapse to the same JSON key — the resolver does
// the same sort on the lookup side.
//
// Endpoints:
//   GET    /                               list rules (filter by ?baseModel / ?customerId)
//   POST   /                               create new effective-dated rule
//   DELETE /:id                            remove one rule
//
// No PUT — edits = new effective-dated row, mirroring product_prices /
// customer_product_prices.
// ---------------------------------------------------------------------------
import { Hono } from "hono";
import type { Env } from "../worker";
import { requirePermission } from "../lib/rbac";
import {
  customerScopeSql as salespersonScopeSql,
  denyForeignCustomerWrite,
  denyForeignRecord,
} from "../lib/customer-scope";
import { todayYmdMY } from "../../lib/utils";
import { emitAudit } from "../lib/audit";
import { isFromCompany, keepCustomerComboPrices, ownComboCustomers } from "../lib/own-combo-prices";

const app = new Hono<Env>();

const FABRIC_TIERS = ["ANY", "PRICE_1", "PRICE_2", "PRICE_3"] as const;
type FabricTier = (typeof FABRIC_TIERS)[number];

type SofaComboRuleRow = {
  id: string;
  baseModel: string;
  componentSizes: string; // JSON sorted array, e.g. '["2A","L"]'
  fabricTier: FabricTier;
  pricesByHeight: string; // JSON object, e.g. '{"24":180000,...}'
  customerId: string | null;
  effectiveFrom: string;
  notes: string | null;
  createdAt: string;
  createdBy: string | null;
};

type JoinedRow = SofaComboRuleRow & { customerName: string | null };

function todayIso(): string {
  return todayYmdMY();
}

function genId(): string {
  return `scr-${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`;
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

// Canonicalise componentSizes. Storage shape is now an array of OR-groups:
//
//   [["2A(LHF)","2A(RHF)"], ["L(LHF)","L(RHF)"]]
//
// Each group is "any-of": at SO-detection time the cart needs at least one
// module matching some entry in each group. Groups together are "all-of".
// Lets a single rule cover all four handedness variants of a 2A+L deal.
//
// Backwards-compat: if the caller posts a flat string[] (legacy shape used
// by the first iteration of this UI), each element is wrapped into its own
// 1-element group. Sorted within groups + across groups so equivalent
// shapes hash to the same JSON.
function canonicalSizes(input: unknown): string[][] | null {
  if (!Array.isArray(input)) return null;
  // Detect legacy flat shape (string[]) and wrap to grouped shape.
  const groups: unknown[] =
    input.length > 0 && typeof input[0] === "string"
      ? input.map((v) => [v])
      : input;
  const cleaned: string[][] = [];
  for (const g of groups) {
    if (!Array.isArray(g)) return null;
    const inner: string[] = [];
    for (const v of g) {
      if (typeof v !== "string") return null;
      const t = v.trim();
      if (!t) continue;
      if (!inner.includes(t)) inner.push(t);
    }
    if (inner.length === 0) continue;
    cleaned.push(inner.slice().sort());
  }
  if (cleaned.length === 0) return null;
  cleaned.sort((a, b) => a[0].localeCompare(b[0]));
  return cleaned;
}

function isValidPricesByHeight(input: unknown): input is Record<string, number> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  for (const v of Object.values(input as Record<string, unknown>)) {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return false;
  }
  return Object.keys(input as Record<string, unknown>).length > 0;
}

function isValidFabricTier(t: unknown): t is FabricTier {
  return typeof t === "string" && (FABRIC_TIERS as readonly string[]).includes(t);
}

// ---------------------------------------------------------------------------
// GET /api/sofa-combos
// ---------------------------------------------------------------------------
app.get("/", async (c) => {
  // Combo pricing is a per-customer PRICE list and had no gate at all — anyone
  // who could reach the page could read it. Owner 2026-08-05 removed it from
  // R&D; that only means anything if the endpoint enforces it too.
  const denied = await requirePermission(c, "sofa-combos", "read");
  if (denied) return denied;
  const baseModel = c.req.query("baseModel");
  const customerId = c.req.query("customerId");
  // When set with a real customerId, the response also includes
  // company-wide (customerId IS NULL) combos whose baseModel matches a
  // product this customer is assigned (via customer_products). Lets the
  // customer's combo panel surface "All customers" combos that
  // ACTUALLY apply to them, instead of nothing or everything.
  const includeApplicableMaster =
    c.req.query("includeApplicableMaster") === "true";
  // Every rule a new order of this customer is priced with (the order screen).
  const forOrder = c.req.query("forOrder") === "true";
  // A customer with combo prices of its own is not touched by the company's.
  const companyApplies =
    !!customerId && (includeApplicableMaster || forOrder) &&
    !(await ownComboCustomers(c.var.DB, customerId)).has(customerId);

  const where: string[] = [];
  const binds: unknown[] = [];
  if (baseModel) {
    where.push("scr.baseModel = ?");
    binds.push(baseModel);
  }
  let customerScopeSql = "";
  if (customerId) {
    if (customerId === "null" || customerId === "NULL") {
      where.push("scr.customerId IS NULL");
    } else if (forOrder && companyApplies) {
      where.push("(scr.customerId = ? OR scr.customerId IS NULL)");
      binds.push(customerId);
    } else if (includeApplicableMaster && companyApplies) {
      // OR clause: customer-specific rows OR company-wide rows whose
      // baseModel is in the customer's assigned product baseModels.
      // Compute the assigned baseModels first.
      const cpRes = await c.var.DB
        .prepare(
          `SELECT DISTINCT p.code FROM customer_products cp
             JOIN products p ON p.id = cp.productId
            WHERE cp.customerId = ?`,
        )
        .bind(customerId)
        .all<{ code: string }>();
      const baseModels = new Set<string>();
      for (const r of cpRes.results ?? []) {
        // baseModel = first segment before the first '-' (matches the
        // pattern used elsewhere: "5535-2A(LHF)" → "5535").
        const bm = (r.code || "").split("-")[0];
        if (bm) baseModels.add(bm);
      }
      if (baseModels.size === 0) {
        // Customer has no assigned products → only their customer-scoped
        // combos qualify; no master overlay.
        where.push("scr.customerId = ?");
        binds.push(customerId);
      } else {
        const bmList = Array.from(baseModels);
        const placeholders = bmList.map(() => "?").join(",");
        customerScopeSql =
          `(scr.customerId = ? OR (scr.customerId IS NULL AND scr.baseModel IN (${placeholders})))`;
        binds.push(customerId, ...bmList);
        where.push(customerScopeSql);
      }
    } else {
      where.push("scr.customerId = ?");
      binds.push(customerId);
    }
  }
  if (customerId && customerId !== "null" && customerId !== "NULL") {
    const notMine = await denyForeignCustomerWrite(c, customerId);
    if (notMine) return notMine;
  }
  // Company-wide combos (no customer) stay visible to everyone.
  const mine = await salespersonScopeSql(c, "scr.customerId");
  if (mine.clause) {
    where.push(mine.clause);
    binds.push(...mine.binds);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

  const res = await c.var.DB.prepare(
    `SELECT scr.*, cu.name AS "customerName"
       FROM sofa_combo_rules scr
       LEFT JOIN customers cu ON cu.id = scr.customerId
       ${whereSql}
       ORDER BY scr.baseModel, scr.effectiveFrom DESC, scr.created_at DESC`,
  )
    .bind(...binds)
    .all<JoinedRow>();

  const data = (res.results ?? []).map((r) => ({
    id: r.id,
    baseModel: r.baseModel,
    componentSizes: parseJson<string[][]>(r.componentSizes, []),
    fabricTier: r.fabricTier,
    pricesByHeight: parseJson<Record<string, number>>(r.pricesByHeight, {}),
    customerId: r.customerId,
    customerName: r.customerName,
    fromCompany: isFromCompany(r),
    effectiveFrom: r.effectiveFrom,
    notes: r.notes ?? "",
    createdAt: r.createdAt,
    createdBy: r.createdBy,
  }));

  return c.json({ success: true, data });
});

// ---------------------------------------------------------------------------
// POST /api/sofa-combos — append-only create
// ---------------------------------------------------------------------------
app.post("/", async (c) => {
  const denied = await requirePermission(c, "sofa-combos", "create");
  if (denied) return denied;

  try {
    const body = await c.req.json();
    const baseModel = String(body.baseModel ?? "").trim();
    const fabricTier = body.fabricTier;
    const effectiveFrom = String(body.effectiveFrom ?? "").trim();

    if (!baseModel) {
      return c.json({ success: false, error: "baseModel is required" }, 400);
    }
    if (!isValidFabricTier(fabricTier)) {
      return c.json(
        {
          success: false,
          error: `fabricTier must be one of ${FABRIC_TIERS.join(", ")}`,
        },
        400,
      );
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom)) {
      return c.json(
        { success: false, error: "effectiveFrom (YYYY-MM-DD) is required" },
        400,
      );
    }

    const sizes = canonicalSizes(body.componentSizes);
    if (!sizes) {
      return c.json(
        {
          success: false,
          error: "componentSizes must be a non-empty array of strings",
        },
        400,
      );
    }
    if (!isValidPricesByHeight(body.pricesByHeight)) {
      return c.json(
        {
          success: false,
          error:
            "pricesByHeight must be a non-empty object of seatHeight -> sen (>=0)",
        },
        400,
      );
    }

    // Optional customerId — when set, validate the FK manually so we return
    // a friendly 400 instead of a Postgres FK violation.
    const customerId = body.customerId ? String(body.customerId) : null;
    const notMine = customerId ? await denyForeignCustomerWrite(c, customerId) : null;
    if (notMine) return notMine;
    if (customerId) {
      const cust = await c.var.DB.prepare(
        "SELECT id FROM customers WHERE id = ?",
      )
        .bind(customerId)
        .first<{ id: string }>();
      if (!cust) {
        return c.json(
          { success: false, error: "customerId not found" },
          400,
        );
      }
    }

    const sizesJson = JSON.stringify(sizes);

    // Reject an exact duplicate (same scope + customer + base model + shape +
    // tier + effectiveFrom). Two such rows tie in every resolver, so which
    // price wins came down to created_at — and a double-click on "Schedule"
    // silently stacked them (BUG-2026-11-30-638). A different date is a new
    // effective-dated version and stays allowed.
    const dupSql =
      `SELECT * FROM sofa_combo_rules
        WHERE baseModel = ? AND componentSizes = ? AND fabricTier = ?
          AND effectiveFrom = ? AND ` +
      (customerId ? "customerId = ?" : "customerId IS NULL");
    const dupBinds: unknown[] = [baseModel, sizesJson, fabricTier, effectiveFrom];
    if (customerId) dupBinds.push(customerId);
    const dup = await c.var.DB.prepare(dupSql)
      .bind(...dupBinds)
      .all<SofaComboRuleRow>();
    // A price kept from the company list gives way to one set for the customer.
    if ((dup.results ?? []).some((r) => !isFromCompany(r))) {
      return c.json(
        {
          success: false,
          error:
            `A ${customerId ? "customer-specific" : "company-wide"} combo rule for ` +
            `${baseModel} with these components and tier ${fabricTier} already ` +
            `starts on ${effectiveFrom}. Edit that entry, or pick a different ` +
            `effective date.`,
        },
        409,
      );
    }

    // The company price is only a reference: what every customer pays today
    // becomes the customer's own before it changes.
    if (!customerId) await keepCustomerComboPrices(c.var.DB);

    const id = genId();
    const pricesJson = JSON.stringify(body.pricesByHeight);
    const notes = body.notes ? String(body.notes) : null;
    const createdBy = body.createdBy ? String(body.createdBy) : null;

    await c.var.DB.prepare(
      `INSERT INTO sofa_combo_rules
         (id, baseModel, componentSizes, fabricTier, pricesByHeight,
          customerId, effectiveFrom, notes, createdBy)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        id,
        baseModel,
        sizesJson,
        fabricTier,
        pricesJson,
        customerId,
        effectiveFrom,
        notes,
        createdBy,
      )
      .run();

    const row = await c.var.DB.prepare(
      `SELECT scr.*, cu.name AS "customerName"
         FROM sofa_combo_rules scr
         LEFT JOIN customers cu ON cu.id = scr.customerId
         WHERE scr.id = ?`,
    )
      .bind(id)
      .first<JoinedRow>();
    if (!row) {
      return c.json(
        { success: false, error: "Failed to create combo rule" },
        500,
      );
    }
    await emitAudit(c, { resource: "sofa-combos", resourceId: id, action: "create", after: row });

    return c.json(
      {
        success: true,
        data: {
          id: row.id,
          baseModel: row.baseModel,
          componentSizes: parseJson<string[][]>(row.componentSizes, []),
          fabricTier: row.fabricTier,
          pricesByHeight: parseJson<Record<string, number>>(
            row.pricesByHeight,
            {},
          ),
          customerId: row.customerId,
          customerName: row.customerName,
          effectiveFrom: row.effectiveFrom,
          notes: row.notes ?? "",
          createdAt: row.createdAt,
          createdBy: row.createdBy,
        },
      },
      201,
    );
  } catch {
    return c.json({ success: false, error: "Invalid request body" }, 400);
  }
});

// ---------------------------------------------------------------------------
// POST /api/sofa-combos/copy-from-master
//   body: { customerId, effectiveFrom?: string }
//
// Snapshot every company-wide combo rule (customerId IS NULL) into a
// customer-specific duplicate so the customer's combos can be edited
// independently of the master. Mirrors the Customer Products / Customer
// Maintenance copy-from-master pattern Wei Siang asked for.
//
// Only combos this customer has no price for yet are added: a price the
// customer already has (its own, or kept from the company list) never moves.
// Re-running is safe. Dated versions keep the company's own dates.
// ---------------------------------------------------------------------------
app.post("/copy-from-master", async (c) => {
  const denied = await requirePermission(c, "sofa-combos", "create");
  if (denied) return denied;
  try {
    const body = await c.req.json();
    const customerId = String(body.customerId ?? "").trim();
    const effectiveFrom = String(body.effectiveFrom ?? todayIso()).trim();
    if (!customerId) {
      return c.json(
        { success: false, error: "customerId is required" },
        400,
      );
    }
    const notMine = await denyForeignCustomerWrite(c, customerId);
    if (notMine) return notMine;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom)) {
      return c.json(
        { success: false, error: "effectiveFrom must be YYYY-MM-DD" },
        400,
      );
    }

    const kept = await keepCustomerComboPrices(c.var.DB, customerId);
    const masterRes = await c.var.DB.prepare(
      `SELECT id, baseModel, componentSizes, fabricTier, pricesByHeight,
              effectiveFrom, notes
         FROM sofa_combo_rules
        WHERE customerId IS NULL
        ORDER BY baseModel, componentSizes, fabricTier,
                 effectiveFrom ASC, created_at ASC`,
    ).all<{
      id: string;
      baseModel: string;
      componentSizes: string;
      fabricTier: string;
      pricesByHeight: string;
      effectiveFrom: string;
      notes: string | null;
    }>();
    const masterRows = masterRes.results ?? [];

    // Combos the customer has any price for already.
    const existingRes = await c.var.DB.prepare(
      `SELECT baseModel, componentSizes, fabricTier
         FROM sofa_combo_rules
        WHERE customerId = ?`,
    )
      .bind(customerId)
      .all<{
        baseModel: string;
        componentSizes: string;
        fabricTier: string;
      }>();
    const existingKeys = new Set(
      (existingRes.results ?? []).map(
        (r) =>
          `${r.baseModel}|${r.componentSizes}|${r.fabricTier}`,
      ),
    );

    const inserts: D1PreparedStatement[] = [];
    let copied = kept;
    let skipped = 0;
    for (const r of masterRows) {
      const k = `${r.baseModel}|${r.componentSizes}|${r.fabricTier}`;
      if (existingKeys.has(k)) {
        skipped++;
        continue;
      }
      copied++;
      // Preserve master row's effectiveFrom so the customer's history
      // dialog shows the same timeline (not a single snapshot dated
      // today). Notes prefixed so the source is visible.
      inserts.push(
        c.var.DB.prepare(
          `INSERT INTO sofa_combo_rules
             (id, baseModel, componentSizes, fabricTier, pricesByHeight,
              customerId, effectiveFrom, notes, createdBy)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          genId(),
          r.baseModel,
          r.componentSizes,
          r.fabricTier,
          r.pricesByHeight,
          customerId,
          r.effectiveFrom,
          r.notes
            ? `Mirrored from Master: ${r.notes}`
            : `Mirrored from Master ${r.effectiveFrom}`,
          null,
        ),
      );
    }
    // Batch in chunks of 50 (D1 statement-per-batch cap).
    for (let i = 0; i < inserts.length; i += 50) {
      await c.var.DB.batch(inserts.slice(i, i + 50));
    }
    await emitAudit(c, { resource: "sofa-combos", resourceId: customerId, action: "copy", after: { copied, skipped } });

    return c.json({
      success: true,
      data: {
        copied,
        skipped,
        sourceMasterRules: masterRows.length,
        // effectiveFrom from body retained for backward-compat clients
        // that look at it (now unused — each row uses master's own date).
        effectiveFromIgnored: effectiveFrom,
      },
    });
  } catch {
    return c.json({ success: false, error: "Invalid request body" }, 400);
  }
});

// ---------------------------------------------------------------------------
// PUT /api/sofa-combos/:id — in-place edit of an existing combo rule.
//
// Mirrors the POST validation rules. Accepts the SAME body shape as POST so
// the FE can reuse the create form for editing.
//
// Note: this is an IN-PLACE update — it does NOT create a new effective-
// dated row. If the operator wants to schedule a price change with a new
// effectiveFrom, they should use POST (which creates a new row + leaves
// the old one as past history). Use PUT only when the original row was
// entered with wrong data (typo, wrong customer, wrong tier, etc.).
// ---------------------------------------------------------------------------
app.put("/:id", async (c) => {
  const denied = await requirePermission(c, "sofa-combos", "update");
  if (denied) return denied;
  const id = c.req.param("id");
  const notMine = await denyForeignRecord(c, "sofa_combo", id);
  if (notMine) return notMine;

  const existing = await c.var.DB.prepare(
    "SELECT * FROM sofa_combo_rules WHERE id = ?",
  )
    .bind(id)
    .first<SofaComboRuleRow>();
  if (!existing) {
    return c.json({ success: false, error: "Combo rule not found" }, 404);
  }

  try {
    const body = await c.req.json();
    const baseModel = String(body.baseModel ?? "").trim();
    const fabricTier = body.fabricTier;
    const effectiveFrom = String(body.effectiveFrom ?? "").trim();

    if (!baseModel) {
      return c.json({ success: false, error: "baseModel is required" }, 400);
    }
    if (!isValidFabricTier(fabricTier)) {
      return c.json(
        {
          success: false,
          error: `fabricTier must be one of ${FABRIC_TIERS.join(", ")}`,
        },
        400,
      );
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom)) {
      return c.json(
        { success: false, error: "effectiveFrom (YYYY-MM-DD) is required" },
        400,
      );
    }

    const sizes = canonicalSizes(body.componentSizes);
    if (!sizes) {
      return c.json(
        {
          success: false,
          error: "componentSizes must be a non-empty array of strings",
        },
        400,
      );
    }
    if (!isValidPricesByHeight(body.pricesByHeight)) {
      return c.json(
        {
          success: false,
          error:
            "pricesByHeight must be a non-empty object of seatHeight -> sen (>=0)",
        },
        400,
      );
    }

    const customerId = body.customerId ? String(body.customerId) : null;
    const notTheirs = customerId ? await denyForeignCustomerWrite(c, customerId) : null;
    if (notTheirs) return notTheirs;
    if (customerId) {
      const cust = await c.var.DB.prepare(
        "SELECT id FROM customers WHERE id = ?",
      )
        .bind(customerId)
        .first<{ id: string }>();
      if (!cust) {
        return c.json(
          { success: false, error: "customerId not found" },
          400,
        );
      }
    }

    const sizesJson = JSON.stringify(sizes);
    const pricesJson = JSON.stringify(body.pricesByHeight);
    const notes = body.notes !== undefined ? (body.notes ? String(body.notes) : null) : undefined;

    // Changed, or turned into / out of a company-wide rule: customers keep theirs.
    if (!existing.customerId || !customerId) await keepCustomerComboPrices(c.var.DB);

    await c.var.DB
      .prepare(
        `UPDATE sofa_combo_rules
            SET baseModel = ?,
                componentSizes = ?,
                fabricTier = ?,
                pricesByHeight = ?,
                customerId = ?,
                effectiveFrom = ?
                ${notes !== undefined ? ", notes = ?" : ""}
                ${isFromCompany(existing) ? ", from_company = 0" : ""}
          WHERE id = ?`,
      )
      .bind(
        ...(notes !== undefined
          ? [baseModel, sizesJson, fabricTier, pricesJson, customerId, effectiveFrom, notes, id]
          : [baseModel, sizesJson, fabricTier, pricesJson, customerId, effectiveFrom, id]),
      )
      .run();

    const row = await c.var.DB.prepare(
      `SELECT scr.*, cu.name AS "customerName"
         FROM sofa_combo_rules scr
         LEFT JOIN customers cu ON cu.id = scr.customerId
         WHERE scr.id = ?`,
    )
      .bind(id)
      .first<JoinedRow>();
    if (row) await emitAudit(c, { resource: "sofa-combos", resourceId: id, action: "update", before: { ...existing, customerName: row.customerName }, after: row });

    return c.json({
      success: true,
      data: row
        ? {
            id: row.id,
            baseModel: row.baseModel,
            componentSizes: parseJson<string[][]>(row.componentSizes, []),
            fabricTier: row.fabricTier,
            pricesByHeight: parseJson<Record<string, number>>(
              row.pricesByHeight,
              {},
            ),
            customerId: row.customerId,
            customerName: row.customerName,
            effectiveFrom: row.effectiveFrom,
            notes: row.notes ?? "",
            createdAt: row.createdAt,
            createdBy: row.createdBy,
          }
        : null,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Invalid request body";
    return c.json({ success: false, error: msg }, 400);
  }
});

// ---------------------------------------------------------------------------
// DELETE /api/sofa-combos/:id
// ---------------------------------------------------------------------------
app.delete("/:id", async (c) => {
  const denied = await requirePermission(c, "sofa-combos", "delete");
  if (denied) return denied;
  const id = c.req.param("id");
  const notMine = await denyForeignRecord(c, "sofa_combo", id);
  if (notMine) return notMine;
  const existing = await c.var.DB.prepare(
    "SELECT * FROM sofa_combo_rules WHERE id = ?",
  )
    .bind(id)
    .first<SofaComboRuleRow>();
  if (!existing) {
    return c.json({ success: false, error: "Combo rule not found" }, 404);
  }
  if (!existing.customerId) await keepCustomerComboPrices(c.var.DB);
  await c.var.DB.prepare("DELETE FROM sofa_combo_rules WHERE id = ?")
    .bind(id)
    .run();
  await emitAudit(c, { resource: "sofa-combos", resourceId: id, action: "delete", before: existing });
  return c.json({ success: true, data: { id: existing.id } });
});

export default app;
export { canonicalSizes, FABRIC_TIERS };
export type { FabricTier };
