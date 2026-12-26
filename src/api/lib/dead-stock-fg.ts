// ---------------------------------------------------------------------------
// dead-stock-fg — FINISHED goods found on the floor that no order owns, put in
// and taken off through Stock Adjustments (owner 2026-12-24).
//
// A found piece becomes exactly what "Stock FG" already makes: a stock order
// (SOH number) with one finished production order per piece, so the stock
// allocation code (stock-allocations.ts) hands it to a customer order, delivery
// ships it and a cancel gives it back. Nothing here is a second stock system.
//
// What is different from a piece that was MADE:
//   - every step is complete with no date, no worker and no minutes, so no pay,
//     efficiency or department output is counted for it;
//   - its materials and labour are marked as already posted, so nothing is
//     deducted or charged for it later;
//   - its cost lot is worth zero;
//   - the order is named in dead_stock_orders, which is what the marks on
//     screen and the automatic use on confirm look at.
// ---------------------------------------------------------------------------
import {
  createProductionOrdersForOrder,
  type OrderItemForProduction,
} from "../routes/_shared/production-builder";
import { buildFGUnitStatements } from "../routes/fg-units";
import { genItemId, genSoId, nextSOHNumber } from "../routes/production-orders/_helpers";
import { applyPackingRack } from "./packing-rack-write";
import { ensureDeadStockTable, isDeadStockRace, takeDeadStockStatement } from "./dead-stock-marks";
import { docNoGuardStatements, withDocNoRetry } from "./doc-no-guard";
import { ensureFgStockEventsSchema } from "./fg-stock-events";
import { ensureLaborPostMarksTable } from "./po-cost-cascade";
import { NO_SEAT_SIZE, normalizeFinishedSpecial, normalizeSizeCode, sizeToMatch } from "./spare-wip";
import {
  ensureSpareWipTables, loadSpareCatalog, loadSpareVariantConfig, nextAdjSeq, SPARE_REASONS,
  type SpareActor,
} from "./spare-wip-store";
import { ensureStockAllocationSchema } from "./stock-allocations";
import { ensureStockOrderSchema, STOCK_CUSTOMER_ID, STOCK_CUSTOMER_NAME } from "./stock-orders";
import { todayYmdMY } from "../../lib/utils";

/** Pieces one save may put in: each is a full production order. */
export const MAX_DEAD_STOCK_PIECES = 50;
const FABRIC_GROUPS = ["B.M-FABR", "S-FABR", "S.M-FABR"];

type Row = Record<string, unknown>;
const str = (v: unknown): string => (v == null ? "" : String(v));
const numOrNull = (v: unknown): number | null => (v == null || v === "" ? null : Number(v));

/**
 * What the P&L sees of a found piece: nothing (owner 2026-12-24: entering dead
 * stock must not move it). A completion date would count the piece as goods
 * completed that day, at selling price, and as finished goods until it ships,
 * and move the cost ratio; the lot's original quantity feeds "units produced".
 */
const PRODUCTION_FIGURES = { completedDate: null, originalQty: 0 } as const;

// ---------------------------------------------------------------------------
// Picker lists
// ---------------------------------------------------------------------------
export type DeadStockProduct = {
  productCode: string; productName: string; category: string; model: string; sizeLabel: string;
  /** What the BOM says this product varies by. Each one asked must be picked. */
  asks: { fabric: boolean; seatSize: boolean; divan: boolean; totalHeight: boolean; leg: boolean };
};
export type DeadStockOptions = {
  products: DeadStockProduct[];
  fabrics: string[];
  sofaSizes: string[];
  divanHeights: number[];
  gaps: number[];
  legHeights: number[];
  sofaLegHeights: number[];
  specials: string[];
  sofaSpecials: string[];
};

