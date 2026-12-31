// Owner 25 Dec: a month before the current one is computed once, then read. A
// write to a source table (a backdated edit, a delete) drops the stored copy.
import { test } from "node:test";
import assert from "node:assert/strict";

const { closedMonthReport, isClosedPeriod } = await import("../src/api/lib/closed-month.ts");

// Stored rows by cache_key; `max` and `count` are the source tables' signature.
function makeDb() {
  const db = {
    rows: new Map(),
    max: "2026-01-01T00:00:00.000Z",
    count: 10,
    deptQueries: 0,
    prepare(sql) {
      let binds = [];
      if (/per_po_dept/.test(sql)) db.deptQueries++;
      return {
        bind(...b) {
          binds = b;
          return this;
        },
        async first() {
          return sql.includes("FROM closed_month_reports") ? (db.rows.get(binds[1]) ?? null) : null;
        },
        async all() {
          if (sql.includes("FROM closed_month_reports")) {
            const row = db.rows.get(binds[1]);
            return { results: row ? [row] : [] };
          }
          if (sql.includes("information_schema")) {
            return { results: [{ tableName: "job_cards", columnName: "updated_at" }] };
          }
          if (sql.includes("AS t")) return { results: [{ t: db.max, n: db.count }] };
          return { results: [] };
        },
        async run() {
          if (sql.includes("INSERT INTO closed_month_reports")) {
            const [, cacheKey, data, builtFrom, builtAt, sourceRows] = binds;
            db.rows.set(cacheKey, { data, builtFrom, builtAt, sourceRows });
          }
          return {};
        },
      };
    },
    batch: async (stmts) => Promise.all(stmts.map((s) => s.all())),
    exec: async () => {},
  };
  return db;
}

function reader(db, period) {
  let builds = 0;
  return () =>
    closedMonthReport(
      db,
      "org1",
      { report: "r", period, params: { version: "v1" }, sourceTables: ["job_cards"], todayYmd: "2026-12-25" },
      async () => ({ build: ++builds }),
    );
}

test("only a period that ended before this month is closed", () => {
  for (const p of ["2026-11", "2026-Q3", "2025"]) assert.equal(isClosedPeriod(p, "2026-12-25"), true, p);
  for (const p of ["2026-12", "2027-01", "2026-Q4", "2026", "all"]) assert.equal(isClosedPeriod(p, "2026-12-25"), false, p);
});

test("a closed month is computed once, then read", async () => {
  const read = reader(makeDb(), "2026-11");
  assert.deepEqual(await read(), { build: 1 });
  assert.deepEqual(await read(), { build: 1 });
});

test("a write dated into a stored month drops the copy before the next answer", async () => {
  const db = makeDb();
  const read = reader(db, "2026-11");
  await read();
  db.max = new Date(Date.now() + 60_000).toISOString();
  assert.deepEqual(await read(), { build: 2 });
  db.count--; // a delete raises no timestamp
  assert.deepEqual(await read(), { build: 3 });
  assert.deepEqual(await read(), { build: 3 });
});

test("a copy more than a day old is rebuilt", async () => {
  const db = makeDb();
  const read = reader(db, "2026-11");
  await read();
  for (const row of db.rows.values()) row.builtAt = new Date(Date.now() - 90_000_000).toISOString();
  assert.deepEqual(await read(), { build: 2 });
});

test("the running month is live and nothing is stored", async () => {
  const db = makeDb();
  const read = reader(db, "2026-12");
  await read();
  assert.deepEqual(await read(), { build: 2 });
  assert.equal(db.rows.size, 0);
});

