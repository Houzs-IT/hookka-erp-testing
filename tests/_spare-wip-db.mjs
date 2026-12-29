// Real SQL against an in-memory SQLite, through the app's own SQL translator,
// plus BOMs shaped like the live ones. node:sqlite is missing on CI's Node 20:
// `openDb()` returns null there and the callers skip. `npm run test:pg` sets
// PG_TEST_URL: then it is a real Postgres with the live tables (tests/pg).
import { readFileSync } from "node:fs";
import { translateSql } from "../src/api/lib/supabase-compat.ts";
import { createProductionOrdersForOrder } from "../src/api/routes/_shared/production-builder.ts";
import { SPARE_WIP_DDL, resetSpareWipMemoForTests } from "../src/api/lib/spare-wip-store.ts";
import { WORK_ORDER_DDL, resetWorkOrderMemoForTests } from "../src/api/lib/work-order-tables.ts";

import { DEAD_STOCK_DDL, resetDeadStockMemoForTests } from "../src/api/lib/dead-stock-marks.ts";

// Rows come back under the names the live adapter gives them (db-pg.ts).
const renameMap = JSON.parse(readFileSync(new URL("../src/api/lib/column-rename-map.json", import.meta.url), "utf8"));
const ORIGINAL_NAME = Object.fromEntries(Object.entries(renameMap).map(([camel, snake]) => [snake, camel]));

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import("node:sqlite"));
} catch {
  /* Node < 22 */
}
const pg = process.env.PG_TEST_URL ? await import("./pg/_pg-d1.mjs") : null;
export const hasSqlite = DatabaseSync !== null;

const SCHEMA = `
CREATE TABLE products (id TEXT, org_id TEXT DEFAULT 'hookka', code TEXT, name TEXT, category TEXT, base_model TEXT, size_code TEXT, size_label TEXT, status TEXT DEFAULT 'ACTIVE');
CREATE TABLE bom_templates (id TEXT, product_code TEXT, base_model TEXT, category TEXT, l1_processes TEXT, wip_components TEXT, version_status TEXT, effective_from TEXT);
CREATE TABLE kv_config (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
CREATE TABLE production_lead_times (category TEXT, dept_code TEXT, days INTEGER, PRIMARY KEY (category, dept_code));
CREATE TABLE hookka_dd_buffer (category TEXT PRIMARY KEY, days INTEGER);
CREATE TABLE sales_orders (id TEXT PRIMARY KEY, company_so_id TEXT, status TEXT, is_service_order INTEGER);
CREATE TABLE production_orders (id TEXT PRIMARY KEY, po_no TEXT, sales_order_id TEXT, sales_order_no TEXT, consignment_order_id TEXT, company_co_id TEXT, line_no INTEGER, customer_po_id TEXT, customer_reference TEXT, customer_name TEXT, customer_state TEXT, company_so_id TEXT, product_id TEXT, product_code TEXT, product_name TEXT, item_category TEXT, size_code TEXT, size_label TEXT, fabric_code TEXT, quantity INTEGER, gap_inches REAL, divan_height_inches REAL, leg_height_inches REAL, special_order TEXT, notes TEXT, status TEXT, current_department TEXT, progress INTEGER, start_date TEXT, target_end_date TEXT, completed_date TEXT, racking_number TEXT, stocked_in INTEGER, repairscope TEXT, created_at TEXT, updated_at TEXT, source_line_no INTEGER, stock_line_no INTEGER);
CREATE TABLE departments (id TEXT, code TEXT, name TEXT);
CREATE TABLE fg_units (id TEXT, po_id TEXT);
CREATE TABLE customers (id TEXT PRIMARY KEY, code TEXT, name TEXT, is_active INTEGER, credit_limit_sen INTEGER, outstanding_sen INTEGER);
CREATE TABLE job_cards (id TEXT PRIMARY KEY, production_order_id TEXT, department_id TEXT, department_code TEXT, department_name TEXT, sequence INTEGER, status TEXT, due_date TEXT, wip_key TEXT, wip_code TEXT, wip_type TEXT, wip_label TEXT, wip_qty INTEGER, prerequisite_met INTEGER, pic1_id TEXT, pic1_name TEXT, pic2_id TEXT, pic2_name TEXT, completed_date TEXT, completed_at TEXT, est_minutes INTEGER, actual_minutes INTEGER, category TEXT, production_time_minutes INTEGER, overdue TEXT, racking_number TEXT, branch_key TEXT, pre_cancel_status TEXT, distributed_at TEXT, distributed_by TEXT, org_id TEXT DEFAULT 'hookka', updated_at TEXT);
CREATE TABLE wip_items (id TEXT PRIMARY KEY, org_id TEXT NOT NULL DEFAULT 'hookka', code TEXT NOT NULL, type TEXT NOT NULL, related_product TEXT, dept_status TEXT, stock_qty INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, UNIQUE (org_id, code));
CREATE TABLE stock_adjustments (id TEXT PRIMARY KEY, org_id TEXT DEFAULT 'hookka', adj_no TEXT, type TEXT, item_id TEXT NOT NULL, item_code TEXT NOT NULL, item_name TEXT, qty_delta REAL, unit_cost_sen INTEGER, total_cost_sen INTEGER, direction TEXT, reason TEXT, notes TEXT, adjusted_by TEXT, adjusted_by_name TEXT, adjusted_at TEXT, created_at TEXT);
CREATE TABLE stock_movements (id TEXT PRIMARY KEY, type TEXT, product_code TEXT, product_name TEXT, quantity REAL, reason TEXT, performed_by TEXT, created_at TEXT);
CREATE TABLE rm_consume_marks (id TEXT PRIMARY KEY, po_id TEXT NOT NULL, wip_key TEXT NOT NULL DEFAULT '', dept_code TEXT NOT NULL, job_card_id TEXT, created_at TEXT, UNIQUE (po_id, wip_key, dept_code));
CREATE TABLE labor_post_marks (job_card_id TEXT PRIMARY KEY, created_at TEXT);
`;