export async function loadDeadStockOptions(db: D1Database, orgId: string): Promise<DeadStockOptions> {
  const [catalog, config, names, fabrics] = await Promise.all([
    loadSpareCatalog(db, orgId),
    loadSpareVariantConfig(db),
    db.prepare("SELECT code, name FROM products WHERE orgId = ?").bind(orgId).all<{ code: string; name: string | null }>(),
    db
      .prepare(`SELECT DISTINCT itemCode AS "itemCode" FROM raw_materials WHERE itemGroup IN (${FABRIC_GROUPS.map(() => "?").join(",")}) ORDER BY itemCode`)
      .bind(...FABRIC_GROUPS)
      .all<{ itemCode: string | null }>(),
  ]);
  const nameOf = new Map((names.results ?? []).map((p) => [p.code, p.name ?? p.code]));
  const products: DeadStockProduct[] = [];
  for (const p of catalog.products) {
    const bom = catalog.boms.get(p.code);
    const text = str(bom?.wipComponents);
    // Same rule as confirming an order: no WIP parts, no production steps.
    if (!bom || !/"wipCode"/.test(text)) continue;
    const category = str(p.category).toUpperCase();
    const has = (token: string) => text.toUpperCase().includes(`{${token}}`);
    products.push({
      productCode: p.code,
      productName: nameOf.get(p.code) ?? p.code,
      category,
      model: str(bom.baseModel || p.baseModel) || p.code,
      sizeLabel: str(p.sizeLabel),
      asks: {
        fabric: has("FABRIC"),
        seatSize: category === "SOFA" && has("SEAT_SIZE"),
        divan: has("DIVAN_HEIGHT") || has("TOTAL_HEIGHT"),
        totalHeight: has("TOTAL_HEIGHT"),
        leg: has("TOTAL_HEIGHT") || category === "SOFA",
      },
    });
  }
  products.sort((a, b) => a.category.localeCompare(b.category) || a.productCode.localeCompare(b.productCode));
  return {
    products,
    fabrics: (fabrics.results ?? []).map((f) => str(f.itemCode)).filter(Boolean),
    sofaSizes: config.sofaSizes,
    divanHeights: config.divanHeights,
    gaps: config.gaps,
    legHeights: config.legHeights,
    sofaLegHeights: config.sofaLegHeights,
    specials: config.specials,
    sofaSpecials: config.sofaSpecials,
  };
}

// ---------------------------------------------------------------------------
// On the shelf
// ---------------------------------------------------------------------------
/** What makes two finished pieces the same thing. */
export type DeadStockBuild = {
  productCode: string; productName: string; itemCategory: string; sizeCode: string; sizeLabel: string; fabricCode: string;
  gapInches: number | null; divanHeightInches: number | null; legHeightInches: number | null; specialOrder: string;
};
export const buildKeyOf = (b: DeadStockBuild): string =>
  [
    b.productCode, sizeToMatch(b.sizeCode || b.sizeLabel), b.fabricCode, b.gapInches || "",
    b.divanHeightInches || "", b.legHeightInches || "", normalizeFinishedSpecial(b.specialOrder),
  ].join("|");

/** Pieces on the shelf, by product id. */
export async function deadStockQtyByProduct(db: D1Database, orgId: string): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const r of await loadDeadStockShelf(db, orgId)) out.set(r.productId, (out.get(r.productId) ?? 0) + r.qty);
  return out;
}

export type DeadStockShelfRow = DeadStockBuild & {
  /** Names this exact build; send it back to take pieces off. */
  shelfKey: string;
  productId: string;
  category: string;
  qty: number;
  orders: { poId: string; poNo: string; rackingNumber: string }[];
};

export async function loadDeadStockShelf(db: D1Database, orgId: string): Promise<DeadStockShelfRow[]> {
  await ensureStockOrderSchema(db);
  await ensureDeadStockTable(db);
  const res = await db
    .prepare(
      `SELECT po.id AS "poId", po.poNo AS "poNo", po.productId AS "productId", po.productCode AS "productCode", po.productName AS "productName",
              po.itemCategory AS "category", po.sizeCode AS "sizeCode", po.sizeLabel AS "sizeLabel",
              po.fabricCode AS "fabricCode", po.gapInches AS "gapInches", po.divanHeightInches AS "divanHeightInches",
              po.legHeightInches AS "legHeightInches", po.specialOrder AS "specialOrder",
              po.rackingNumber AS "rackingNumber", po.quantity AS "quantity"
         FROM dead_stock_orders d
         JOIN production_orders po ON po.id = d.po_id
        WHERE d.org_id = ? AND d.in_use = 0 AND d.out_adjustment_id IS NULL
          AND po.status = 'COMPLETED' AND po.salesOrderId = po.stock_origin_so_id
        ORDER BY po.created_at, po.poNo`,
    )
    .bind(orgId)
    .all<Row>();
  const out = new Map<string, DeadStockShelfRow>();
  for (const r of res.results ?? []) {
    const build: DeadStockBuild = {
      productCode: str(r.productCode), productName: str(r.productName), itemCategory: str(r.category),
      sizeCode: str(r.sizeCode), sizeLabel: str(r.sizeLabel), fabricCode: str(r.fabricCode),
      gapInches: numOrNull(r.gapInches), divanHeightInches: numOrNull(r.divanHeightInches),
      legHeightInches: numOrNull(r.legHeightInches), specialOrder: str(r.specialOrder),
    };
    const shelfKey = buildKeyOf(build);
    let row = out.get(shelfKey);
    if (!row) {
      row = { ...build, shelfKey, productId: str(r.productId), category: build.itemCategory, qty: 0, orders: [] };
      out.set(shelfKey, row);
    }
    row.qty += Number(r.quantity) || 0;
    row.orders.push({ poId: str(r.poId), poNo: str(r.poNo), rackingNumber: str(r.rackingNumber) });
  }
  return [...out.values()];
}

