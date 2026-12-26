// ---------------------------------------------------------------------------
// monthly-number.test.mjs — document numbers past the 999th of a month.
//
// Every generator took the highest number in text order, where -1000 sorts
// below -999, so the 1,001st document of a month was handed 1000 again. The
// journal and the service documents counted rows, so deleting one handed out a
// number already in use. All of them now ask lib/monthly-number.ts.
//
// The real generators run against SQLite. Made-up numbers.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Hono } from "hono";
import { needsSqlite, sqliteD1 } from "./_sqlite-d1.mjs";

try { register("tsx/esm", pathToFileURL("./")); } catch { /* native type-stripping */ }
register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const load = (p) => import(pathToFileURL(resolve(process.cwd(), `src/api/${p}`)).href);

const { nextMonthlyNumber, saveWithNumber } = await load("lib/monthly-number.ts");
const { mytYymm } = await import(pathToFileURL(resolve(process.cwd(), "src/lib/doc-number.ts")).href);
const { translateSql } = await load("lib/supabase-compat.ts");
const svc = await load("lib/doc-number-service.ts");
const now = new Date();
const ym = mytYymm(now);
const month = `20${ym.slice(0, 2)}-${ym.slice(2)}`;
const org = "org-test";
const self = (key) => (db) => svc.nextSelfNumber(db, key);

// [prefix, table, column, the real generator, digits]
const GENERATORS = [
  ["DO", "delivery_orders", "doNo", (await load("routes/delivery-orders/_helpers.ts")).genNextDoNo],
  ["PO", "purchase_orders", "poNo", (await load("routes/purchase-orders.ts")).nextPoNoCandidate],
  ["GRN", "grns", "grnNumber", (await load("routes/grn.ts")).generateGrnNumber],
  ["ADJ", "stock_adjustments", "adjNo", (await load("routes/stock-adjustments.ts")).nextAdjNo],
  ["PL", "packing_lists", "packing_no", async (db) => (await load("routes/packing-lists.ts")).genNextPackingNo(db, org)],
  ["CPL", "cn_packing_lists", "packing_no", async (db) => (await load("lib/packing-list-shared.ts")).genNextPackingNo(db, "cn_packing_lists", "CPL", org)],
  ["CGN", "consignment_notes", "noteNumber", async (db) => (await load("lib/consignment-note-shared.ts")).nextConsignmentNoteNumber(db, now)],
  ["CO", "consignment_orders", "companyCOId", async (db) => (await load("routes/consignment-orders.ts")).nextCompanyCOId(db, now)],
  ["DR", "delivery_returns", "return_no", (await load("lib/delivery-return-create.ts")).nextReturnNo],
  ["PR", "purchase_returns", "return_no", (await load("lib/purchase-return-create.ts")).nextPurchaseReturnNo],
  ["SDN", "supplier_debit_notes", "note_number", (await load("lib/purchase-return-create.ts")).nextSupplierDnNo],
  ["WP", "worker_penalties", "penalty_no", async (db) => (await load("routes/worker-penalties.ts")).nextPenaltyNo({ var: { DB: db } })],
  ["SOH", "sales_orders", "companySOId", (await load("routes/production-orders/_helpers.ts")).nextSOHNumber],
  ["SO", "sales_orders", "companySOId", async (db) => (await load("lib/intercompany-mirror-create.ts")).nextMirrorCompanySOId(db, `${month}-05`)],
  ["PS", "payslips", "id", async (db) => (await load("routes/payslips.ts")).nextPayslipId(db, month)],
  ["SC", "service_cases", "caseNo", async (db) => (await load("routes/service-cases.ts")).nextCaseNo(db, now)],
  ["SVC", "service_orders", "serviceOrderNo", async (db) => (await load("routes/service-orders.ts")).nextServiceOrderNo(db, now)],
  ["QC", "qc_inspections", "inspectionNo", (await load("routes/qc-inspections.ts")).getNextQCNo],
  ["INV", "invoices", "invoiceNo", self("INV")],
  ["CN", "credit_notes", "noteNumber", self("CN")],
  ["DN", "debit_notes", "noteNumber", self("DN")],
  ["PI", "purchase_invoices", "piNo", self("PI")],
  ["PCN", "purchase_credit_notes", "noteNumber", self("PCN")],
  ["JE", "journal_entries", "entryNo", self("JE"), 4],
];

