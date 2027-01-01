// ---------------------------------------------------------------------------
// Customer-quotation envelope endpoint.
//
// One-shot fetch that drives the date-aware "Export Quotation PDF" flow on
// the customers page. The frontend picks an `asOf` date (today, past, or
// future), and this endpoint returns one combined snapshot of:
//
//   - customer            (basic identity + contact)
//   - products            (per customer_products row, resolved via
//                          resolveCustomerPriceAsOf so the master fallback +
//                          history overlays both honor `asOf`)
//   - sofaCombos          (newest sofa_combo_rules row per (baseModel,
//                          componentSizes, fabricTier, customerId) where
//                          effectiveFrom <= asOf; a company-wide row is
//                          dropped when SO pricing would never apply it to
//                          this customer (isMasterComboShadowed), and only
//                          shown for base models the customer is assigned)
//   - maintenanceConfig   (master + customer override resolved via
//                          maintenance-config's resolveMaintenanceConfigAsOf)
//
// Designed so the PDF generator can stay a pure mapper from envelope to
// pages — no extra round trips.
// ---------------------------------------------------------------------------
import { Hono } from "hono";
import { requirePermission } from "../lib/rbac";
import { denyForeignCustomerWrite } from "../lib/customer-scope";
import type { Env } from "../worker";
import { resolveCustomerPricesAsOfBatch } from "./customer-products";
import { resolveMaintenanceConfigAsOf } from "./maintenance-config";
import { addMissingOptions } from "../../lib/variants-config-merge";
import { todayYmdMY } from "../../lib/utils";
import { isMasterComboShadowed } from "../lib/sofa-combo";
import { isFromCompany, ownComboCustomers } from "../lib/own-combo-prices";

const app = new Hono<Env>();

function todayIso(): string {
  return todayYmdMY();
}

type CustomerRow = {
  id: string;
  code: string;
  name: string;
  companyAddress: string | null;
  phone: string | null;
  email: string | null;
};

type DeliveryHubRow = {
  customerId: string;
  address: string | null;
  phone: string | null;
  email: string | null;
  isDefault: number;
};

type CpRow = {
  id: string;
  productId: string;
  productCode: string;
  productName: string;
  productCategory: string;
  sizeCode: string | null;
  sizeLabel: string | null;
};

type SofaComboRow = {
  id: string;
  baseModel: string;
  componentSizes: string;
  fabricTier: string;
  pricesByHeight: string;
  customerId: string | null;
  customerName: string | null;
  effectiveFrom: string;
};

