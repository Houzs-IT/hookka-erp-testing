// BUG-2026-12-25-945: a department sheet read the cards of every order ever made
// and kept only those of the orders it shows. The history list
// (fetchMinimalPOBatches) still asks with the department rule on the cards, so
// it is the measure here: both must name the same cards.
import nodeTest from "node:test";
import assert from "node:assert/strict";
import { attachCustomerSO, fetchFilteredPOs, fetchMinimalPOBatches } from "../src/api/routes/production-orders/_helpers.ts";

// node:sqlite is Node 22+; the deploy workflow pins 20, where the last test still runs.
let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import("node:sqlite"));
} catch {
  /* older Node */
}
const sqlTest = (name, fn) => nodeTest(name, DatabaseSync ? {} : { skip: "node:sqlite requires Node 22+" }, fn);

const DEPTS = ["FAB_CUT", "FAB_SEW", "WOOD_CUT", "FOAM_CUTTING", "FOAM", "FIBRE", "FRAMING", "WEBBING", "UPHOLSTERY", "PACKING"];
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

function openDb() {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`
    CREATE TABLE production_orders (id TEXT PRIMARY KEY, orgId TEXT, poNo TEXT, companySOId TEXT, salesOrderId TEXT, companyCOId TEXT,
      consignmentOrderId TEXT, itemCategory TEXT, productCode TEXT, fabricCode TEXT, gapInches REAL, divanHeightInches REAL,
      legHeightInches REAL, sizeCode TEXT, sizeLabel TEXT, quantity INTEGER, status TEXT, completedDate TEXT, targetEndDate TEXT, created_at TEXT, specialOrder TEXT, lineNo INTEGER);
    CREATE TABLE job_cards (id TEXT PRIMARY KEY, orgId TEXT, productionOrderId TEXT, departmentCode TEXT, wipKey TEXT, wipCode TEXT,
      wipType TEXT, branchKey TEXT, sequence INTEGER, status TEXT, dueDate TEXT, completedDate TEXT, pic1Id TEXT, pic1Name TEXT, wipQty INTEGER,
      wipLabel TEXT, prerequisiteMet INTEGER, pic2Id TEXT, pic2Name TEXT, productionTimeMinutes INTEGER, estMinutes INTEGER, category TEXT, rackingNumber TEXT,
      distributedAt TEXT, distributed_by TEXT);
    CREATE TABLE piece_pics (id TEXT PRIMARY KEY, orgId TEXT, jobCardId TEXT, pic1Id TEXT);
    CREATE TABLE sales_orders (id TEXT PRIMARY KEY, customerId TEXT);
    CREATE TABLE bom_templates (id TEXT, productCode TEXT, baseModel TEXT, versionStatus TEXT, wipComponents TEXT);`);
  const log = [];
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    all: async () => {
      // Lead times and catalog reads are Postgres-only and play no part here.
      if (/DISTINCT ON|information_schema/.test(sql) || !/\b(production_orders|job_cards|bom_templates|piece_pics)\b/.test(sql)) return { results: [] };
      const results = raw.prepare(sql).all(...args).map((r) => ({ ...r }));
      log.push({ sql, rows: results.length });
      return { results };
    },
    first: async () => null,
    run: async () => ({ meta: { changes: 0 } }),
  });
  return { raw, log, prepare: (sql) => stmt(sql) };
}

