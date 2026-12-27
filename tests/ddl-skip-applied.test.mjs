// ---------------------------------------------------------------------------
// ddl-skip-applied.test.mjs — a column that already exists costs no ALTER TABLE
// (BUG-2026-12-24-861).
//
// Postgres takes ACCESS EXCLUSIVE for every ALTER TABLE, even one that changes
// nothing: it queues behind running reads and every later query on the table
// queues behind it. Two hand-rolled memos on the dashboard read path sent one
// per cold request. The adapter now skips a single ADD COLUMN IF NOT EXISTS
// sent through run() when the column exists, a CREATE INDEX IF NOT EXISTS when
// the index does, and a DROP CONSTRAINT IF EXISTS when there is none to drop
// (BUG-2026-12-27-173843); batch()/.all()/.first()/.raw() and multi-action
// ALTERs are not covered. On real Postgres: tests/pg/no-table-locks.test.mjs.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { SupabaseAdapter } from "../src/api/lib/supabase-compat.ts";

/** A D1-shaped db whose catalog has `table.column`; records every statement run. */
function fakeDb(table, column) {
  const ran = [];
  const all = async (sql) => ({
    results: /information_schema\.columns/.test(sql) ? [{ t: table, c: column, d: "text" }] : [],
  });
  return {
    ran,
    prepare(sql) {
      return {
        bind: () => ({ all: () => all(sql), run: async () => { ran.push(sql); } }),
        all: () => all(sql),
        run: async () => { ran.push(sql); },
      };
    },
  };
}

const alters = (list) => list.filter((s) => /^\s*ALTER/i.test(s));

// A query string gives each case its own module instance, so its own memo.
let fresh = 0;
const load = (file) => import(`../src/api/lib/${file}?case=${++fresh}`);

for (const site of [
  { file: "production-order-line.ts", fn: "ensureProductionOrderSourceLine", table: "production_orders", column: "source_line_no" },
  { file: "invoice-po-link.ts", fn: "ensureInvoicePoLinkColumn", table: "invoice_items", column: "production_order_id" },
]) {
  test(`${site.fn}: column already there sends no ALTER`, async () => {
    const mod = await load(site.file);
    const db = fakeDb(site.table, site.column);
    await mod[site.fn](db);
    assert.deepEqual(alters(db.ran), []);
  });

  test(`${site.fn}: column missing sends exactly one ALTER, once per isolate`, async () => {
    const mod = await load(site.file);
    const db = fakeDb(site.table, "some_other_column");
    await mod[site.fn](db);
    await mod[site.fn](db);
    assert.equal(alters(db.ran).length, 1);
    assert.match(alters(db.ran)[0], new RegExp(`ALTER TABLE ${site.table} ADD COLUMN IF NOT EXISTS ${site.column}\\b`));
  });
}

test("ensureWorkerPerfIndices: indexes already there send no CREATE INDEX", async () => {
  const { ensureWorkerPerfIndices } = await load("worker-perf.ts");
  const ran = [];
  const all = async (sql) => ({
    results: /pg_indexes/.test(sql) ? [{ i: "idx_job_cards_completed_date" }, { i: "idx_attendance_employee_date" }, { i: "idx_piece_pics_pic1" }, { i: "idx_piece_pics_pic2" }, { i: "idx_job_cards_completed_day" }] : [],
  });
  await ensureWorkerPerfIndices({
    prepare: (sql) => ({ bind: () => ({ all: () => all(sql) }), all: () => all(sql), run: async () => { ran.push(sql); } }),
  });
  assert.deepEqual(ran, []);
});

const failingDb = () => ({
  prepare: () => ({
    bind: () => ({ all: async () => { throw new Error("catalog down"); }, run: async () => { throw new Error("lock timeout"); } }),
    run: async () => { throw new Error("lock timeout"); },
  }),
});

test("ensureInvoicePoLinkColumn stays best-effort: a failed round does not throw", async () => {
  const { ensureInvoicePoLinkColumn } = await load("invoice-po-link.ts");
  await ensureInvoicePoLinkColumn(failingDb());
});

test("ensureProductionOrderPriceColumns never fails a read on a failed round", async () => {
  const { ensureProductionOrderPriceColumns } = await load("production-revenue.ts");
  await ensureProductionOrderPriceColumns(failingDb());
});

// --- the adapter: no caller can send a no-op ADD COLUMN ---------------------

/** The underlying postgres client: `columns` is what the catalog holds. */
function fakeSql(columns) {
  const sent = [];
  return {
    sent,
    unsafe: async (query, params) => {
      sent.push(query);
      if (/information_schema\.columns/.test(query)) {
        return columns.includes(`${params[0]}.${params[1]}`) ? [{ exists: 1 }] : [];
      }
      return Object.assign([], { count: 7 });
    },
  };
}

const ADD_SOURCE_LINE = "ALTER TABLE production_orders ADD COLUMN IF NOT EXISTS source_line_no INTEGER";

test("adapter: ADD COLUMN IF NOT EXISTS for an existing column is not sent", async () => {
  const sql = fakeSql(["production_orders.source_line_no"]);
  const db = new SupabaseAdapter(sql);
  const viaRun = await db.prepare(ADD_SOURCE_LINE).run();
  const viaBind = await db.prepare(ADD_SOURCE_LINE).bind().run();
  assert.deepEqual(alters(sql.sent), []);
  assert.equal(viaRun.success, true);
  assert.equal(viaRun.meta.changes, 0);
  assert.deepEqual(viaBind.results, []);
});