export function openDb() {
  if (!DatabaseSync) return null;
  resetSpareWipMemoForTests();
  resetWorkOrderMemoForTests();
  resetDeadStockMemoForTests();
  if (pg) {
    const db = pg.pgDatabase();
    db.raw.exec(SCHEMA);
    return db;
  }
  const raw = new DatabaseSync(":memory:");
  // As on Postgres: NOW() is when the transaction began, clock_timestamp() is now
  // (the bulk card write of #1899 stamps writtenAt with it).
  raw.function("clock_timestamp", () => new Date().toISOString());
  raw.exec(SCHEMA);
  raw.function("NOW", () => new Date().toISOString());
  for (const s of [...SPARE_WIP_DDL, ...WORK_ORDER_DDL, ...DEAD_STOCK_DDL]) raw.exec(s);
  const camel = (row) =>
    row && Object.fromEntries(Object.entries(row).flatMap(([k, v]) => [[k, v], [ORIGINAL_NAME[k] ?? k.replace(/_([a-z])/g, (_, c) => c.toUpperCase()), v]]));
  // Hyperdrive answers a plain SELECT it has seen in the last 60 s from its cache,
  // whatever was written since. A SELECT inside `batch` always reads the database.
  const cached = (key, read) => {
    if (!db.readCache) return read();
    if (!db.readCache.has(key)) db.readCache.set(key, read());
    return db.readCache.get(key);
  };
  const stmt = (sql, args = []) => {
    const text = translateSql(sql).replace(/\$(\d+)/g, "?$1").replace(/DEFAULT NOW\(\)/gi, "DEFAULT (STRFTIME('%Y-%m-%d %H:%M:%f','now'))")
      .replace(/STRING_AGG\(DISTINCT ([^,()]+), '[^']*'\)/gi, "GROUP_CONCAT(DISTINCT $1)")
      // Postgres dialect of main's claim writer (claimWipTransitions):
      // sqlite's IS is already null-safe equality, and unix seconds -> text time.
      .replace(/IS NOT DISTINCT FROM/gi, "IS")
      // Millisecond precision, as Postgres: the claim's same-second ordering
      // (applied_at >= written_at) is meaningless at second precision.
      .replace(/to_timestamp\(CAST\(([^()]+) AS DOUBLE PRECISION\)\)/gi, "STRFTIME('%Y-%m-%d %H:%M:%f', $1, 'unixepoch')")
      .replace(/\bNOW\(\)/gi, "STRFTIME('%Y-%m-%d %H:%M:%f','now')");
    const skip = /pg_advisory_xact_lock|DISTINCT ON|information_schema|pg_indexes|^\s*ALTER TABLE/i.test(text);
    const vals = args.map((a) => (typeof a === "boolean" ? Number(a) : a === undefined ? null : a));
    return {
      bind: (...a) => stmt(sql, a),
      run: async () => {
        if (skip) return { meta: { changes: 0 } };
        const changes = Number(raw.prepare(text).run(...vals).changes);
        // Postgres gives wip_cascade_log.seq from a BIGSERIAL; sqlite leaves the
        // added column NULL, and the claim's "latest transition" ORDER BY then
        // ties on same-second applied_at. rowid is the same monotonic order.
        if (changes > 0 && /INSERT INTO wip_cascade_log/i.test(text)) {
          raw.exec("UPDATE wip_cascade_log SET seq = rowid WHERE seq IS NULL");
        }
        return { meta: { changes } };
      },
      all: async () => ({ results: skip ? [] : cached(`all ${text} ${JSON.stringify(vals)}`, () => raw.prepare(text).all(...vals).map(camel)) }),
      first: async () => (skip ? null : cached(`first ${text} ${JSON.stringify(vals)}`, () => camel(raw.prepare(text).get(...vals)) ?? null)),
      text,
      reads: !skip && /^\s*(SELECT|WITH)/i.test(text),
      exec: () => (skip ? { results: [] }
        : /^\s*(SELECT|WITH)/i.test(text) ? { results: raw.prepare(text).all(...vals).map(camel) }
        : { results: [], meta: { changes: Number(raw.prepare(text).run(...vals).changes) } }),
    };
  };
  const db = {
    raw,
    /** Set to a function to run something just before the next batch commits. */
    beforeBatch: null,
    /** Set to `new Map()` to answer repeated plain reads the way Hyperdrive does. */
    readCache: null,
    failBatch: null,
    prepare: (sql) => stmt(sql),
    batch: async (stmts) => {
      // The live adapter refuses a statement it did not make itself.
      if (stmts.some((s) => typeof s?.exec !== "function")) throw new Error("batch: not one of this database's statements");
      // Fresh reads travel in a batch too (lib/db-reads.ts): those are no commit.
      const writes = stmts.some((s) => !s.reads);
      const hook = writes ? db.beforeBatch : null;
      if (hook) db.beforeBatch = null;
      if (hook) await hook();
      if (writes && db.failBatch) throw db.failBatch;
      raw.exec("BEGIN");
      try {
        const out = stmts.map((s) => s.exec());
        raw.exec("COMMIT");
        return out;
      } catch (e) {
        raw.exec("ROLLBACK");
        throw e;
      }
    },
  };
  return db;
}

// --- BOMs, shaped like the live ones ---------------------------------------
const node = (wipCode, wipType, dept, quantity, children = []) => ({
  wipCode, wipType, quantity, processes: dept ? [].concat(dept).map((d) => ({ deptCode: d, minutes: 10, category: "CAT 1" })) : [], children,
});
/** Sofa part: fabric branch, and foam <- webbing <- frame <- wood + cut foam. */
export const sofaPart = (code, type, { qty = 1, sized = true, fibre = false } = {}) => {
  const c = sized ? `${code} {SEAT_SIZE}` : code;
  const cover = node(`${c} {FABRIC}`, type, "FAB_SEW", qty, [node(`${c} {FABRIC} (FC)`, type, "FAB_CUT", qty)]);
  return node(c, type, "UPHOLSTERY", qty, [
    node(`${c} (Foam)`, type, "FOAM", qty, [
      node(`${c} (FOAMCUT)`, type, "FOAM_CUTTING", qty),
      node(`${c} (Webbing)`, type, "WEBBING", qty, [
        node(`${c} (Frame)`, type, "FRAMING", qty, [node(`${c} (WC)`, type, "WOOD_CUT", qty)]),
      ]),
    ]),
    fibre ? node(`${c} {FABRIC} (Fibre)`, type, "FIBRE", qty, [cover]) : cover,
  ]);
};
export const sofaBom = (cushions = 1) => [
  sofaPart("{PRODUCT_CODE} -Base", "SOFA_BASE"),
  sofaPart("{MODEL} -Back Cushion", "SOFA_CUSHION", { qty: cushions, fibre: true }),
  sofaPart("{MODEL} -Left Arm", "SOFA_ARMREST", { sized: false }),
  sofaPart("{MODEL} -Right Arm", "SOFA_ARMREST", { sized: false }),
];
const D = "{DIVAN_HEIGHT} Divan- {SIZE}";
const H = "{PRODUCT_CODE} -HB {TOTAL_HEIGHT}";
export const divanPart = (qty = 2) =>
  node(D, "DIVAN", ["PACKING", "UPHOLSTERY"], qty, [
    node(`${D} Foam`, "DIVAN", "WEBBING", qty, [node(`${D} Frame`, "DIVAN", "FRAMING", qty, [node(`${D} (WD)`, "DIVAN", "WOOD_CUT", qty)])]),
    node(`${D} {FABRIC}`, "DIVAN", "FAB_SEW", qty, [node(`${D} {FABRIC} (FC)`, "DIVAN", "FAB_CUT", qty)]),
  ]);
export const headboardPart = () =>
  node(H, "HEADBOARD", ["UPHOLSTERY", "PACKING"], 1, [
    node(`${H} Webbing`, "HEADBOARD", "WEBBING", 1, [node(`${H} Frame`, "HEADBOARD", "FRAMING", 1, [node(`${H} (WD)`, "HEADBOARD", "WOOD_CUT", 1)])]),
    node(`${H} {FABRIC} Foam`, "HEADBOARD", "FOAM", 1, [node(`${H} {FABRIC}`, "HEADBOARD", "FAB_SEW", 1, [node(`${H} {FABRIC} (FC)`, "HEADBOARD", "FAB_CUT", 1)])]),
  ]);
const S = "{MODEL} -Sandback";
export const sandbackBom = () => [
  node(S, "SANDBACK", "UPHOLSTERY", 1, [
    node(`${S} (FOAM)`, "SANDBACK", "FOAM", 1, [
      node(`${S} (FOAMCUT)`, "SANDBACK", "FOAM_CUTTING", 1),
      node(`${S} (Webbing)`, "SANDBACK", "WEBBING", 1, [node(`${S} (Frame)`, "SANDBACK", "FRAMING", 1, [node(`${S} (WC)`, "SANDBACK", "WOOD_CUT", 1)])]),
    ]),
    node(S, "SANDBACK", "FAB_SEW", 1, [node(`${S} (FC)`, "SANDBACK", "FAB_CUT", 1)]),
  ]),
];
export const pillowBom = (code) => [
  node(`${code} {FABRIC} (Fibre)`, "SOFA_CUSHION", "FIBRE", 1, [
    node(`${code} {FABRIC}`, "SOFA_CUSHION", "FAB_SEW", 1, [node(`${code} {FABRIC} (FC)`, "SOFA_CUSHION", "FAB_CUT", 1)]),
  ]),
];
export const stoolBom = () => [
  node("{PRODUCT_CODE}", "SOFA_BASE", "UPHOLSTERY", 1, [
    node("{PRODUCT_CODE} (Foam)", "SOFA_BASE", "FOAM", 1, [
      node("{PRODUCT_CODE} (FOAMCUT)", "SOFA_BASE", "FOAM_CUTTING", 1),
      node("{PRODUCT_CODE} (Webbing)", "SOFA_BASE", "WEBBING", 1, [
        node("{PRODUCT_CODE} (Frame)", "SOFA_BASE", "FRAMING", 1, [node("{PRODUCT_CODE} (WC)", "SOFA_BASE", "WOOD_CUT", 1)]),
      ]),
    ]),
    node("{PRODUCT_CODE} {FABRIC}", "SOFA_BASE", "FAB_SEW", 1, [node("{PRODUCT_CODE} {SEAT_SIZE} {FABRIC} (FC)", "SOFA_BASE", "FAB_CUT", 1)]),
  ]),
];

const L1_PACK = [{ deptCode: "PACKING", category: "", minutes: 0 }];
const sofa = (model, mod, cushions) => ({ code: `${model}-${mod}`, category: "SOFA", baseModel: model, sizeCode: "", sizeLabel: "", bom: sofaBom(cushions), l1: L1_PACK });
const bed = (model, size, label, divanQty = 2) => ({ code: `${model}-(${size})`, category: "BEDFRAME", baseModel: model, sizeCode: size, sizeLabel: label, bom: [divanPart(divanQty), headboardPart()], l1: [] });

export const PRODUCTS = [
  ...["1A(LHF)", "1A(RHF)", "2A(LHF)", "2A(RHF)", "1NA", "CNR", "CSL"].map((m) => sofa("5530", m, m.startsWith("2A") ? 2 : 1)),
  ...["1A(LHF)", "1A(RHF)", "2A(LHF)", "2A(RHF)", "1NA"].map((m) => sofa("5531", m, m.startsWith("2A") ? 2 : 1)),
  ...["5535", "5540", "5562", "5563", "5568"].map((m) => sofa(m, "2A(LHF)", 2)),
  { code: "5530-STOOL", category: "SOFA", baseModel: "5530", sizeCode: "", sizeLabel: "", bom: stoolBom(), l1: L1_PACK },
  ...["1003", "1007", "2008", "2009"].flatMap((m) => [bed(m, "K", "6FT"), bed(m, "Q", "5FT"), bed(m, "SS", "3.5FT", 1), bed(m, "S", "3FT", 1)]),
  { code: "SB02", category: "BEDFRAME", baseModel: "SB02", sizeCode: "", sizeLabel: "", bom: sandbackBom(), l1: L1_PACK },
  { code: "5543-LONG PILLOW", category: "BEDFRAME", baseModel: "5543", sizeCode: "", sizeLabel: "", bom: pillowBom("5543-LONG PILLOW"), l1: L1_PACK },
  { code: "BOLSTER", category: "ACCESSORY", baseModel: "BOLSTER", sizeCode: "", sizeLabel: "", bom: [], l1: [{ deptCode: "FAB_CUT", minutes: 5 }, { deptCode: "FAB_SEW", minutes: 5 }, { deptCode: "FIBRE", minutes: 5 }, { deptCode: "PACKING", minutes: 5 }] },
  { code: "5543-1C(LHF)", category: "SOFA", baseModel: "5543", sizeCode: "", sizeLabel: "", bom: null },
  { code: "NOSTEPS", category: "ACCESSORY", baseModel: "NOSTEPS", sizeCode: "", sizeLabel: "", bom: [], l1: [] },
  { code: "5599-1C", category: "SOFA", baseModel: "5599", sizeCode: "", sizeLabel: "", bom: [node("Base {MODULE}", "SOFA_BASE", ["WOOD_CUT", "FRAMING"], 1)], l1: [] },
];

export const CONFIG = {
  sofaSizes: ["24", "28", "30"],
  divanHeights: ['8"', '10"'],
  totalHeights: ['50"', '54"'],
  specials: [{ value: 'Extend Down 5"', priceSen: 1 }, "Front Drawer", "Bottom Fully Cover"],
  sofaSpecials: ['Back Aligned 5"', 'Extend Down 5"', "Bottom Fully Cover", "5568 Backrest"],
};

export const catalog = () => ({
  products: PRODUCTS.map(({ code, category, baseModel, sizeCode, sizeLabel }) => ({ code, category, baseModel, sizeCode, sizeLabel })),
  boms: new Map(
    PRODUCTS.filter((p) => p.bom).map((p) => [
      p.code,
      { productCode: p.code, baseModel: p.baseModel, wipComponents: JSON.stringify(p.bom), l1Processes: JSON.stringify(p.l1) },
    ]),
  ),
});

export function seed(db) {
  const { products, boms } = catalog();
  for (const p of products) {
    db.raw.prepare("INSERT INTO products (id, code, category, base_model, size_code, size_label) VALUES (?,?,?,?,?,?)").run(`p-${p.code}`, p.code, p.category, p.baseModel, p.sizeCode, p.sizeLabel);
  }
  for (const b of boms.values()) {
    db.raw.prepare("INSERT INTO bom_templates (id, product_code, base_model, l1_processes, wip_components, version_status, effective_from) VALUES (?,?,?,?,?,'ACTIVE','2026-01-01')").run(`b-${b.productCode}`, b.productCode, b.baseModel, b.l1Processes, b.wipComponents);
  }
  for (const d of DEPTS) db.raw.prepare("INSERT INTO departments VALUES (?,?,?)").run(`d-${d}`, d, d);
  db.raw.prepare("INSERT INTO kv_config (key, value) VALUES ('variants-config', ?)").run(JSON.stringify(CONFIG));
}

const DEPTS = ["FAB_CUT", "FAB_SEW", "FOAM_CUTTING", "FOAM", "FIBRE", "WOOD_CUT", "FRAMING", "WEBBING", "UPHOLSTERY", "PACKING"];

/** A sales order whose production orders and job cards come out of the REAL
 *  production builder. `items`: { code, size, label, fabric, divan, gap, leg, special, qty }. */
export async function confirmOrder(db, id, items, { status = "IN_PRODUCTION", source = "SO", service = false } = {}) {
  if (source === "SO") db.raw.prepare("INSERT INTO sales_orders (id, company_so_id, status, is_service_order) VALUES (?,?,?,?)").run(id, `SO-${id}`, status, service ? 1 : 0);
  const built = await createProductionOrdersForOrder(
    db,
    { id, sourceType: source, companyOrderId: `${source}-${id}`, companyOrderDate: "2026-12-01", customerPOId: "", reference: "", customerName: "C", customerState: "", hookkaExpectedDD: "", customerDeliveryDate: "" },
    items.map((it, i) => {
      const p = PRODUCTS.find((x) => x.code === it.code);
      return {
        lineNo: i + 1, productId: `p-${p.code}`, productCode: p.code, productName: p.code, itemCategory: p.category,
        sizeCode: it.size ?? p.sizeCode, sizeLabel: it.label ?? (p.sizeLabel || it.size || ""), fabricCode: it.fabric ?? "BF-1",
        quantity: it.qty ?? 1, gapInches: it.gap ?? 0, divanHeightInches: it.divan ?? 0, legHeightInches: it.leg ?? 0,
        specialOrder: it.special ?? "", notes: "", repairScope: it.repairScope ?? null,
      };
    }),
  );
  await db.batch(built.statements);
  return built.created.map((c) => c.id);
}
