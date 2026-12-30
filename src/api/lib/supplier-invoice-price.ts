// ---------------------------------------------------------------------------
// supplier-invoice-price.ts — a price nobody set follows the purchase invoice.
//
// Owner 2026-12-27: an item without a price takes it from the supplier's
// purchase invoice, so the next purchase order proposes it; earlier invoices
// are filled back the same way (GET/POST /api/supplier-materials/price-gaps).
//
//   • A price a person typed is never touched. `price_source` holds the number
//     of the invoice a price was taken from; NULL = a person's price, or none.
//   • Only confirmed invoices count, and of those the newest invoice DATE.
//   • Unit, currency or match in doubt: nothing is filled and the reason is
//     listed. A wrong price is worse than none: every later order copies it.
// ---------------------------------------------------------------------------
import { sameUom } from "../../lib/material-variants";
import { todayYmdMY } from "../../lib/utils";
import { freshReads } from "./db-reads";
import { onceSelfApply } from "./self-apply";
import { ensureUnitPricePrecision } from "./unit-price-precision";

/**
 * How far a price may move before it is treated as a unit mismatch rather than
 * a price change. Same multiple the sofa repricer uses.
 */
export const OUTLIER_MULTIPLE = 3;

const addColumns = onceSelfApply("supplier-invoice-price", [
  "ALTER TABLE supplier_material_bindings ADD COLUMN IF NOT EXISTS supplier_description TEXT",
  "ALTER TABLE supplier_material_bindings ADD COLUMN IF NOT EXISTS effective_from TEXT",
  // The invoice number a price was taken from. NULL = typed by a person, or no price.
  "ALTER TABLE supplier_material_bindings ADD COLUMN IF NOT EXISTS price_source TEXT",
  // The document a row was made from by the system. NULL = a person made it or has saved it since.
  "ALTER TABLE supplier_material_bindings ADD COLUMN IF NOT EXISTS made_from TEXT",
  "ALTER TABLE price_histories ADD COLUMN IF NOT EXISTS effective_from TEXT",
  "ALTER TABLE purchase_invoice_items ADD COLUMN IF NOT EXISTS uom TEXT",
  "ALTER TABLE purchase_invoice_items ADD COLUMN IF NOT EXISTS po_id TEXT",
  "ALTER TABLE purchase_invoice_items ADD COLUMN IF NOT EXISTS po_item_id TEXT",
  // Why this line's price must not be remembered: 'MATCH' = the scanner guessed
  // the material, 'UNIT <unit>' = the unit read off a line with no order behind it.
  "ALTER TABLE purchase_invoice_items ADD COLUMN IF NOT EXISTS price_doubt TEXT",
]);

export async function ensureSupplierPriceColumns(db: D1Database): Promise<void> {
  await addColumns(db);
  await ensureUnitPricePrecision(db);
}

/** Spaces, hyphens and capitals do not make another code. SQL twin: `codeKeySql`. */
export const codeKey = (v: unknown): string => String(v ?? "").toUpperCase().replace(/[ -]/g, "");
export const codeKeySql = (col: string): string => `UPPER(REPLACE(REPLACE(COALESCE(${col}, ''), ' ', ''), '-', ''))`;