function world() {
  const db = openDb();
  const add = (table, row) => {
    const k = Object.keys(row);
    db.raw.prepare(`INSERT INTO ${table} (${k}) VALUES (${k.map(() => "?")})`).run(...Object.values(row));
  };
  let n = 0;
  const order = (id, over = {}) =>
    add("production_orders", {
      id, orgId: "hookka", poNo: id, quantity: 1, status: "IN_PROGRESS", itemCategory: "BEDFRAME", productCode: "BED-1",
      created_at: `2026-12-01T00:00:${String(n++).padStart(2, "0")}Z`, targetEndDate: "2026-12-30", ...over,
    });
  const card = (po, dept, seq, over = {}) =>
    add("job_cards", {
      id: `${po}-${dept}-${over.wipKey ?? "K"}`, orgId: "hookka", productionOrderId: po, departmentCode: dept, wipKey: "K",
      sequence: seq, status: "WAITING", dueDate: "2026-12-20", wipQty: 1, ...over,
    });
  const chain = (po, wipKey, depts, over = {}) => depts.forEach((d, i) => card(po, d, i + 1, { wipKey, ...over }));

  for (const c of ["c1", "c2"]) add("sales_orders", { id: `so-${c}`, customerId: c });
  // A bedframe: two parts, and one merged Fab Cut card with a key of its own.
  order("bed", { salesOrderId: "so-c1", companySOId: "SO-1" });
  chain("bed", "HB", ["FAB_SEW", "WOOD_CUT", "FRAMING", "WEBBING", "FOAM", "UPHOLSTERY", "PACKING"]);
  chain("bed", "DV", ["FAB_SEW", "WOOD_CUT", "FRAMING", "WEBBING", "UPHOLSTERY", "PACKING"]);
  card("bed", "FAB_CUT", 0, { wipKey: "bed::M::F::FAB_CUT" });
  // A sofa set: Fab Cut sits on the first order, Packing is one card for the whole piece (key FG).
  for (const id of ["sofaA", "sofaB"]) {
    order(id, { itemCategory: "SOFA", productCode: "5530-1NA", fabricCode: "F1", salesOrderId: "so-c2", companySOId: "SO-2" });
    chain(id, "BASE", ["FAB_SEW", "WOOD_CUT", "FRAMING", "WEBBING", "FOAM_CUTTING", "FOAM", "UPHOLSTERY"]);
    chain(id, "CUSHION", ["FAB_SEW", "FIBRE"]);
    card(id, "PACKING", 9, { wipKey: "FG" });
  }
  card("sofaA", "FAB_CUT", 0, { wipKey: "SO-2::5530::F1::FAB_CUT" });
  // Same sales order without most departments: shown because of its siblings.
  order("divanOnly", { salesOrderId: "so-c2", companySOId: "SO-2" });
  chain("divanOnly", "DV", ["WOOD_CUT", "FRAMING"]);
  // A consignment pair, and an order for stock (no document number).
  for (const id of ["co1", "co2"]) order(id, { companyCOId: "CO-1", consignmentOrderId: "co" });
  chain("co1", "HB", ["FAB_SEW", "UPHOLSTERY", "PACKING"]);
  chain("co2", "DV", ["WOOD_CUT"]);
  order("stock");
  chain("stock", "HB", ["FOAM", "PACKING"]);
  card("stock", "FOAM", 1, { id: "stock-foam-2", wipKey: "HB2" }); // same step number twice
  card("stock", "FIBRE", 1, { id: "stock-nokey", wipKey: null });
  // Finished lately, finished long ago, cancelled, and another company.
  order("done10", { status: "COMPLETED", completedDate: daysAgo(10) });
  order("done60", { status: "COMPLETED", completedDate: daysAgo(60) });
  order("gone", { status: "CANCELLED" });
  order("other", { orgId: "elsewhere" });
  for (const id of ["done10", "done60", "gone"]) chain(id, "HB", DEPTS, { status: "COMPLETED", completedDate: daysAgo(10), dueDate: null });
  chain("other", "HB", DEPTS, { orgId: "elsewhere" });
  for (const id of ["bed-FAB_SEW-HB", "done10-PACKING-HB", "sofaA-PACKING-FG"]) add("piece_pics", { id: `pp-${id}`, orgId: "hookka", jobCardId: id, pic1Id: "w1" });
  return db;
}