// ---------------------------------------------------------------------------
// In and out: many lines, all or none
// ---------------------------------------------------------------------------
export type DeadStockLine = {
  direction: "IN" | "OUT";
  qty: number;
  reason: string;
  notes?: string;
  /** OUT: the row picked from the shelf, instead of the build. */
  shelfKey?: string;
  /** The build, every value from the lists. */
  productCode?: string;
  fabricCode?: string;
  seatSize?: string;
  gapInches?: number | null;
  divanHeightInches?: number | null;
  legHeightInches?: number | null;
  specials?: string[];
};
export type DeadStockLineError = { line: number; field: string; message: string };
export type DeadStockSaved = {
  line: number; id: string; adjNo: string; productCode: string; direction: "IN" | "OUT"; qty: number; poNos: string[];
};
export type DeadStockOutcome =
  | { ok: true; replayed: boolean; saved: DeadStockSaved[] }
  | { ok: false; status: 400 | 409; error: string; errors: DeadStockLineError[] };

type Planned = { line: number; qty: number; reason: string; notes: string } & (
  | { direction: "IN"; item: OrderItemForProduction; pieces: string | null; productSize: string | null }
  | { direction: "OUT"; row: DeadStockShelfRow; orders: DeadStockShelfRow["orders"] }
);

/** Validates every line first; if one is wrong nothing is saved and each bad
 *  line says why. The same `requestId` never saves twice. */