/** The same pair gives the same id, so two saves at once cannot make two rows. `attempt` gets past an id a moved row still holds. */
export async function bindingIdFor(orgId: string, supplierId: string, code: string, attempt = 0): Promise<string> {
  const bytes = new TextEncoder().encode([orgId, supplierId, codeKey(code), attempt].join("\u0000"));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return `smb-${[...hash.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

// --- invoice lines ----------------------------------------------------------
export type InvoicePriceLine = {
  supplierId: string | null;
  supplierName: string | null;
  invoiceDate: string | null;
  piNo: string | null;
  materialCode: string | null;
  unitPriceSen: number | null;
  piId?: string;
  currency?: string | null;
  qty?: number | null;
  lineTotalSen?: number | null;
  uom?: string | null;
  poItemId?: string | null;
  poId?: string | null;
  priceDoubt?: string | null;
  poLineId?: string | null;
  poLineUnit?: string | null;
  poUnitMin?: string | null;
  poUnitMax?: string | null;
  knownSupplier?: string | null;
};

/** The codes of one invoice, plus codes an edit took off it. */
export type InvoiceScope = { piId: string; alsoCodes?: readonly string[] };

const scopeSql = (col: string, scope?: InvoiceScope) => {
  if (!scope) return { sql: "", binds: [] as unknown[] };
  const extra = [...new Set((scope.alsoCodes ?? []).map(codeKey).filter(Boolean))];
  const also = extra.length ? ` OR ${codeKeySql(col)} IN (${extra.map(() => "?").join(", ")})` : "";
  return {
    sql: ` AND (${codeKeySql(col)} IN (SELECT ${codeKeySql("own.material_code")} FROM purchase_invoice_items own WHERE own.pi_id = ?)${also})`,
    binds: [scope.piId, ...extra] as unknown[],
  };
};

/** Every stocked, priced line of the invoices that are not cancelled, with the document's supplier and date. */
export async function loadInvoicePriceLines(
  db: D1Database,
  orgId: string,
  only: { confirmed?: boolean; scope?: InvoiceScope } = {},
): Promise<InvoicePriceLine[]> {
  const codes = scopeSql("pii.material_code", only.scope);
  const res = await db
    .prepare(
      `SELECT pi.id AS "piId", pi.supplierId AS "supplierId", pi.supplierName AS "supplierName",
              pi.invoiceDate AS "invoiceDate", pi.piNo AS "piNo", pi.currency AS "currency",
              pii.material_code AS "materialCode", pii.unit_price_sen AS "unitPriceSen",
              pii.qty AS "qty", pii.line_total_sen AS "lineTotalSen", pii.uom AS "uom",
              pii.po_id AS "poId", pii.po_item_id AS "poItemId", pii.price_doubt AS "priceDoubt",
              poi.id AS "poLineId", poi.unit AS "poLineUnit",
              (SELECT MIN(COALESCE(x.unit, '')) FROM purchase_order_items x WHERE x.purchaseOrderId = pii.po_id AND x.material_code = pii.material_code) AS "poUnitMin",
              (SELECT MAX(COALESCE(x.unit, '')) FROM purchase_order_items x WHERE x.purchaseOrderId = pii.po_id AND x.material_code = pii.material_code) AS "poUnitMax",
              s.id AS "knownSupplier"
         FROM purchase_invoice_items pii
         JOIN purchase_invoices pi ON pi.id = pii.pi_id
         LEFT JOIN purchase_order_items poi ON poi.id = pii.po_item_id
         LEFT JOIN suppliers s ON s.id = pi.supplierId
        WHERE (pi.orgId = ? OR pi.orgId IS NULL)
          AND pi.status <> 'CANCELLED'
          AND COALESCE(pii.line_type, 'STOCKED') = 'STOCKED'
          AND pii.material_code IS NOT NULL
          AND pii.material_code <> ''
          AND pii.unit_price_sen > 0` +
        // The two older words were folded into CONFIRMED; a row not yet folded counts as it.
        (only.confirmed ? " AND pi.status IN ('CONFIRMED', 'PARTIAL_PAID', 'PAID', 'APPROVED', 'PENDING_APPROVAL')" : "") +
        (only.scope ? " AND pi.supplierId = (SELECT own_pi.supplierId FROM purchase_invoices own_pi WHERE own_pi.id = ?)" : "") +
        codes.sql,
    )
    .bind(orgId, ...(only.scope ? [only.scope.piId] : []), ...codes.binds)
    .all<InvoicePriceLine>();
  return res.results ?? [];
}

export type NewestPrice = {
  date: string;
  prices: Set<number>;
  piNo: string | null;
  supplierName: string | null;
  lines: InvoicePriceLine[];
};

/** Per supplier + material, only the lines on the LATEST invoice date. */
export function newestInvoicePrices(
  lines: readonly InvoicePriceLine[],
  materialKey: (code: string) => string = (c) => c,
): Map<string, NewestPrice> {
  const latest = new Map<string, NewestPrice>();
  for (const r of lines) {
    const sid = String(r.supplierId ?? "");
    const code = String(r.materialCode ?? "");
    const date = String(r.invoiceDate ?? "").slice(0, 10);
    const price = Number(r.unitPriceSen);
    if (!sid || !code || !date || !Number.isFinite(price) || price <= 0) continue;
    const key = `${sid}\u0000${materialKey(code)}`;
    const cur = latest.get(key);
    if (!cur || date > cur.date) {
      latest.set(key, { date, prices: new Set([price]), piNo: r.piNo, supplierName: r.supplierName, lines: [r] });
    } else if (date === cur.date) {
      cur.prices.add(price);
      cur.lines.push(r);
    }
  }
  return latest;
}

/** More than OUTLIER_MULTIPLE apart, either way: almost always a box against a piece, or a roll against a metre. */
export const looksLikeOtherUnit = (a: number, b: number): boolean => {
  const ratio = a / b;
  return ratio > OUTLIER_MULTIPLE || ratio < 1 / OUTLIER_MULTIPLE;
};

// --- what would be filled ---------------------------------------------------
export type InvoicePrice = {
  id: string;
  /** new = the supplier had no row for the item; fill = a row without a price; follow = a price taken from an earlier invoice. */
  action: "new" | "fill" | "follow";
  supplierId: string;
  supplierName: string;
  materialCode: string;
  materialName: string;
  priceSen: number;
  currency: "MYR";
  unit: string;
  /** Where the unit was read: on the invoice line, on its order line, or (no order) the item's own unit. */
  unitFrom: "invoice" | "order" | "item";
  invoiceId: string;
  invoiceNo: string;
  invoiceDate: string;
  bindingId: string | null;
  oldPriceSen: number;
  /** The invoice the present price came from. */
  oldSource: string;
  effectiveFrom: string;
};
export type UnsurePrice = Pick<
  InvoicePrice,
  "id" | "supplierId" | "supplierName" | "materialCode" | "materialName" | "invoiceNo" | "invoiceDate"
> & { pricesSen: number[]; unit: string; currency: string; reason: string };
export type InvoicePrices = { ready: InvoicePrice[]; unsure: UnsurePrice[]; setByPerson: number; current: number };

type BindingRow = {
  id: string; supplierId: string; materialCode: string; unitPrice: number | string | null; currency: string | null;
  effectiveFrom: string | null; isMainSupplier: number | boolean | null; priceSource: string | null;
};
type MaterialRow = { itemCode: string; description: string | null; baseUOM: string | null };

const rm = (sen: number) => `RM ${(sen / 100).toFixed(4).replace(/0{1,2}$/, "")}`;
const isMyr = (v: unknown) => String(v || "MYR").trim().toUpperCase() === "MYR";
/** Free of charge, or nothing billed: not a price. */
const isPriced = (l: InvoicePriceLine) => Number(l.qty) > 0 && Number(l.lineTotalSen) > 0;

/** The unit a line was billed in; null = no order behind it and none written down. */
function billedUnit(l: InvoicePriceLine): { unit: string; from: "invoice" | "order" } | "several" | null {
  if (l.uom?.trim()) return { unit: l.uom.trim(), from: "invoice" };
  if (l.poLineId) return { unit: (l.poLineUnit ?? "").trim(), from: "order" };
  if (l.poUnitMin != null) {
    return sameUom(l.poUnitMin, l.poUnitMax) ? { unit: l.poUnitMin.trim(), from: "order" } : "several";
  }
  const read = /^UNIT (.+)$/.exec(l.priceDoubt ?? "")?.[1];
  return read ? { unit: read, from: "invoice" } : null;
}

/** Why the unit of these lines cannot be trusted, or the unit. */
function unitOf(lines: readonly InvoicePriceLine[], base: string): { unit: string; from: InvoicePrice["unitFrom"] } | { why: string; unit: string } {
  let from: InvoicePrice["unitFrom"] = "item";
  for (const l of lines) {
    const u = billedUnit(l);
    if (u === "several") return { why: "The purchase order has this item in more than one unit.", unit: "" };
    if (!u) continue;
    if (u.unit && !sameUom(u.unit, base)) {
      return { why: `Billed per ${u.unit}, but the item is kept in ${base || "no unit"}.`, unit: u.unit };
    }
    from = u.from;
  }
  return { unit: base, from };
}

/** Everything the confirmed invoices say about prices nobody set. With `scope`, only the items of that invoice. */
export async function findInvoicePrices(rawDb: D1Database, orgId: string, scope?: InvoiceScope): Promise<InvoicePrices> {
  const db = freshReads(rawDb);
  const rmScope = scopeSql("r.itemCode", scope);
  const bScope = scopeSql("b.materialCode", scope);
  // Started together: one trip to the database.
  const [lines, materials, bindings] = await Promise.all([
    loadInvoicePriceLines(db, orgId, { confirmed: true, scope }),
    db
      .prepare(`SELECT r.itemCode AS "itemCode", r.description AS "description", r.baseUOM AS "baseUOM" FROM raw_materials r WHERE r.isActive = 1 AND (r.orgId = ? OR r.orgId IS NULL)${rmScope.sql}`)
      .bind(orgId, ...rmScope.binds)
      .all<MaterialRow>()
      .then((r) => r.results ?? []),
    db
      .prepare(
        `SELECT b.id AS "id", b.supplierId AS "supplierId", b.materialCode AS "materialCode", b.unitPrice AS "unitPrice",
                b.currency AS "currency", b.effectiveFrom AS "effectiveFrom", b.isMainSupplier AS "isMainSupplier",
                b.price_source AS "priceSource"
           FROM supplier_material_bindings b
          WHERE (b.orgId = ? OR b.orgId IS NULL)${bScope.sql}`,
      )
      .bind(orgId, ...bScope.binds)
      .all<BindingRow>()
      .then((r) => r.results ?? []),
  ]);

  const group = <T>(rows: readonly T[], keyOf: (r: T) => string) => {
    const m = new Map<string, T[]>();
    for (const r of rows) (m.get(keyOf(r)) ?? m.set(keyOf(r), []).get(keyOf(r))!).push(r);
    return m;
  };
  const materialByKey = group(materials, (r) => codeKey(r.itemCode));
  const boundByMaterial = group(bindings, (r) => codeKey(r.materialCode));
  const pairKey = (l: InvoicePriceLine) => `${l.supplierId}\u0000${codeKey(l.materialCode)}`;
  const linesByPair = group(lines.filter(isPriced), pairKey);
  const trusted = lines.filter((l) => isPriced(l) && l.priceDoubt !== "MATCH");
  const newest = newestInvoicePrices(trusted, codeKey);

  const out: InvoicePrices = { ready: [], unsure: [], setByPerson: 0, current: 0 };
  for (const [key, all] of linesByPair) {
    const hit = newest.get(key);
    const about = hit ?? [...newestInvoicePrices(all, codeKey).values()][0];
    if (!about) continue; // no invoice date
    const [supplierId, matKey] = key.split("\u0000");
    const bound = boundByMaterial.get(matKey) ?? [];
    const own = bound
      .filter((b) => b.supplierId === supplierId)
      .sort((a, b) => Number(b.isMainSupplier ?? 0) - Number(a.isMainSupplier ?? 0));
    if (own.some((b) => Number(b.unitPrice) > 0 && !b.priceSource)) {
      out.setByPerson++;
      continue;
    }
    const row = own.find((b) => b.priceSource) ?? own[0] ?? null;
    const named = materialByKey.get(matKey) ?? [];
    const billedCode = String(about.lines[0].materialCode ?? "").trim();
    const exact = named.filter((m) => m.itemCode.trim().toUpperCase() === billedCode.toUpperCase());
    const candidates = exact.length ? exact : named;
    const material = candidates[0];
    const code = row?.materialCode ?? material?.itemCode ?? billedCode;
    const base = (material?.baseUOM ?? "").trim();
    const common = {
      id: `${supplierId}|${code}`,
      supplierId,
      supplierName: about.supplierName ?? "",
      materialCode: code,
      materialName: (material?.description ?? "").trim() || code,
      invoiceNo: about.piNo ?? "",
      invoiceDate: about.date,
    };
    const unsure = (reason: string, unit = base) =>
      out.unsure.push({
        ...common,
        pricesSen: [...about.prices],
        unit,
        currency: String(about.lines.find((l) => !isMyr(l.currency))?.currency ?? "MYR").toUpperCase(),
        reason,
      });

    if (!hit) { unsure("The scanner guessed which item this line is."); continue; }
    if (!material) { unsure("The item is not on the raw material list, or is switched off."); continue; }
    if (candidates.some((m) => !sameUom(m.baseUOM, base) || m.itemCode.trim().toUpperCase() !== material.itemCode.trim().toUpperCase())) {
      unsure("More than one item on the raw material list fits this code.");
      continue;
    }
    if (!hit.lines[0].knownSupplier) { unsure("The supplier is no longer on the supplier list."); continue; }
    const foreign = hit.lines.find((l) => !isMyr(l.currency));
    if (foreign) {
      unsure(`The invoice is in ${String(foreign.currency).toUpperCase()}; the price here is only its value in RM on that day.`);
      continue;
    }
    if (row && !isMyr(row.currency)) {
      unsure(`This supplier's price for the item is kept in ${String(row.currency).toUpperCase()}, the invoice is in RM.`);
      continue;
    }
    if (hit.prices.size > 1) {
      unsure(`Two prices on the same invoice date (${[...hit.prices].map(rm).join(", ")}).`);
      continue;
    }
    const unit = unitOf(hit.lines, base);
    if ("why" in unit) { unsure(unit.why, unit.unit); continue; }
    const priceSen = [...hit.prices][0];
    // Prices this one can be measured against: what other suppliers ask, and what this one billed before.
    const others = [
      ...bound.filter((b) => b.supplierId !== supplierId && isMyr(b.currency)).map((b) => Number(b.unitPrice)),
      ...trusted.filter((l) => pairKey(l) === key && isMyr(l.currency) && String(l.invoiceDate).slice(0, 10) < hit.date).map((l) => Number(l.unitPriceSen)),
    ].filter((p) => p > 0);
    if (others.length && others.every((p) => looksLikeOtherUnit(priceSen, p))) {
      unsure(`${rm(priceSen)} is more than ${OUTLIER_MULTIPLE} times away from every other price of this item (${rm(others[0])}): probably another unit.`);
      continue;
    }
    if (row && Number(row.unitPrice) === priceSen) { out.current++; continue; }
    const from = String(row?.effectiveFrom ?? "").slice(0, 10);
    out.ready.push({
      ...common,
      action: !row ? "new" : Number(row.unitPrice) > 0 ? "follow" : "fill",
      priceSen,
      currency: "MYR",
      unit: unit.unit,
      unitFrom: unit.from,
      invoiceId: String(hit.lines.find((l) => l.piNo === hit.piNo)?.piId ?? ""),
      bindingId: row?.id ?? null,
      oldPriceSen: Number(row?.unitPrice) || 0,
      oldSource: row?.priceSource ?? "",
      // Costing takes the change with the latest start date, so a price that goes back must not start before the one it replaces.
      effectiveFrom: row?.priceSource && from > hit.date ? from : hit.date,
    });
  }
  const byName = (a: { supplierName: string; materialCode: string }, b: { supplierName: string; materialCode: string }) =>
    a.supplierName.localeCompare(b.supplierName) || a.materialCode.localeCompare(b.materialCode);
  out.ready.sort(byName);
  out.unsure.sort(byName);
  return out;
}