test("adapter: a quoted default or a (p,s) type is still one ADD COLUMN, so it is not sent", async () => {
  for (const stmt of [
    "ALTER TABLE t ADD COLUMN IF NOT EXISTS a TEXT NOT NULL DEFAULT 'CONFIRMED'",
    "ALTER TABLE t ADD COLUMN IF NOT EXISTS a NUMERIC(10,2) DEFAULT 0",
    "ALTER TABLE t ADD COLUMN IF NOT EXISTS a TEXT DEFAULT 'a,b'",
    "ALTER TABLE t ADD COLUMN IF NOT EXISTS a TEXT DEFAULT 'it''s, fine';",
  ]) {
    const sql = fakeSql(["t.a"]);
    await new SupabaseAdapter(sql).prepare(stmt).run();
    assert.deepEqual(alters(sql.sent), [], stmt);
  }
});

test("adapter: a camelCase column is looked up under the name Postgres stores", async () => {
  const sql = fakeSql(["sales_orders.customer_id"]);
  await new SupabaseAdapter(sql).prepare("ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS customerId TEXT").run();
  assert.deepEqual(alters(sql.sent), []);
});

test("adapter: a missing column still gets its ALTER, unchanged", async () => {
  const sql = fakeSql([]);
  const res = await new SupabaseAdapter(sql).prepare(ADD_SOURCE_LINE).run();
  assert.deepEqual(alters(sql.sent), [ADD_SOURCE_LINE]);
  assert.equal(res.meta.changes, 7);
});

test("adapter: a failed catalog read sends the ALTER as before", async () => {
  const sent = [];
  const db = new SupabaseAdapter({
    unsafe: async (query) => {
      if (/information_schema/.test(query)) throw new Error("catalog down");
      sent.push(query);
      return [];
    },
  });
  await db.prepare(ADD_SOURCE_LINE).run();
  assert.deepEqual(sent, [ADD_SOURCE_LINE]);
});

test("adapter: anything but one plain ADD COLUMN IF NOT EXISTS runs untouched, with no catalog read", async () => {
  for (const stmt of [
    "ALTER TABLE t ADD COLUMN a TEXT",
    "ALTER TABLE t ADD COLUMN IF NOT EXISTS a TEXT, ADD COLUMN IF NOT EXISTS c TEXT",
    "ALTER TABLE t ADD COLUMN IF NOT EXISTS a TEXT, ADD COLUMN IF NOT EXISTS c TEXT DEFAULT 'x'",
    "ALTER TABLE t ADD COLUMN IF NOT EXISTS a TEXT DEFAULT 'x', ALTER COLUMN b SET DEFAULT 'y'",
    "ALTER TABLE t ADD COLUMN IF NOT EXISTS a TEXT DEFAULT $$it's$$, ADD COLUMN IF NOT EXISTS c TEXT DEFAULT 'x', ADD COLUMN IF NOT EXISTS d TEXT DEFAULT $$y'$$",
    "ALTER TABLE t ADD COLUMN IF NOT EXISTS a TEXT -- it's\n, ADD COLUMN IF NOT EXISTS c TEXT DEFAULT 'x'",
    "ALTER TABLE t ADD COLUMN IF NOT EXISTS a TEXT; DROP TABLE t",
    "ALTER TABLE t DROP COLUMN IF EXISTS a",
    "CREATE INDEX i ON t (a)",
    "ALTER TABLE t DROP CONSTRAINT IF EXISTS a, ADD CONSTRAINT a CHECK (a > 0)",
    "UPDATE t SET a = 'ADD COLUMN IF NOT EXISTS a' WHERE b = 1",
  ]) {
    const sql = fakeSql(["t.a", "t.b"]);
    const res = await new SupabaseAdapter(sql).prepare(stmt).run();
    assert.equal(sql.sent.length, 1, stmt);
    assert.doesNotMatch(sql.sent[0], /information_schema/, stmt);
    assert.equal(res.meta.changes, 7, stmt);
  }
});

test("a CHECK that already lists the same values is not dropped and made again", async () => {
  const { statementsStillNeeded } = await import("../src/api/lib/self-apply.ts");
  const stmts = [
    "ALTER TABLE t DROP CONSTRAINT IF EXISTS t_status_check",
    "ALTER TABLE t DROP CONSTRAINT IF EXISTS t_status_chk",
    "ALTER TABLE t ADD CONSTRAINT t_status_chk CHECK (status IN ('NEW','DONE'))",
  ];
  const cat = (constraints) => ({ tables: new Set(["t"]), columns: new Map(), indexes: new Set(), constraints: new Map(Object.entries(constraints)) });
  const same = "CHECK ((status = ANY (ARRAY['DONE'::text, 'NEW'::text])))";
  assert.deepEqual(statementsStillNeeded(stmts, cat({ "t.t_status_chk": same })), []);
  // One value short: dropped and made again.
  assert.deepEqual(statementsStillNeeded(stmts, cat({ "t.t_status_chk": "CHECK ((status = ANY (ARRAY['NEW'::text])))" })), stmts.slice(1));
  // An older one under another name still goes, the right one stays.
  assert.deepEqual(statementsStillNeeded(stmts, cat({ "t.t_status_chk": same, "t.t_status_check": same })), stmts.slice(0, 1));
  assert.deepEqual(statementsStillNeeded(stmts, cat({})), stmts.slice(2));
  // Constraints not read: everything runs, as before.
  assert.deepEqual(statementsStillNeeded(stmts, { tables: new Set(["t"]), columns: new Map(), indexes: new Set() }), stmts);
});