export async function applyDeadStockFg(
  db: D1Database,
  input: { orgId: string; actor: SpareActor; requestId: string; lines: DeadStockLine[] },
): Promise<DeadStockOutcome> {
  const { orgId, actor, lines } = input;
  const bad = (error: string, errors: DeadStockLineError[] = [], status: 400 | 409 = 400) =>
    ({ ok: false as const, status, error, errors });
  const given = str(input.requestId).trim();
  if (!given || given.length > 100) return bad("requestId is required.");
  if (!Array.isArray(lines) || lines.length === 0) return bad("Add at least one line.");
  await ensureStockOrderSchema(db);
  await ensureStockAllocationSchema(db);
  await ensureSpareWipTables(db);
  await ensureFgStockEventsSchema(db);
  await ensureLaborPostMarksTable(db);

  // One saved form = one row, shared with the WIP side of the same page.
  const requestId = `fg:${given}`;
  const linesJson = JSON.stringify({ lines });
  const replay = async (): Promise<DeadStockOutcome | null> => {
    const seen = await db
      .prepare(`SELECT lines_json AS "linesJson", result_json AS "resultJson" FROM spare_wip_posts WHERE org_id = ? AND request_id = ?`)
      .bind(orgId, requestId)
      .first<{ linesJson: string; resultJson: string }>();
    if (!seen) return null;
    if (seen.linesJson !== linesJson) {
      return bad(
        "These lines were changed after they had already been saved once. Reload the page and check the history before saving again.",
        [], 409,
      );
    }
    return { ok: true, replayed: true, saved: JSON.parse(seen.resultJson) as DeadStockSaved[] };
  };
  const before = await replay();
  if (before) return before;

  // --- validate ---------------------------------------------------------------
  const [options, shelf] = await Promise.all([loadDeadStockOptions(db, orgId), loadDeadStockShelf(db, orgId)]);
  const productOf = new Map(options.products.map((p) => [p.productCode, p]));
  const shelfOf = new Map(shelf.map((r) => [r.shelfKey, { row: r, left: [...r.orders] }]));
  const codes = [...new Set(lines.map((l) => str(l.productCode)).filter((c) => productOf.has(c)))];
  const master = new Map<string, Row>();
  if (codes.length > 0) {
    const res = await db
      .prepare(`SELECT id, code, sizeCode AS "sizeCode", pieces FROM products WHERE orgId = ? AND code IN (${codes.map(() => "?").join(",")})`)
      .bind(orgId, ...codes)
      .all<Row>();
    for (const r of res.results ?? []) master.set(str(r.code), r);
  }

  const errors: DeadStockLineError[] = [];
  const planned: Planned[] = [];
  lines.forEach((l, i) => {
    const line = i + 1;
    const start = errors.length;
    const err = (field: string, message: string) => errors.push({ line, field, message });
    const qty = Number(l.qty);
    if (!Number.isInteger(qty) || qty <= 0) err("qty", "Quantity must be a whole number above 0.");
    if (!(SPARE_REASONS as readonly string[]).includes(str(l.reason))) err("reason", "Pick a reason.");
    const base = { line, qty, reason: str(l.reason), notes: str(l.notes).slice(0, 500) };

    if (l.direction === "OUT" && l.shelfKey) {
      const held = shelfOf.get(str(l.shelfKey));
      if (!held) return void err("item", "This piece is no longer on the dead stock shelf.");
      if (errors.length > start) return;
      if (held.left.length < qty) {
        return void err("qty", `Only ${held.left.length} ${held.row.productCode} can be taken off. Pieces already given to an order are not on the shelf.`);
      }
      planned.push({ ...base, direction: "OUT", row: held.row, orders: held.left.splice(0, qty) });
      return;
    }
    if (l.direction !== "IN" && l.direction !== "OUT") return void err("direction", "Pick In or Out.");

    const p = productOf.get(str(l.productCode));
    if (!p) return void err("product", "Pick a product that has an active BOM.");
    const sofa = p.category === "SOFA";
    const fabric = str(l.fabricCode);
    if (p.asks.fabric ? !options.fabrics.includes(fabric) : fabric !== "") {
      err("fabric", p.asks.fabric ? "Pick the fabric." : `${p.productCode} has no fabric.`);
    }
    const picked = normalizeSizeCode(l.seatSize);
    if (picked === NO_SEAT_SIZE ? false : p.asks.seatSize ? !options.sofaSizes.includes(picked) : picked !== "") {
      err("seatSize", p.asks.seatSize ? "Pick the seat size." : `${p.productCode} has no seat size to pick.`);
    }
    const seat = sizeToMatch(picked);
    const size = p.asks.seatSize
      ? { sizeCode: seat, sizeLabel: seat && `${seat}"` }
      : { sizeCode: str(master.get(p.productCode)?.sizeCode), sizeLabel: p.sizeLabel };
    const height = (field: string, label: string, value: unknown, list: number[], asked: boolean, needed: boolean): number | null => {
      const v = numOrNull(value);
      if (v === null) {
        if (needed) err(field, `Pick the ${label}.`);
        return null;
      }
      if (!asked) err(field, `${p.productCode} has no ${label} to pick.`);
      else if (!list.includes(v)) err(field, `${v} is not on the ${label} list.`);
      return v;
    };
    const divan = height("divan", "divan height", l.divanHeightInches, options.divanHeights, p.asks.divan, p.asks.divan);
    const gap = height("gap", "gap", l.gapInches, options.gaps, p.asks.totalHeight, p.asks.totalHeight);
    // No leg is a real build, so leg may stay empty.
    const leg = height("leg", "leg height", l.legHeightInches, sofa ? options.sofaLegHeights : options.legHeights, p.asks.leg, false);
    const known = new Map((sofa ? options.sofaSpecials : options.specials).map((s) => [normalizeFinishedSpecial(s), s]));
    const specials: string[] = [];
    for (const s of l.specials ?? []) {
      const key = normalizeFinishedSpecial(s);
      if (!key) continue;
      const name = known.get(key);
      if (!name) err("special", `"${s}" is not on the special order list.`);
      else if (!specials.includes(name)) specials.push(name);
    }
    if (errors.length > start) return;
    const m = master.get(p.productCode);
    if (l.direction === "OUT") {
      const key = buildKeyOf({
        productCode: p.productCode, productName: p.productName, itemCategory: p.category,
        ...size, fabricCode: fabric, gapInches: gap, divanHeightInches: divan, legHeightInches: leg, specialOrder: specials.join("; "),
      });
      const held = shelfOf.get(key);
      if (!held || held.left.length < qty) {
        return void err("qty", `Only ${held?.left.length ?? 0} of this exact ${p.productCode} can be taken off. Pieces an order owns are not on the shelf.`);
      }
      planned.push({ ...base, direction: "OUT", row: held.row, orders: held.left.splice(0, qty) });
      return;
    }
    planned.push({
      ...base,
      direction: "IN",
      pieces: m?.pieces == null ? null : typeof m.pieces === "string" ? m.pieces : JSON.stringify(m.pieces),
      productSize: m?.sizeCode == null ? null : str(m.sizeCode),
      item: {
        lineNo: 1, productId: str(m?.id), productCode: p.productCode, productName: p.productName,
        itemCategory: p.category,
        // The same two values the sales order form saves.
        ...size,
        fabricCode: fabric, quantity: 1, gapInches: gap, divanHeightInches: divan, legHeightInches: leg,
        specialOrder: specials.join("; "), notes: base.notes,
      },
    });
  });
  const pieces = planned.reduce((n, p) => n + (p.direction === "IN" ? p.qty : 0), 0);
  if (errors.length === 0 && pieces > MAX_DEAD_STOCK_PIECES) {
    return bad(`Put in at most ${MAX_DEAD_STOCK_PIECES} finished pieces in one save.`);
  }
  if (errors.length > 0) {
    const n = new Set(errors.map((e) => e.line)).size;
    return bad(`${n} line${n === 1 ? "" : "s"} need fixing. Nothing was saved.`, errors);
  }

  // --- one batch --------------------------------------------------------------
  let saved: DeadStockSaved[] = [];
  let entered: string[] = [];
  const run = async (): Promise<void> => {
    const nowIso = new Date().toISOString();
    const today = todayYmdMY();
    const { prefix, seq } = await nextAdjSeq(db);
    const firstNo = pieces > 0 ? await nextSOHNumber(db) : "";
    let sohSeq = Number(firstNo.split("-").pop());
    const statements: D1PreparedStatement[] = [];
    saved = [];
    entered = [];

    for (let i = 0; i < planned.length; i++) {
      const p = planned[i];
      const adjId = `adj-${crypto.randomUUID().slice(0, 12)}`;
      const adjNo = `${prefix}${String(seq + i).padStart(3, "0")}`;
      const poNos: string[] = [];
      let itemId = "";
      if (p.direction === "IN") {
        // One stock order per piece: a sofa's Fab Cut card is shared by the
        // whole order, and two pieces may go to two customers.
        for (let n = 0; n < p.qty; n++) {
          const sohNo = `${firstNo.slice(0, firstNo.lastIndexOf("-") + 1)}${String(sohSeq++).padStart(3, "0")}`;
          const made = await buildFoundPiece(db, { orgId, actor, adjId, adjNo, sohNo, nowIso, today, planned: p });
          statements.push(...made.statements);
          poNos.push(made.poNo);
          entered.push(made.poId);
          itemId ||= made.lotId;
        }
      } else {
        for (const o of p.orders) {
          statements.push(...takeOffStatements(db, o.poId, adjId, nowIso));
          poNos.push(o.poNo);
          itemId ||= o.poId;
        }
      }
      const code = p.direction === "IN" ? str(p.item.productCode) : p.row.productCode;
      const name = p.direction === "IN" ? str(p.item.productName) : p.row.productName;
      saved.push({ line: p.line, id: adjId, adjNo, productCode: code, direction: p.direction, qty: p.qty, poNos });
      statements.push(
        db
          .prepare(
            `INSERT INTO stock_adjustments (id, org_id, adjNo, type, itemId, itemCode, itemName, qtyDelta, unitCostSen,
               totalCostSen, direction, reason, notes, adjustedBy, adjustedByName, adjustedAt, created_at)
             VALUES (?, ?, ?, 'FG', ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            adjId, orgId, adjNo, itemId, code, `Dead stock, ${name}`, p.direction === "IN" ? p.qty : -p.qty,
            p.direction, p.reason, p.notes || null, actor.id, actor.name, nowIso, nowIso,
          ),
        db
          .prepare("INSERT INTO stock_movements (id, type, productCode, productName, quantity, reason, performedBy, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
          .bind(
            `mv-${adjId}`, p.direction === "IN" ? "STOCK_IN" : "STOCK_OUT", code, name, p.qty,
            `${p.reason}: finished dead stock ${adjNo}${p.notes ? ` - ${p.notes}` : ""}`, actor.name, nowIso,
          ),
      );
    }
    await db.batch([
      ...docNoGuardStatements(db, "stock_adjustments", saved[0].adjNo),
      db
        .prepare("INSERT INTO spare_wip_posts (org_id, request_id, lines_json, result_json, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind(orgId, requestId, linesJson, JSON.stringify(saved), nowIso),
      ...statements,
    ]);
  };
  try {
    await withDocNoRetry(run);
  } catch (e) {
    const done = await replay();
    if (done) return done;
    if (isDeadStockRace(e)) {
      return bad("An order just took some of these pieces. Nothing was saved. Reload and try again.", [], 409);
    }
    throw e;
  }
  await rackNewPieces(db, entered);
  return { ok: true, replayed: false, saved };
}

async function buildFoundPiece(
  db: D1Database,
  a: {
    orgId: string; actor: SpareActor; adjId: string; adjNo: string; sohNo: string; nowIso: string; today: string;
    planned: Extract<Planned, { direction: "IN" }>;
  },
): Promise<{ statements: D1PreparedStatement[]; poId: string; poNo: string; lotId: string }> {
  const { item } = a.planned;
  const soId = genSoId();
  const reference = "Dead stock";
  // The same builder a customer order goes through, so the steps are the BOM's.
  const built = await createProductionOrdersForOrder(
    db,
    {
      id: soId, sourceType: "SO", companyOrderId: a.sohNo, companyOrderDate: a.today, customerPOId: "", reference,
      customerName: STOCK_CUSTOMER_NAME, customerState: "", hookkaExpectedDD: null, customerDeliveryDate: null,
    },
    [item],
    { forceRebuild: true },
  );
  const po = built.created[0];
  const units = buildFGUnitStatements(
    db,
    {
      id: po.id, poNo: po.poNo, salesOrderId: soId, salesOrderNo: a.sohNo, consignmentOrderId: null,
      companySOId: a.sohNo, companyCOId: null, lineNo: 1, customerName: STOCK_CUSTOMER_NAME,
      productId: item.productId, productCode: item.productCode, productName: item.productName, quantity: 1,
      specialOrder: item.specialOrder, startDate: null, completedDate: null,
    },
    { id: str(item.productId), code: str(item.productCode), pieces: a.planned.pieces, category: item.itemCategory, sizeCode: a.planned.productSize },
    null,
    `Dead stock ${a.adjNo}`,
  );
  const lotId = `FGB-${a.today.replace(/-/g, "").slice(2)}-DS-${crypto.randomUUID().slice(0, 8)}`;
  const statements = [
    db
      .prepare(
        `INSERT INTO sales_orders (id, customerPO, customerPOId, customerPODate, customerSO, customerSOId, reference,
           customerId, customerName, customerState, companySO, companySOId, companySODate, hookkaDeliveryOrder,
           subtotalSen, totalSen, status, overdue, isStock, notes, created_at, updated_at)
         VALUES (?, '', '', '', '', '', ?, ?, ?, '', ?, ?, ?, '', 0, 0, 'DRAFT', 'PENDING', ?, ?, ?, ?)`,
      )
      .bind(
        soId, reference, STOCK_CUSTOMER_ID, STOCK_CUSTOMER_NAME, a.sohNo, a.sohNo, a.today, true,
        `Finished dead stock put in by ${a.adjNo}.`, a.nowIso, a.nowIso,
      ),
    db
      .prepare(
        `INSERT INTO sales_order_items (id, salesOrderId, lineNo, lineSuffix, productId, productCode, productName,
           itemCategory, sizeCode, sizeLabel, fabricCode, quantity, gapInches, divanHeightInches, divanPriceSen,
           legHeightInches, legPriceSen, specialOrder, specialOrderPriceSen, basePriceSen, unitPriceSen, lineTotalSen, notes)
         VALUES (?, ?, 1, '-01', ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 0, ?, 0, ?, 0, 0, 0, 0, 'Dead stock')`,
      )
      .bind(
        genItemId(), soId, item.productId, item.productCode, item.productName, item.itemCategory, item.sizeCode,
        item.sizeLabel, item.fabricCode, item.gapInches, item.divanHeightInches, item.legHeightInches, item.specialOrder,
      ),
    ...built.statements,
    db
      .prepare(
        `UPDATE production_orders SET status = 'COMPLETED', progress = 100, completedDate = ?, targetEndDate = ?,
                currentDepartment = 'PACKING', isStock = ?, stockOriginSoId = ?, updated_at = ?
          WHERE id = ?`,
      )
      .bind(PRODUCTION_FIGURES.completedDate, a.today, true, soId, a.nowIso, po.id),
    db
      .prepare(
        `UPDATE job_cards SET status = 'COMPLETED', overdue = 'COMPLETED', dueDate = '', prerequisiteMet = 1, actualMinutes = 0
          WHERE productionOrderId = ?`,
      )
      .bind(po.id),
    db
      .prepare(
        `INSERT INTO labor_post_marks (job_card_id, created_at)
         SELECT id, ? FROM job_cards WHERE productionOrderId = ? ON CONFLICT (job_card_id) DO NOTHING`,
      )
      .bind(a.nowIso, po.id),
    ...units.statements,
    db
      .prepare(
        `INSERT INTO fg_batches (id, productId, productionOrderId, completedDate, originalQty, remainingQty,
           unitCostSen, materialCostSen, laborCostSen, overheadCostSen, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?)`,
      )
      .bind(lotId, item.productId, po.id, a.today, PRODUCTION_FIGURES.originalQty, units.pieceCount, a.nowIso),
    db.prepare("UPDATE fg_units SET batchId = ? WHERE poId = ?").bind(lotId, po.id),
    db
      .prepare(
        `INSERT INTO dead_stock_orders (po_id, org_id, product_code, in_use, in_adjustment_id, created_at, created_by, created_by_name)
         VALUES (?, ?, ?, 0, ?, ?, ?, ?)`,
      )
      .bind(po.id, a.orgId, item.productCode, a.adjId, a.nowIso, a.actor.id, a.actor.name),
  ];
  return { statements, poId: po.id, poNo: po.poNo, lotId };
}

/** The piece is gone: its order is cancelled, its boxes and its lot leave the
 *  shelf. The adjustment and dead_stock_orders keep who and why. */
function takeOffStatements(db: D1Database, poId: string, adjId: string, nowIso: string): D1PreparedStatement[] {
  return [
    // First: this is the write that fails when an order took the piece meanwhile.
    takeDeadStockStatement(db, poId),
    db.prepare("UPDATE dead_stock_orders SET out_adjustment_id = ? WHERE po_id = ?").bind(adjId, poId),
    db.prepare("UPDATE production_orders SET status = 'CANCELLED', rackingNumber = '', updated_at = ? WHERE id = ?").bind(nowIso, poId),
    // Not finished any more: finished stock is read from completed Upholstery
    // cards, whatever the order's own status says (src/lib/fg-stock.ts).
    db.prepare("UPDATE job_cards SET status = 'WAITING', rackingNumber = '' WHERE productionOrderId = ?").bind(poId),
    db.prepare("DELETE FROM rack_items WHERE productionOrderId = ?").bind(poId),
    db.prepare("DELETE FROM fg_units WHERE poId = ?").bind(poId),
    db.prepare("UPDATE fg_batches SET remainingQty = 0 WHERE productionOrderId = ?").bind(poId),
  ];
}

/** New pieces start on the Floor location, like any finished piece without a
 *  rack. A rack problem does not undo the save. */
async function rackNewPieces(db: D1Database, poIds: string[]): Promise<void> {
  if (poIds.length === 0) return;
  try {
    const floor = await db.prepare("SELECT rack FROM rack_locations WHERE LOWER(rack) = 'floor' LIMIT 1").first<{ rack: string }>();
    if (!floor?.rack) return;
    const cards = await db
      .prepare(`SELECT id FROM job_cards WHERE departmentCode = 'PACKING' AND productionOrderId IN (${poIds.map(() => "?").join(",")})`)
      .bind(...poIds)
      .all<{ id: string }>();
    for (const card of cards.results ?? []) await applyPackingRack(db, card.id, floor.rack);
  } catch (e) {
    console.warn("[dead-stock] Floor location not set on new pieces", e);
  }
}