/** First value that is a non-blank string (trimmed), else null. */
export function firstFilled(...vals: Array<string | null | undefined>): string | null {
  for (const v of vals) {
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return null;
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

// GET /api/customer-quotation?customerId=<id>&asOf=YYYY-MM-DD
app.get("/", async (c) => {
  const denied = await requirePermission(c, "quotations", "read");
  if (denied) return denied;
  const customerId = (c.req.query("customerId") ?? "").trim();
  if (!customerId) {
    return c.json(
      { success: false, error: "customerId query param is required" },
      400,
    );
  }
  const notMine = await denyForeignCustomerWrite(c, customerId);
  if (notMine) return notMine;
  const asOfRaw = (c.req.query("asOf") ?? "").trim();
  const asOf = /^\d{4}-\d{2}-\d{2}$/.test(asOfRaw) ? asOfRaw : todayIso();

  const cust = await c.var.DB.prepare(
    `SELECT id, code, name, companyAddress, phone, email
       FROM customers WHERE id = ?`,
  )
    .bind(customerId)
    .first<CustomerRow>();
  if (!cust) {
    return c.json({ success: false, error: "Customer not found" }, 404);
  }

  // Default delivery hub address/phone/email override the customer columns
  // for "where to deliver" — same precedence the existing PDF used.
  const hub = await c.var.DB.prepare(
    `SELECT customerId, address, phone, email, isDefault
       FROM delivery_hubs
      WHERE customerId = ?
      ORDER BY isDefault DESC, code ASC
      LIMIT 1`,
  )
    .bind(customerId)
    .first<DeliveryHubRow>();

  // Hubs are saved with "" for an empty field (customers.ts PUT), so `??`
  // alone let a blank hub email hide the customer's real one (BUG-632).
  const customerOut = {
    id: cust.id,
    code: cust.code,
    name: cust.name,
    address: firstFilled(hub?.address, cust.companyAddress),
    phone: firstFilled(hub?.phone, cust.phone),
    email: firstFilled(hub?.email, cust.email),
  };

  // ---------------------------------------------------------------
  // Products — iterate cp rows and resolve each price as of asOf.
  // ---------------------------------------------------------------
  const cpRes = await c.var.DB.prepare(
    `SELECT cp.id           AS "id",
            cp.productId    AS "productId",
            p.code          AS "productCode",
            p.name          AS "productName",
            p.category      AS "productCategory",
            p.sizeCode      AS "sizeCode",
            p.sizeLabel     AS "sizeLabel"
       FROM customer_products cp
       INNER JOIN products p ON p.id = cp.productId
      WHERE cp.customerId = ?
      ORDER BY p.category, p.code`,
  )
    .bind(customerId)
    .all<CpRow>();

  const cpRows = cpRes.results ?? [];
  const productsOut: Array<{
    productId: string;
    code: string;
    name: string;
    category: string;
    sizeCode: string | null;
    sizeLabel: string | null;
    basePriceSen: number | null;
    price1Sen: number | null;
    seatHeightPrices: Array<{ height: string; priceSen: number; tier?: string }>;
  }> = [];
  // resolveCustomerPriceAsOf does ~5 sequential DB reads PER product, so a
  // 375-SKU customer (The Conts) serialised ~1875 round-trips and the request
  // aborted at 30s — "Export Quotation PDF" never produced a file (owner
  // 2026-07-29). Resolve the whole set in 4 bulk queries instead: same price
  // math (shared resolvePrices), same output, just fan-in.
  const priceMap = await resolveCustomerPricesAsOfBatch(
    c.var.DB,
    cpRows.map((r) => r.productId),
    customerId,
    asOf,
  );
  for (const r of cpRows) {
    const resolved = priceMap.get(r.productId);
    productsOut.push({
      productId: r.productId,
      code: r.productCode,
      name: r.productName,
      category: r.productCategory,
      sizeCode: r.sizeCode,
      sizeLabel: r.sizeLabel,
      basePriceSen: resolved?.basePriceSen ?? null,
      price1Sen: resolved?.price1Sen ?? null,
      seatHeightPrices: resolved?.seatHeightPrices ?? [],
    });
  }

  // ---------------------------------------------------------------
  // Sofa combos — both customer-scoped and company-wide, then de-dup
  // per (baseModel, componentSizes, fabricTier) with customer-scoped
  // taking precedence over company-wide for the same shape.
  // ---------------------------------------------------------------
  const comboRes = await c.var.DB.prepare(
    `SELECT scr.*, cu.name AS "customerName"
       FROM sofa_combo_rules scr
       LEFT JOIN customers cu ON cu.id = scr.customerId
      WHERE (scr.customerId = ? OR scr.customerId IS NULL)
        AND scr.effectiveFrom <= ?
      ORDER BY scr.baseModel, scr.componentSizes, scr.fabricTier,
               scr.effectiveFrom DESC, scr.created_at DESC`,
  )
    .bind(customerId, asOf)
    .all<SofaComboRow>();
  // Once the customer has combo prices of its own, the company's do not apply.
  const ownCombos = (await ownComboCustomers(c.var.DB, customerId)).has(customerId);
  const comboRows = (comboRes.results ?? [])
    .map((r) => ({ ...r, fromCompany: isFromCompany(r) }))
    .filter((r) => r.customerId !== null || !ownCombos);

  // First pass: pick newest per (baseModel|componentSizes|fabricTier|scope)
  // separately so customer-scope and company-wide both have a candidate.
  const newestByScopedKey = new Map<string, (typeof comboRows)[number]>();
  for (const r of comboRows) {
    const scope = r.customerId && !r.fromCompany ? "C" : "M";
    const k = `${scope}|${r.baseModel}|${r.componentSizes}|${r.fabricTier}`;
    if (!newestByScopedKey.has(k)) newestByScopedKey.set(k, r);
  }
  // Second pass: keep every customer rule; keep a master rule only when SO
  // pricing could actually apply it to this customer. The old pass only let a
  // customer rule supersede a master on an EXACT tier match, but SO ranks
  // customer+tier > customer+ANY > master+tier > master+ANY — so a customer
  // ANY rule left the master P1/P2/P3 rows printed at prices no order would
  // ever charge (BUG-2026-11-30-631). Same ranking helper as applySofaCombos.
  //
  // Master rows are also limited to base models the customer is assigned —
  // the same rule the Sofa Combos panel uses (sofa-combos.ts
  // includeApplicableMaster) — so "All models" doesn't list combos for models
  // the customer never buys (BUG-2026-11-30-635).
  const assignedBaseModels = new Set(
    cpRows.map((r) => (r.productCode || "").split("-")[0]).filter(Boolean),
  );
  const scoped = Array.from(newestByScopedKey.values());
  const customerRules = scoped.filter((r) => r.customerId !== null && !r.fromCompany);
  const finalRows = scoped.filter(
    (r) =>
      (r.customerId !== null && !r.fromCompany) ||
      (assignedBaseModels.has(r.baseModel) &&
        !isMasterComboShadowed(r, customerRules, customerId)),
  );

  const sofaCombosOut = finalRows
    .map((r) => ({
      id: r.id,
      baseModel: r.baseModel,
      componentSizes: parseJson<string[][]>(r.componentSizes, []),
      fabricTier: r.fabricTier,
      pricesByHeight: parseJson<Record<string, number>>(r.pricesByHeight, {}),
      effectiveFrom: r.effectiveFrom,
      customerName: r.customerId ? r.customerName : null,
    }))
    .sort((a, b) => {
      if (a.baseModel !== b.baseModel) return a.baseModel.localeCompare(b.baseModel);
      return a.fabricTier.localeCompare(b.fabricTier);
    });

  // ---------------------------------------------------------------
  // Maintenance config — master + customer override blob, both resolved
  // as of the same asOf. PDF picks the customer override when present,
  // master otherwise.
  // ---------------------------------------------------------------
  const masterMc = await resolveMaintenanceConfigAsOf(c.var.DB, "master", asOf);
  const custMc = await resolveMaintenanceConfigAsOf(
    c.var.DB,
    `customer:${customerId}`,
    asOf,
  );

  return c.json({
    success: true,
    data: {
      customer: customerOut,
      asOf,
      products: productsOut,
      sofaCombos: sofaCombosOut,
      maintenanceConfig: {
        master: masterMc.config,
        masterEffectiveFrom: masterMc.effectiveFrom,
        // As on an order: an option the customer has no price for is at the company's.
        customer: custMc.config
          ? addMissingOptions(custMc.config as Record<string, unknown>, masterMc.config as Record<string, unknown> | null)
          : null,
        customerEffectiveFrom: custMc.effectiveFrom,
      },
    },
  });
});

export default app;