for (const [prefix, table, column, next, digits = 3] of GENERATORS) {
  test(`${prefix}: 998, 999, 1000 are followed by 999, 1000, 1001`, needsSqlite, async () => {
    const { DB, insert } = sqliteD1(`CREATE TABLE ${table} (${column} TEXT, org_id TEXT); CREATE TABLE kv_config (key TEXT, value TEXT)`);
    const no = (n) => `${prefix}-${ym}-${String(n).padStart(digits, "0")}`;
    assert.equal(await next(DB), no(1), "an empty month starts at 1");
    // Another month's higher number and a renamed row are not in the run.
    insert(table, { [column]: `${prefix}-0001-5000`, org_id: org });
    for (const n of [998, 999, 1000]) {
      insert(table, { [column]: no(n), org_id: org });
      assert.equal(await next(DB), no(n + 1));
    }
    insert(table, { [column]: `${no(1001)}-V1`, org_id: org });
    assert.equal(await next(DB), no(1001));
  });
}

test("a cancelled invoice renamed -V1 does not pull the run back", needsSqlite, async () => {
  const { DB } = sqliteD1("CREATE TABLE invoices (invoiceNo TEXT)", {
    invoices: ["005-V1", "005", "006", "007"].map((t) => ({ invoiceNo: `INV-2612-${t}` })),
  });
  assert.equal(await nextMonthlyNumber(DB, { table: "invoices", column: "invoiceNo" }, "INV-2612-"), "INV-2612-008");
});

test("numbers compare as numbers whatever their padding", needsSqlite, async () => {
  const { DB } = sqliteD1("CREATE TABLE t (no TEXT)", { t: ["X-00007", "X-012", "X-", "X-9A"].map((no) => ({ no })) });
  assert.equal(await nextMonthlyNumber(DB, { table: "t", column: "no" }, "X-"), "X-013");
});

test("packing lists number per organisation", needsSqlite, async () => {
  const { DB } = sqliteD1("CREATE TABLE packing_lists (packing_no TEXT, org_id TEXT)", {
    packing_lists: [{ packing_no: "PL-2612-002", org_id: "a" }, { packing_no: "PL-2612-040", org_id: "b" }],
  });
  const series = { table: "packing_lists", column: "packing_no" };
  assert.equal(await nextMonthlyNumber(DB, series, "PL-2612-", { scope: { column: "org_id", value: "a" } }), "PL-2612-003");
});

test("service cases continue from the highest of SC and the older CASE prefix", needsSqlite, async () => {
  const { nextCaseNo } = await load("routes/service-cases.ts");
  const { DB, insert, sqlite } = sqliteD1("CREATE TABLE service_cases (caseNo TEXT)");
  insert("service_cases", { caseNo: `SC-${ym}-003` });
  insert("service_cases", { caseNo: `CASE-${ym}-011` });
  assert.equal(await nextCaseNo(DB, now), `SC-${ym}-012`);
  insert("service_cases", { caseNo: `SC-${ym}-012` });
  sqlite.exec(`DELETE FROM service_cases WHERE caseNo = 'SC-${ym}-003'`);
  assert.equal(await nextCaseNo(DB, now), `SC-${ym}-013`, "a deleted case does not move the run back");
});

test("the number is read inside a transaction, which the connection cache never answers", needsSqlite, async () => {
  const { DB } = sqliteD1("CREATE TABLE sales_orders (companySOId TEXT)");
  const batched = [];
  const spy = { ...DB, batch: (list) => { batched.push(...list.map((s) => s.sql)); return DB.batch(list); } };
  await nextMonthlyNumber(spy, { table: "sales_orders", column: "companySOId" }, "SOH-2612-");
  assert.equal(batched.length, 1);
  // The Postgres spelling: renamed column, numbered placeholder, literals untouched.
  const pg = translateSql(batched[0]);
  assert.match(pg, /^SELECT company_so_id FROM sales_orders WHERE company_so_id LIKE \$1 AND LTRIM\(SUBSTR\(company_so_id, 10\), '0123456789'\) = ''/);
});

// ---------------------------------------------------------------------------
// Two saves in the same moment
// ---------------------------------------------------------------------------

test("a number taken meanwhile: read the next one and save once more", async () => {
  const tried = [];
  const out = await saveWithNumber("X-001", async () => "X-002", async (no) => {
    tried.push(no);
    if (no === "X-001") throw new Error('duplicate key value violates unique constraint "ux_x"');
    return "saved";
  });
  assert.deepEqual(out, { no: "X-002", saved: "saved" });
  assert.deepEqual(tried, ["X-001", "X-002"]);
});