// --- writing ----------------------------------------------------------------
/** Writes only what is still as it was read; returns the ones that were written. */
async function writeInvoicePrices(db: D1Database, orgId: string, list: readonly InvoicePrice[], changedBy: string, attempt: number): Promise<InvoicePrice[]> {
  if (list.length === 0) return [];
  const withId = await Promise.all(
    list.map(async (p) => ({ p, id: p.bindingId ?? (await bindingIdFor(orgId, p.supplierId, p.materialCode, attempt)) })),
  );
  const made = withId.filter(({ p }) => !p.bindingId);
  const changed = withId.filter(({ p }) => p.bindingId);
  // One statement per kind, however many items: each statement is a trip to the database.
  const writes: D1PreparedStatement[] = [];
  if (made.length > 0) {
    writes.push(
      db
        .prepare(
          // Lead time and minimum order stay 0 = never given (BUG-2026-08-13-154); never the main supplier.
          `INSERT INTO supplier_material_bindings (id, orgId, supplierId, materialCode, materialName, supplierSku,
             supplierDescription, unitPrice, currency, leadTimeDays, moq, effectiveFrom, priceValidFrom,
             isMainSupplier, price_source, made_from)
           VALUES ${made.map(() => "(?, ?, ?, ?, ?, '', '', ?, 'MYR', 0, 0, ?, ?, 0, ?, ?)").join(", ")}
           ON CONFLICT DO NOTHING
           RETURNING id`,
        )
        .bind(...made.flatMap(({ p, id }) => [id, orgId, p.supplierId, p.materialCode, p.materialName, p.priceSen, p.effectiveFrom, p.effectiveFrom, p.invoiceNo, p.invoiceNo])),
    );
  }
  if (changed.length > 0) {
    const pick = (type: string) => `CASE id ${changed.map(() => `WHEN ? THEN CAST(? AS ${type})`).join(" ")} END`;
    const values = (of: (p: InvoicePrice) => unknown) => changed.flatMap(({ p, id }) => [id, of(p)]);
    writes.push(
      db
        .prepare(
          `UPDATE supplier_material_bindings
              SET unitPrice = ${pick("NUMERIC")}, currency = 'MYR', effectiveFrom = ${pick("TEXT")},
                  priceValidFrom = ${pick("TEXT")}, price_source = ${pick("TEXT")}
            WHERE COALESCE(currency, 'MYR') = 'MYR'
              AND (${changed.map(() => "(id = ? AND COALESCE(unitPrice, 0) = ? AND COALESCE(price_source, '') = ?)").join(" OR ")})
           RETURNING id`,
        )
        .bind(
          ...values((p) => p.priceSen),
          ...values((p) => p.effectiveFrom),
          ...values((p) => p.effectiveFrom),
          ...values((p) => p.invoiceNo),
          ...changed.flatMap(({ p, id }) => [id, p.oldPriceSen, p.oldSource]),
        ),
    );
  }
  const written = new Set((await db.batch<{ id: string }>(writes)).flatMap((r) => (r.results ?? []).map((row) => row.id)));
  const won = withId.filter(({ id }) => written.has(id));
  if (won.length > 0) {
    // The trail is best-effort, as on a person's save: the price is already in.
    const day = todayYmdMY();
    await db
      .prepare(
        `INSERT INTO price_histories (id, bindingId, supplierId, materialCode, oldPrice, newPrice, currency,
           changedDate, effectiveFrom, changedBy, reason, approvalStatus)
         VALUES ${won.map(() => "(?, ?, ?, ?, ?, ?, 'MYR', ?, ?, ?, ?, 'APPROVED')").join(", ")}`,
      )
      .bind(
        ...won.flatMap(({ p, id }) => [
          `ph-${crypto.randomUUID().slice(0, 13)}`, id, p.supplierId, p.materialCode, p.oldPriceSen, p.priceSen,
          day, p.effectiveFrom, changedBy, `Price taken from purchase invoice ${p.invoiceNo}`,
        ]),
      )
      .run()
      .catch((err) => console.warn("[supplier-invoice-price] price history not written:", err instanceof Error ? err.message : err));
  }
  return won.map(({ p }) => p);
}