// Plain reads are answered from a 60 s cache that a write does not clear; reads
// inside a batch are not (what Hyperdrive does).
test("a copy is never built from a read cached before the write", async () => {
  const db = makeDb();
  const kept = new Map();
  let value = "old";
  const prepare = db.prepare;
  db.prepare = (sql) => {
    if (sql !== "SELECT v FROM src") return prepare(sql);
    const stmt = {
      bind: () => stmt,
      fresh: async () => ({ results: [{ v: value }] }),
      async first() {
        if (!kept.has(sql)) kept.set(sql, value);
        return { v: kept.get(sql) };
      },
    };
    return stmt;
  };
  db.batch = async (stmts) => Promise.all(stmts.map((s) => (s.fresh ?? s.all)()));
  const source = (d = db) => d.prepare("SELECT v FROM src").first();
  await source(); // e.g. the running month asked the same query
  value = "new";
  db.max = new Date().toISOString();
  const read = () =>
    closedMonthReport(
      db,
      "org1",
      { report: "r", period: "2026-11", params: {}, sourceTables: ["job_cards"], todayYmd: "2026-12-25" },
      source,
    );
  assert.deepEqual(await read(), { v: "new" });
  assert.deepEqual(await read(), { v: "new" });
});

test("department revenue of a closed month is not recomputed once the short cache is gone", async () => {
  const { warmRevenueSplit } = await import("../src/api/routes/dashboard-overview.ts");
  const db = makeDb();
  // No KV: every request reaches the stored copy.
  const c = { var: { DB: db }, env: {} };
  const first = await warmRevenueSplit(c, "org1", "2020-03");
  const built = db.deptQueries;
  assert.ok(built > 0);
  assert.deepEqual(await warmRevenueSplit(c, "org1", "2020-03"), first);
  assert.equal(db.deptQueries, built, "read from the stored copy");
  db.max = new Date(Date.now() + 60_000).toISOString();
  await warmRevenueSplit(c, "org1", "2020-03");
  assert.ok(db.deptQueries > built, "a backdated write rebuilds it");
});

// The revenue cards: a closed period is answered with the kept copy and checked behind it.
function withKv(db) {
  const store = new Map();
  const pending = [];
  const c = {
    var: { DB: db },
    env: { SESSION_CACHE: { get: async (k) => (store.has(k) ? JSON.parse(store.get(k)) : null), put: async (k, v) => void store.set(k, v), delete: async () => {} } },
    executionCtx: { waitUntil: (p) => void pending.push(p) },
  };
  const settle = async () => { while (pending.length) await Promise.all(pending.splice(0)); };
  // Past its soft expiry, as a minute later.
  const expire = () => { for (const [k, raw] of store) store.set(k, JSON.stringify({ ...JSON.parse(raw), soft: 0 })); };
  return { c, settle, expire };
}

test("a closed period past its short expiry answers without waiting, and the next opening has a correction", async () => {
  const { warmRevenueSplit } = await import("../src/api/routes/dashboard-overview.ts");
  const db = makeDb();
  let held = null;
  const prepare = db.prepare;
  db.prepare = (sql) => {
    const stmt = prepare(sql);
    if (!/per_po_dept/.test(sql)) return stmt;
    const all = stmt.all;
    stmt.all = async function () { if (held) await held; return all.call(this); };
    return stmt;
  };
  const { c, settle, expire } = withKv(db);
  const first = await warmRevenueSplit(c, "org1", "2020-04");
  await settle();
  const built = db.deptQueries;

  db.max = new Date(Date.now() + 60_000).toISOString(); // a backdated correction
  expire();
  let let_go;
  held = new Promise((r) => { let_go = r; });
  // The rebuild cannot finish, so an answer here did not wait for it.
  assert.deepEqual(await warmRevenueSplit(c, "org1", "2020-04"), first);
  let_go();
  await settle();
  assert.ok(db.deptQueries > built, "rebuilt behind the answer");
  const rebuilt = db.deptQueries;
  await warmRevenueSplit(c, "org1", "2020-04");
  assert.equal(db.deptQueries, rebuilt, "the next opening reads the renewed copy");
});

test("a reader who knows of a save still waits for the check", async () => {
  const { warmRevenueSplit } = await import("../src/api/routes/dashboard-overview.ts");
  const db = makeDb();
  const { c, settle } = withKv(db);
  await warmRevenueSplit(c, "org1", "2020-05");
  await settle();
  const built = db.deptQueries;
  db.max = new Date(Date.now() + 60_000).toISOString();
  await warmRevenueSplit(c, "org1", "2020-05", { notBefore: Date.now() + 1 });
  assert.ok(db.deptQueries > built);
});