test("when the save that took the number did the same job, nothing is saved again", async () => {
  const dup = new Error("duplicate key value violates unique constraint");
  let saves = 0;
  await assert.rejects(saveWithNumber("X-1", async () => "X-2", async () => { saves++; throw dup; }, async () => true), dup);
  assert.equal(saves, 1);
});

test("only once, and never for another error or a typed number", async () => {
  const dup = new Error("duplicate key value violates unique constraint");
  let saves = 0;
  let n = 1;
  await assert.rejects(saveWithNumber("X-1", async () => `X-${++n}`, async () => { saves++; throw dup; }), dup);
  assert.equal(saves, 2, "one retry");
  saves = 0;
  await assert.rejects(saveWithNumber("TYPED", async () => "TYPED", async () => { saves++; throw dup; }), dup);
  assert.equal(saves, 1, "the number the person typed is not swapped for another");
  saves = 0;
  await assert.rejects(saveWithNumber("X-1", async () => "X-2", async () => { saves++; throw new Error("too long"); }), /too long/);
  assert.equal(saves, 1);
});

// ---------------------------------------------------------------------------
// The journal, through its route
// ---------------------------------------------------------------------------

const accounting = (await load("routes/accounting.ts")).default;
function journalApp() {
  const db = sqliteD1(`
    CREATE TABLE kv_config (key TEXT, value TEXT);
    CREATE TABLE journal_entries (id TEXT PRIMARY KEY, entryNo TEXT UNIQUE, date TEXT, description TEXT, reference TEXT, status TEXT, createdBy TEXT, orgId TEXT);
    CREATE TABLE journal_lines (journalEntryId TEXT, lineOrder INTEGER, accountCode TEXT, accountName TEXT, debitSen INTEGER, creditSen INTEGER, description TEXT, orgId TEXT);
  `);
  const state = { DB: db.DB };
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", state.DB);
    c.set("orgId", "hookka");
    c.set("userRole", "SUPER_ADMIN");
    c.set("userId", "user-1");
    await next();
  });
  app.route("/api/accounting", accounting);
  const post = async (body) => {
    const res = await app.request("/api/accounting/journals", { method: "POST", headers: { "Content-Type": "application/json" }, body }, {});
    return { status: res.status, body: await res.json() };
  };
  return { ...db, state, post };
}
const JOURNAL = JSON.stringify({
  date: "2026-12-05",
  description: "Test entry",
  lines: [{ accountCode: "900-1", debitSen: 100 }, { accountCode: "900-2", creditSen: 100 }],
});

test("deleting a middle journal draft does not block the next journal", needsSqlite, async () => {
  const { post, sqlite, all } = journalApp();
  for (let i = 0; i < 3; i++) assert.equal((await post(JOURNAL)).status, 201);
  sqlite.exec(`DELETE FROM journal_entries WHERE entryNo = 'JE-${ym}-0002'`);
  const r = await post(JOURNAL);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.data.entryNo, `JE-${ym}-0004`);
  assert.deepEqual(all("SELECT entryNo FROM journal_entries ORDER BY entryNo").map((x) => x.entryNo), ["0001", "0003", "0004"].map((n) => `JE-${ym}-${n}`));
});

test("a journal whose number was taken in the same moment takes the next", needsSqlite, async () => {
  const { post, state, DB, insert } = journalApp();
  let raced = false;
  state.DB = {
    ...DB,
    prepare(sql) {
      if (!raced && /INSERT INTO journal_entries/.test(sql)) {
        raced = true;
        insert("journal_entries", { id: "je-other", entryNo: `JE-${ym}-0001` });
      }
      return DB.prepare(sql);
    },
  };
  const r = await post(JOURNAL);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.data.entryNo, `JE-${ym}-0002`);
});

test("a journal that cannot be saved says why; a broken request still says so", needsSqlite, async () => {
  const { post, sqlite } = journalApp();
  const broken = await post("{not json");
  assert.equal(broken.status, 400);
  assert.equal(broken.body.error, "Invalid request body");
  sqlite.exec("DROP TABLE journal_lines");
  const r = await post(JOURNAL);
  assert.equal(r.status, 500);
  assert.match(r.body.error, /^Failed to save the journal: .*journal_lines/);
});