/** Fill the prices the confirmed invoices prove: all of them, or only `ids`. Safe to repeat. */
export async function fillInvoicePrices(
  db: D1Database,
  orgId: string,
  changedBy: string,
  opts: { ids?: readonly string[]; max?: number; scope?: InvoiceScope } = {},
): Promise<{ filled: InvoicePrice[]; remaining: number }> {
  const wanted = opts.ids ? new Set(opts.ids) : null;
  const max = opts.max ?? 500;
  const filled: InvoicePrice[] = [];
  let left: InvoicePrice[] = [];
  // Again only for what somebody else changed in between.
  for (let attempt = 0; attempt < 3; attempt++) {
    const found = await findInvoicePrices(db, orgId, opts.scope);
    left = found.ready.filter((p) => !wanted || wanted.has(p.id));
    const list = left.slice(0, max - filled.length);
    if (list.length === 0) break;
    const won = await writeInvoicePrices(db, orgId, list, changedBy, attempt);
    filled.push(...won);
    left = left.filter((p) => !won.includes(p));
    if (won.length === list.length) break;
  }
  return { filled, remaining: left.length };
}

/**
 * After a purchase invoice was saved as confirmed: remember the prices nobody
 * set. Never throws: a price not remembered must not fail the invoice.
 */
export async function takePricesFromInvoice(
  db: D1Database,
  orgId: string,
  piId: string,
  alsoCodes: readonly string[] = [],
): Promise<InvoicePrice[]> {
  try {
    await ensureSupplierPriceColumns(db);
    return (await fillInvoicePrices(db, orgId, "Automatic", { scope: { piId, alsoCodes } })).filled;
  } catch (err) {
    console.warn(`[supplier-invoice-price] prices of invoice ${piId} not remembered:`, err instanceof Error ? err.message : err);
    return [];
  }
}

/** For the change log: which prices a save took. */
export const pricesForLog = (list: readonly InvoicePrice[]) =>
  list.length ? list.slice(0, 50).map((p) => ({ item: p.materialCode, priceSen: p.priceSen, was: p.oldPriceSen })) : undefined;