const FILTERS = {
  "open orders": {},
  "finished orders too": { all: true },
  "one category": { cat: "SOFA" },
  "a due window": { from: "2026-12-19", to: "2026-12-21" },
  "a status": { statuses: ["IN_PROGRESS"] },
  "ticked orders": { scope: ["SO-2", "stock"] },
  "one customer": { cust: { clause: "salesOrderId IN (SELECT id FROM sales_orders WHERE customerId IN (?))", binds: ["c2"] } },
};
const argsFor = (db, dept, f) =>
  [db, "hookka", f.statuses ?? null, true, false, true, dept, f.from ?? null, f.to ?? null, f.cat ?? null, !f.all, f.scope ?? null, f.cust ?? null];
const byId = (orders) =>
  JSON.parse(JSON.stringify(orders.map((o) => ({ ...o, jobCards: [...o.jobCards].sort((a, b) => (a.id < b.id ? -1 : 1)) }))));
const cardReads = (log) => log.filter((q) => /^SELECT id, productionOrderId, .* FROM job_cards/.test(q.sql));

sqlTest("every department and filter names the same orders and cards as the department rule", async () => {
  const db = world();
  for (const dept of DEPTS) {
    for (const [name, f] of Object.entries(FILTERS)) {
      const list = await fetchFilteredPOs(...argsFor(db, dept, f));
      await attachCustomerSO(db, list); // the route does this; the batches do it themselves
      const byRule = [];
      for await (const part of fetchMinimalPOBatches(...argsFor(db, dept, f))) byRule.push(...part);
      assert.ok(list.some((o) => o.jobCards.length > 0), `${dept}, ${name}: nothing to compare`);
      assert.deepEqual(byId(list), byId(byRule), `${dept}, ${name}`);
    }
  }
});

sqlTest("no card is read that is not shown", async () => {
  const db = world();
  for (const dept of DEPTS) {
    db.log.length = 0;
    const list = await fetchFilteredPOs(...argsFor(db, dept, {}));
    const read = cardReads(db.log).reduce((sum, q) => sum + q.rows, 0);
    assert.equal(read, list.reduce((sum, o) => sum + o.jobCards.length, 0), dept);
  }
});

nodeTest("cards are asked for by order, 500 orders at a time; the archive list keeps the department rule", async () => {
  const run = async (dept, includeArchive) => {
    const ran = [];
    const stmt = (sql, binds = []) => ({
      bind: (...b) => stmt(sql, b),
      all: async () => {
        assert.equal((sql.match(/\?/g) ?? []).length, binds.length, sql);
        if (/^SELECT id, productionOrderId, .* FROM .*jc WHERE/s.test(sql)) ran.push({ sql, binds });
        const orders = /^SELECT \* FROM (production_orders|\(SELECT \*, '' AS "archivedAt" FROM production_orders[^)]*\)) WHERE/.test(sql);
        return { results: orders ? Array.from({ length: 501 }, (_, i) => ({ id: `po-${i}`, status: "IN_PROGRESS", quantity: 1 })) : [] };
      },
      first: async () => null,
    });
    const out = await fetchFilteredPOs({ prepare: (sql) => stmt(sql) }, "hookka", null, true, includeArchive, true, dept, null, null, null, true);
    assert.equal(out.length, 501);
    return ran;
  };
  for (const dept of ["PACKING", "FAB_CUT"]) {
    const cards = await run(dept, false);
    // The streamed batches of HK-0225 (25 Dec) ask the department rule WITH the
    // batch's order ids, so the read is bounded by the orders shown — the harm
    // BUG-2026-12-25-945 guarded against (cards of every order ever made) cannot
    // return. What stays pinned: 500 orders a batch, by order id.
    assert.deepEqual(cards.map((q) => q.binds.filter((x) => String(x).startsWith("po-")).length), [500, 1], dept);
    for (const q of cards) assert.match(q.sql, /productionOrderId IN \(/, "bounded by the listed orders");
  }
});
