// ---------------------------------------------------------------------------
// bulk-patch-any-size.test.mjs — "Apply due date / completion / PIC" with any
// number of cards ticked, in one request.
//
// Runs the real routes on an in-memory SQLite built from migrations/, so any
// way of writing the save (row by row or grouped) is judged by what it stored.
// Not covered: Postgres-only SQL, Hyperdrive, KV throttling, real latency.
// ---------------------------------------------------------------------------
import nodeTest from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));

// node:sqlite is Node 22+; the deploy workflow pins 20, so every case skips there.
let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import("node:sqlite"));
} catch {
  /* older Node */
}
const test = (name, fn) =>
  nodeTest(name, DatabaseSync ? {} : { skip: "node:sqlite requires Node 22+ (this runtime is older)" }, fn);

const { Hono } = await import("hono");
const routes = (await import("../src/api/routes/production-orders.ts")).default;
const { registerEntityAudit } = await import("../src/api/lib/entity-audit-routes.ts");
const { savedJcIds } = await import("../src/lib/bulk-patch-result.ts");
const { SPARE_WIP_DDL } = await import("../src/api/lib/spare-wip-store.ts");
const { WORK_ORDER_DDL } = await import("../src/api/lib/work-order-tables.ts");
const { DEAD_STOCK_DDL } = await import("../src/api/lib/dead-stock-marks.ts");

const MANY = 386;
// 30 s browser timeout / 17 ms per statement (prod, 12 single-order reads, 2026-12-24)
// = 1,764 in a row on the one connection. Half of that leaves room for slow queries.
const MAX_TRIPS = 882;

// Running every migration takes about a second and the cases need some fifty databases:
// it is done once, and each case gets the finished tables and their starting rows.
let made = null;
function schemaDb() {
  made ??= finished(migratedDb());
  const sqlite = withFunctions(new DatabaseSync(":memory:"));
  sqlite.exec("PRAGMA foreign_keys = OFF; BEGIN");
  for (const sql of made.tables) sqlite.exec(sql);
  for (const { sql, rows } of made.rows) {
    const st = sqlite.prepare(sql);
    for (const r of rows) st.run(...r);
  }
  for (const sql of made.rest) sqlite.exec(sql);
  sqlite.exec("COMMIT");
  return sqlite;
}

function finished(db) {
  const parts = db.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'").all();
  const tables = parts.filter((x) => x.type === "table");
  const rows = tables.flatMap(({ name }) => {
    const found = db.prepare(`SELECT * FROM "${name}"`).all();
    if (found.length === 0) return [];
    const cols = Object.keys(found[0]);
    return [{ sql: `INSERT INTO "${name}" (${cols.map((c) => `"${c}"`)}) VALUES (${cols.map(() => "?")})`, rows: found.map((r) => cols.map((c) => r[c])) }];
  });
  db.close();
  return { tables: tables.map((x) => x.sql), rows, rest: parts.filter((x) => x.type !== "table").map((x) => x.sql) };
}

function withFunctions(sqlite) {
  // As on Postgres: NOW() is when the transaction began, clock_timestamp() is now.
  sqlite.function("NOW", () => sqlite.txBegan ?? new Date().toISOString());
  sqlite.function("clock_timestamp", () => new Date().toISOString());
  sqlite.function("GREATEST", (a, b) => Math.max(a, b));
  sqlite.function("to_timestamp", (seconds) => (seconds === null ? null : new Date(seconds * 1000).toISOString()));
  return sqlite;
}

function migratedDb() {
  const sqlite = withFunctions(new DatabaseSync(":memory:"));
  for (const f of readdirSync("migrations").filter((f) => f.endsWith(".sql")).sort()) {
    try {
      sqlite.exec(readFileSync(`migrations/${f}`, "utf8"));
    } catch {
      /* Postgres-only or out-of-order file; the columns a save needs are added below */
    }
  }
  sqlite.exec("PRAGMA foreign_keys = OFF");
  for (const col of ["completedAt TEXT", "distributedAt TEXT", "distributed_by TEXT", "updated_at TEXT", "orgId TEXT"]) {
    try {
      sqlite.exec(`ALTER TABLE job_cards ADD COLUMN ${col}`);
    } catch {
      /* already there */
    }
  }
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS production_orders_list_snapshot (org_id TEXT);
    CREATE TABLE IF NOT EXISTS wip_cascade_log (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT, org_id TEXT, job_card_id TEXT, from_status TEXT,
      to_status TEXT, source TEXT, applied_at TEXT DEFAULT CURRENT_TIMESTAMP, attempt INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS rm_consume_marks (
      id TEXT PRIMARY KEY, po_id TEXT, wip_key TEXT, dept_code TEXT, job_card_id TEXT, created_at TEXT,
      UNIQUE (po_id, wip_key, dept_code));
    CREATE TABLE IF NOT EXISTS component_bom_lines (
      id TEXT PRIMARY KEY, org_id TEXT, parent_code TEXT, parent_name TEXT, child_code TEXT,
      child_name TEXT, qty_per REAL, waste_pct REAL, created_at TEXT);
    CREATE TABLE IF NOT EXISTS co_status_changes (
      id TEXT PRIMARY KEY, co_id TEXT, from_status TEXT, to_status TEXT, changed_by TEXT, timestamp TEXT NOT NULL,
      notes TEXT, auto_actions TEXT, org_id TEXT NOT NULL DEFAULT 'hookka');
    CREATE TABLE IF NOT EXISTS labor_post_marks (job_card_id TEXT PRIMARY KEY, created_at TEXT);
    ALTER TABLE wip_items ADD COLUMN org_id TEXT NOT NULL DEFAULT 'hookka';
    ALTER TABLE consignment_items ADD COLUMN productionOrderId TEXT;
    CREATE UNIQUE INDEX uniq_wip_items_org_code ON wip_items (org_id, code);
  `);
  // Self-applied once per process, and every case has its own database.
  for (const ddl of [...SPARE_WIP_DDL, ...WORK_ORDER_DDL, ...DEAD_STOCK_DDL]) sqlite.exec(ddl);
  return sqlite;
}

// D1-shaped wrapper. trips = client/server round trips on Postgres:
// one per statement, plus BEGIN and COMMIT for a batch (supabase-compat.ts).
// Self-apply DDL and its catalog reads run once per isolate: skipped, uncounted.
function d1(sqlite) {
  const db = {
    trips: 0,
    /** What went wrong inside `allOrNothing`: Postgres then refuses the COMMIT. */
    failure: null,
    /** Every statement run, in order. */
    log: [],
    /** Test hook: called before each statement runs. */
    before: () => {},
    /** Set to a Map to answer a repeated plain SELECT from it, as Hyperdrive may. */
    cache: null,
    prepare(sql) {
      const setup = /^\s*(CREATE|ALTER)\b|information_schema|pg_indexes/i.test(sql);
      const isRead = /^\s*(SELECT|WITH)\b/i.test(sql);
      const exec = (args) => {
        if (setup) {
          try {
            if (/^\s*CREATE TABLE/i.test(sql)) sqlite.exec(sql);
          } catch {
            /* Postgres-only DDL; the table is made in schemaDb */
          }
          return { success: true, results: [], meta: { changes: 0 } };
        }
        if (sqlite.txBegan && db.failure) throw db.failure;
        db.trips++;
        try {
          db.before(sql);
          db.log.push(sql);
          // Row locks are Postgres only; SQLite has one writer at a time.
          const st = sqlite.prepare(sql.replace(/ FOR UPDATE$/, ""));
          if (isRead || /\bRETURNING\b/i.test(sql)) {
            const results = st.all(...args);
            return { success: true, results, meta: { changes: results.length } };
          }
          return { success: true, results: [], meta: { changes: Number(st.run(...args).changes) } };
        } catch (e) {
          db.failure ??= e;
          throw e;
        }
      };
      const read = (args) => {
        if (!db.cache || !isRead) return exec(args);
        const key = JSON.stringify([sql, args]);
        if (!db.cache.has(key)) db.cache.set(key, exec(args));
        return structuredClone(db.cache.get(key));
      };
      const bound = (args) => ({
        exec: () => exec(args),
        bind: (...a) => bound(a.map((v) => (v === undefined ? null : typeof v === "boolean" ? Number(v) : v))),
        all: async () => read(args),
        run: async () => exec(args),
        first: async () => read(args).results[0] ?? null,
      });
      return bound([]);
    },
    async batch(stmts) {
      db.trips += 2;
      sqlite.exec("SAVEPOINT b");
      try {
        const out = stmts.map((s) => s.exec());
        sqlite.exec("RELEASE b");
        return out;
      } catch (e) {
        sqlite.exec("ROLLBACK TO b; RELEASE b");
        throw e;
      }
    },
    async allOrNothing(fn) {
      db.trips += 2;
      db.failure = null;
      sqlite.txBegan = new Date().toISOString();
      sqlite.exec("SAVEPOINT t");
      try {
        const out = await fn(db);
        if (db.failure) throw db.failure;
        sqlite.exec("RELEASE t");
        return out;
      } catch (e) {
        sqlite.exec("ROLLBACK TO t; RELEASE t");
        throw e;
      } finally {
        db.failure = sqlite.txBegan = null;
      }
    },
  };
  return db;
}

function world(orders, cards, { audit = false } = {}) {
  const sqlite = schemaDb();
  const insert = (table, row) => {
    const k = Object.keys(row);
    sqlite.prepare(`INSERT INTO ${table} (${k}) VALUES (${k.map(() => "?")})`).run(...Object.values(row));
  };
  insert("workers", { id: "w1", empNo: "E1", name: "Demo Worker", status: "ACTIVE" });
  for (const o of orders) {
    insert("production_orders", { poNo: o.id, lineNo: 1, quantity: 1, status: "PENDING", orgId: "hookka", ...o });
  }
  for (const id of new Set(orders.map((o) => o.salesOrderId).filter(Boolean))) {
    insert("sales_orders", { id, customerId: "c1", customerName: "Demo", status: "IN_PRODUCTION", companySOId: id });
  }
  for (const id of new Set(orders.map((o) => o.consignmentOrderId).filter(Boolean))) {
    insert("consignment_orders", { id, customerId: "c1", customerName: "Demo", status: "IN_PRODUCTION", companyCOId: id });
  }
  for (const c of cards) {
    insert("job_cards", { sequence: 1, status: "WAITING", wipKey: "K", wipQty: 1, branchKey: "", ...c });
  }

  const db = d1(sqlite);
  const kvPuts = [];
  const kv = {
    get: async () => null,
    getWithMetadata: async () => ({ value: null, metadata: null }),
    put: async (k) => void kvPuts.push(k),
    delete: async () => {},
  };
  const pending = [];
  const ctx = { waitUntil: (p) => pending.push(p), passThroughOnException() {} };
  const env = { SESSION_CACHE: kv };
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("orgId", "hookka");
    c.set("userId", "u1");
    c.set("userRole", c.req.header("Cookie") ?? "SUPER_ADMIN");
    await next();
  });
  // As in worker.ts, ahead of the routes.
  if (audit) registerEntityAudit(app);
  app.route("/api/production-orders", routes);

  const send = async (method, path, body, role) => {
    const res = await app.request(
      `http://local.test/api/production-orders/${path}`,
      { method, headers: { Cookie: role }, body: JSON.stringify(body) },
      env,
      ctx,
    );
    await Promise.allSettled(pending);
    return { status: res.status, body: await res.json() };
  };

  return {
    db,
    sqlite,
    kvPuts,
    rows: (sql) => sqlite.prepare(sql).all().map((r) => ({ ...r })),
    /** The single-card save. */
    patch: (poId, body) => send("PATCH", poId, body, "SUPER_ADMIN"),
    loopbacks: 0,
    card: (id) => sqlite.prepare("SELECT * FROM job_cards WHERE id = ?").get(id),
    count: (sql) => sqlite.prepare(sql).get().n,
    async save(patches, role = "SUPER_ADMIN") {
      const realFetch = globalThis.fetch;
      globalThis.fetch = async (url, init) => {
        this.loopbacks++;
        return app.request(String(url), init, env, ctx);
      };
      try {
        return await send("POST", "bulk-patch", { patches }, role);
      } finally {
        globalThis.fetch = realFetch;
      }
    },
  };
}

// n production orders on their own sales orders, each with an open Fab Cut card
// (the one ticked) and an open Packing card, so completing Fab Cut leaves the order open.
const manyOrders = (n) => {
  const ids = Array.from({ length: n }, (_, i) => i);
  return world(
    ids.map((i) => ({ id: `po${i}`, salesOrderId: `so${i}` })),
    ids.flatMap((i) => [
      { id: `jc${i}`, productionOrderId: `po${i}`, departmentCode: "FAB_CUT", wipCode: `W${i}` },
      { id: `pk${i}`, productionOrderId: `po${i}`, departmentCode: "PACKING", sequence: 9, wipCode: `W${i}` },
    ]),
  );
};
const patchAll = (n, fields) => Array.from({ length: n }, (_, i) => ({ poId: `po${i}`, jobCardId: `jc${i}`, ...fields }));

const ACTIONS = {
  "due date": [{ dueDate: "2027-01-15" }, (c) => c.dueDate === "2027-01-15"],
  completion: [
    { completedDate: "2026-12-01", status: "COMPLETED" },
    (c) => c.completedDate === "2026-12-01" && c.status === "COMPLETED",
  ],
  PIC: [{ pic1Id: "w1" }, (c) => c.pic1Id === "w1" && c.pic1Name === "Demo Worker"],
};

for (const [name, [fields, stored]] of Object.entries(ACTIONS)) {
  test(`${name}: ${MANY} cards save in one request, each with its history row`, async () => {
    const w = manyOrders(MANY);
    const { status, body } = await w.save(patchAll(MANY, fields));
    assert.equal(status, 200, body.error);
    assert.equal(body.results.length, MANY);
    assert.deepEqual(body.results.filter((r) => !r.success), []);
    const missed = Array.from({ length: MANY }, (_, i) => `jc${i}`).filter((id) => !stored(w.card(id)));
    assert.deepEqual(missed, []);
    assert.equal(w.count("SELECT COUNT(DISTINCT jobCardId) n FROM job_card_events"), MANY);
    if (name === "completion") {
      assert.equal(w.count("SELECT COUNT(*) n FROM wip_items WHERE stockQty = 1"), MANY, "WIP stock posted once per card");
    }
  });

  test(`${name}: ${MANY} cards stay within ${MAX_TRIPS} database statements`, async () => {
    const w = manyOrders(MANY);
    const { status, body } = await w.save(patchAll(MANY, fields));
    assert.equal(status, 200, body.error);
    assert.ok(w.db.trips <= MAX_TRIPS, `${w.db.trips} statements`);
  });
}

test("no row goes out as its own HTTP request", async () => {
  const w = manyOrders(3);
  await w.save(patchAll(3, { dueDate: "2027-01-15" }));
  assert.equal(w.loopbacks, 0);
});

test("the list-cache version is written once per save, not once per row", async () => {
  const w = manyOrders(3);
  await w.save(patchAll(3, { dueDate: "2027-01-15" }));
  assert.equal(w.kvPuts.filter((k) => k === "pos:version:hookka").length, 1);
});

const twoSteps = () =>
  world(
    [{ id: "po" }],
    [
      { id: "cut", productionOrderId: "po", departmentCode: "WOOD_CUT", sequence: 1 },
      { id: "frame", productionOrderId: "po", departmentCode: "FRAMING", sequence: 2 },
    ],
  );
const done = (jobCardId) => ({ poId: "po", jobCardId, status: "COMPLETED", completedDate: "2026-12-01" });

test("a later step is refused while the earlier step is open", async () => {
  const w = twoSteps();
  const { body } = await w.save([done("frame")]);
  const [r] = body.results;
  assert.equal(r.success, false);
  assert.equal(r.code, "UPSTREAM_INCOMPLETE");
  assert.deepEqual(r.blockedBy.map((b) => b.id), ["cut"]);
  assert.equal(r.canSelfUnlock, true);
  assert.equal(w.card("frame").status, "WAITING");
});

test("earlier step then later step, same order, same save: both complete", async () => {
  const w = twoSteps();
  const { body } = await w.save([done("cut"), done("frame")]);
  assert.deepEqual(body.results.map((r) => r.success), [true, true]);
  assert.equal(w.card("frame").status, "COMPLETED");
});

test("one bad row fails alone, and results keep the request order", async () => {
  const w = world(
    [{ id: "a" }, { id: "held", status: "ON_HOLD" }, { id: "b" }],
    ["a", "held", "b"].map((id) => ({ id: `jc-${id}`, productionOrderId: id, departmentCode: "FAB_CUT" })),
  );
  const patch = (id) => ({ poId: id, jobCardId: `jc-${id}`, dueDate: "2027-01-15" });
  const { body } = await w.save([patch("a"), patch("held"), { ...patch("b"), jobCardId: "nope" }, patch("b")]);
  assert.deepEqual(body.results.map((r) => r.success), [true, false, false, true]);
  assert.equal(body.results[1].code, "PO_LOCKED");
  assert.equal(w.card("jc-held").dueDate, null);
  assert.equal(w.card("jc-b").dueDate, "2027-01-15");
});

test("a read-only user is refused and nothing is saved", async () => {
  const w = manyOrders(2);
  const { status } = await w.save(patchAll(2, { dueDate: "2027-01-15" }), "READ_ONLY");
  assert.equal(status, 403);
  assert.equal(w.card("jc0").dueDate, null);
});

const DONE = { status: "COMPLETED", completedDate: "2026-12-01" };
const cardWrites = (w) => w.db.log.filter((sql) => /^\s*UPDATE job_cards/.test(sql)).length;
const order = (i, more) => ({ id: `po${i}`, salesOrderId: `so${i}`, itemCategory: "BEDFRAME", ...more });
const each = (n, make) => Array.from({ length: n }, (_, i) => make(i));

test("completing cards that already have a PIC stamps every piece, with one insert", async () => {
  const w = world(
    each(30, (i) => order(i)),
    each(30, (i) => ({
      id: `jc${i}`, productionOrderId: `po${i}`, departmentCode: "FAB_CUT", wipCode: `W${i}`, wipQty: 2,
      pic1Id: "w1", pic1Name: "Demo Worker",
    })),
  );
  // One piece was scanned earlier by somebody else: that scan stays.
  w.sqlite.exec("INSERT INTO piece_pics (jobCardId, pieceNo, pic1Id, pic1Name) VALUES ('jc0', 1, 'w9', 'Scanner')");
  // One slot exists but nobody scanned it: it is filled, not duplicated.
  w.sqlite.exec("INSERT INTO piece_pics (jobCardId, pieceNo) VALUES ('jc1', 1)");
  const { body } = await w.save(patchAll(30, { completedDate: "2026-12-01" }));
  assert.deepEqual(body.results.filter((r) => !r.success), []);
  assert.equal(w.count("SELECT COUNT(*) n FROM piece_pics"), 60);
  assert.equal(w.count("SELECT COUNT(*) n FROM piece_pics WHERE pic1Id = 'w1' AND completedAt = '2026-12-01'"), 59);
  assert.equal(w.count("SELECT COUNT(*) n FROM piece_pics WHERE pic1Id = 'w9'"), 1);
  assert.equal(w.db.log.filter((sql) => /INSERT INTO piece_pics/.test(sql)).length, 1);
});

test("changing the PIC on completed cards moves their own piece stamps only", async () => {
  const w = world(
    each(3, (i) => order(i)),
    each(3, (i) => ({
      id: `jc${i}`, productionOrderId: `po${i}`, departmentCode: "FAB_CUT", wipCode: `W${i}`, ...DONE,
      pic1Id: "w8", pic1Name: "Old", pic2Id: "w7", pic2Name: "Helper",
    })),
  );
  for (const i of [0, 1, 2]) {
    w.sqlite.exec(`INSERT INTO piece_pics (jobCardId, pieceNo, pic1Id, pic1Name, pic2Id, pic2Name) VALUES
      ('jc${i}', 1, 'w8', 'Old', 'w7', 'Helper'), ('jc${i}', 2, 'w9', 'Scanner', NULL, NULL)`);
  }
  await w.save([
    { poId: "po0", jobCardId: "jc0", pic1Id: "w1" },
    { poId: "po1", jobCardId: "jc1", pic2Id: null },
  ]);
  assert.deepEqual(
    w.rows("SELECT jobCardId, pieceNo, pic1Id, pic1Name, pic2Id FROM piece_pics ORDER BY jobCardId, pieceNo"),
    [
      { jobCardId: "jc0", pieceNo: 1, pic1Id: "w1", pic1Name: "Demo Worker", pic2Id: "w7" },
      { jobCardId: "jc0", pieceNo: 2, pic1Id: "w9", pic1Name: "Scanner", pic2Id: null },
      { jobCardId: "jc1", pieceNo: 1, pic1Id: "w8", pic1Name: "Old", pic2Id: null },
      { jobCardId: "jc1", pieceNo: 2, pic1Id: "w9", pic1Name: "Scanner", pic2Id: null },
      { jobCardId: "jc2", pieceNo: 1, pic1Id: "w8", pic1Name: "Old", pic2Id: "w7" },
      { jobCardId: "jc2", pieceNo: 2, pic1Id: "w9", pic1Name: "Scanner", pic2Id: null },
    ],
  );
});

test("clearing the PIC on open cards frees their piece slots", async () => {
  const w = world([order(0)], [
    { id: "jc0", productionOrderId: "po0", departmentCode: "FAB_CUT", pic1Id: "w8", pic1Name: "Old" },
  ]);
  w.sqlite.exec("INSERT INTO piece_pics (jobCardId, pieceNo, pic1Id, pic1Name) VALUES ('jc0', 1, 'w8', 'Old')");
  await w.save([{ poId: "po0", jobCardId: "jc0", pic1Id: null }]);
  assert.deepEqual(w.rows("SELECT pic1Id, pic1Name FROM piece_pics"), [{ pic1Id: null, pic1Name: null }]);
  assert.equal(w.card("jc0").pic1Id, null);
});

test("two patches for one card apply in the order they were sent", async () => {
  const w = manyOrders(2);
  await w.save([
    { poId: "po0", jobCardId: "jc0", dueDate: "2027-01-15" },
    { poId: "po0", jobCardId: "jc0", dueDate: "2027-02-20" },
  ]);
  assert.equal(w.card("jc0").dueDate, "2027-02-20");
});

test("386 due dates on 250 orders are one card write", async () => {
  const w = world(
    each(250, (i) => order(i)),
    each(MANY, (i) => ({ id: `jc${i}`, productionOrderId: `po${i % 250}`, departmentCode: "FAB_CUT", wipCode: `W${i}` })),
  );
  const { body } = await w.save(each(MANY, (i) => ({ poId: `po${i % 250}`, jobCardId: `jc${i}`, dueDate: "2027-01-15" })));
  assert.deepEqual(body.results.filter((r) => !r.success), []);
  assert.equal(w.count("SELECT COUNT(*) n FROM job_cards WHERE dueDate = '2027-01-15'"), MANY);
  assert.equal(w.count("SELECT COUNT(*) n FROM job_card_events"), MANY);
  assert.equal(cardWrites(w), 1);
});

test("a rack sent with one card of an order is kept when its other cards are saved too", async () => {
  for (const at of [0, 1, 2]) {
    const w = world([order(0)], each(3, (i) => ({ id: `jc${i}`, productionOrderId: "po0", departmentCode: "FAB_CUT", wipCode: `W${i}` })));
    await w.save(each(3, (i) => ({
      poId: "po0", jobCardId: `jc${i}`, dueDate: "2027-01-15", ...(i === at && { rackingNumber: "Rack 9" }),
    })));
    assert.deepEqual(w.rows("SELECT rackingNumber FROM production_orders"), [{ rackingNumber: "Rack 9" }]);
    assert.equal(cardWrites(w), 1);
  }
});

test("two racks sent for one order end with the last one", async () => {
  const w = world([order(0)], each(2, (i) => ({ id: `jc${i}`, productionOrderId: "po0", departmentCode: "FAB_CUT", wipCode: `W${i}` })));
  await w.save(each(2, (i) => ({ poId: "po0", jobCardId: `jc${i}`, rackingNumber: `Rack ${i + 1}` })));
  assert.deepEqual(w.rows("SELECT rackingNumber FROM production_orders"), [{ rackingNumber: "Rack 2" }]);
});

test("two cards of one order in one save finish the order", async () => {
  const w = twoSteps();
  await w.save([done("cut"), done("frame")]);
  const [po] = w.rows("SELECT status, progress, completedDate FROM production_orders");
  assert.deepEqual(po, { status: "COMPLETED", progress: 100, completedDate: "2026-12-01" });
});

const lastPacking = (n) =>
  world(
    each(n, (i) => order(i)),
    each(n, (i) => [
      { id: `up${i}`, productionOrderId: `po${i}`, departmentCode: "UPHOLSTERY", sequence: 1, wipCode: `U${i}`, ...DONE },
      { id: `jc${i}`, productionOrderId: `po${i}`, departmentCode: "PACKING", sequence: 9, wipCode: `W${i}` },
    ]).flat(),
  );

test("the last Packing cards of many orders complete the orders and ready their sales orders", async () => {
  const w = lastPacking(40);
  const { body } = await w.save(patchAll(40, DONE));
  assert.deepEqual(body.results.filter((r) => !r.success), []);
  assert.equal(w.count("SELECT COUNT(*) n FROM production_orders WHERE status = 'COMPLETED' AND progress = 100"), 40);
  assert.equal(w.count("SELECT COUNT(*) n FROM sales_orders WHERE status = 'READY_TO_SHIP'"), 40);
});

test("a step re-opened between the check and the write holds back only its own card", async () => {
  const w = world(
    [{ id: "po0" }, { id: "po1" }],
    ["po0", "po1"].flatMap((po) => [
      { id: `cut-${po}`, productionOrderId: po, departmentCode: "WOOD_CUT", sequence: 1, ...DONE },
      { id: `frame-${po}`, productionOrderId: po, departmentCode: "FRAMING", sequence: 2 },
    ]),
  );
  w.db.before = (sql) => {
    if (/^\s*UPDATE job_cards/.test(sql)) w.sqlite.exec("UPDATE job_cards SET status = 'WAITING' WHERE id = 'cut-po0'");
  };
  const { body } = await w.save(["po0", "po1"].map((po) => ({ poId: po, jobCardId: `frame-${po}`, ...DONE })));
  assert.deepEqual(body.results.map((r) => r.success), [false, true]);
  assert.equal(body.results[0].code, "UPSTREAM_INCOMPLETE");
  assert.equal(w.card("frame-po0").status, "WAITING");
  assert.equal(w.card("frame-po1").status, "COMPLETED");
  assert.equal(w.count("SELECT COUNT(*) n FROM job_card_events WHERE jobCardId = 'frame-po0'"), 0);
});

test("a single PATCH answers with the order, and names a stock movement that failed", async () => {
  const w = manyOrders(2);
  const ok = await w.patch("po0", { jobCardId: "jc0", ...DONE });
  assert.equal(ok.status, 200);
  assert.deepEqual(Object.keys(ok.body), ["success", "data"]);
  assert.equal(ok.body.data.jobCards.find((j) => j.id === "jc0").status, "COMPLETED");

  w.sqlite.exec("DROP TABLE rm_consume_marks");
  const partial = await w.patch("po1", { jobCardId: "jc1", ...DONE });
  assert.equal(partial.status, 200);
  assert.equal(partial.body.success, true);
  assert.match(partial.body.movementErrors.join(), /Raw material was not taken from stock/);
  assert.equal(w.card("jc1").status, "COMPLETED");
});

test("a bulk save names a failed stock movement where the screen's toast reads it", async () => {
  const w = manyOrders(2);
  w.sqlite.exec("DROP TABLE rm_consume_marks");
  const { body } = await w.save([0, 1].map((i) => ({ poId: `po${i}`, jobCardId: `jc${i}`, ...DONE })));
  assert.deepEqual(body.results.map((r) => r.success), [true, true]);
  assert.match(body.movementErrors.join(), /Raw material was not taken from stock/);
});

test("a save that would outlive the browser stops between chunks, and applying again finishes it", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-01T00:00:00Z") });
  const w = manyOrders(250);
  // Each chunk takes 10 s: the third could only end after the browser gave up.
  w.db.before = (sql) => {
    if (/^\s*UPDATE job_cards/.test(sql)) t.mock.timers.tick(10_000);
  };
  const { status, body } = await w.save(patchAll(250, DONE));
  assert.equal(status, 200);
  assert.equal(body.results.length, 250);
  assert.deepEqual(body.results.map((r) => r.success), each(250, (i) => i < 200));
  assert.match(body.results[249].error, /Apply it again/);
  assert.equal(w.card("jc249").status, "WAITING");

  const again = await w.save(patchAll(250, DONE));
  assert.deepEqual(again.body.results.filter((r) => !r.success), []);
  assert.equal(w.card("jc249").status, "COMPLETED");
});

test("a chunk that cannot be written fails its rows, not the request", async () => {
  const w = manyOrders(3);
  w.db.before = (sql) => {
    if (/^\s*UPDATE job_cards/.test(sql)) throw new Error("connection lost");
  };
  const { status, body } = await w.save(patchAll(3, { dueDate: "2027-01-15" }));
  assert.equal(status, 200);
  assert.deepEqual(body.results.map((r) => r.error), each(3, () => "connection lost"));
});

test("Fab Sew cards of one sofa set and fabric are saved one after another", async () => {
  const sofaSet = (fabrics) =>
    world(
      fabrics.map((fabricCode, i) => order(i, { salesOrderId: "so", itemCategory: "SOFA", fabricCode })),
      fabrics.map((_, i) => ({ id: `jc${i}`, productionOrderId: `po${i}`, departmentCode: "FAB_SEW", wipCode: `W${i}` })),
    );
  const same = sofaSet(["F1", "F1"]);
  await same.save(patchAll(2, DONE));
  assert.equal(cardWrites(same), 2);
  const different = sofaSet(["F1", "F2"]);
  await different.save(patchAll(2, DONE));
  assert.equal(cardWrites(different), 1);
});

test("a bulk save leaves the same stock, labour and order rows as saving one by one", async () => {
  const build = () => {
    const w = world(
      each(6, (i) => order(i, { salesOrderId: `so${i % 3}`, productCode: "P1", quantity: 2 })),
      each(6, (i) => [
        { id: `jc${i}`, productionOrderId: `po${i}`, departmentCode: "UPHOLSTERY", sequence: 1, wipCode: "SHARED",
          wipLabel: "SHARED", wipQty: 2, estMinutes: 30, productionTimeMinutes: 30, pic1Id: "w1", pic1Name: "Demo Worker" },
        { id: `pk${i}`, productionOrderId: `po${i}`, departmentCode: "PACKING", sequence: 9, wipCode: "SHARED",
          wipLabel: "SHARED", wipQty: 2, estMinutes: 10, productionTimeMinutes: 10 },
      ]).flat(),
    );
    w.sqlite.exec("UPDATE workers SET basicSalarySen = 200000, workingHoursPerDay = 9, workingDaysPerMonth = 26");
    return w;
  };
  const stored = (w) => ({
    cards: w.rows("SELECT id, status, completedDate, pic1Id, pic1Name, overdue FROM job_cards ORDER BY id"),
    pieces: w.rows("SELECT jobCardId, pieceNo, pic1Id, completedAt FROM piece_pics ORDER BY 1, 2"),
    stock: w.rows("SELECT code, stockQty, status FROM wip_items ORDER BY code"),
    ledger: w.rows("SELECT type, refType, refId, qty, unitCostSen, totalCostSen FROM cost_ledger ORDER BY 1, 2, 3, 6"),
    orders: w.rows("SELECT id, status, progress, completedDate, currentDepartment, stockedIn FROM production_orders ORDER BY id"),
    sales: w.rows("SELECT id, status FROM sales_orders ORDER BY id"),
    events: w.rows("SELECT jobCardId, eventType, payload FROM job_card_events ORDER BY 1, 2, 3"),
  });
  const steps = [
    each(6, (i) => ({ poId: `po${i}`, jobCardId: `jc${i}`, ...DONE })),
    each(6, (i) => ({ poId: `po${i}`, jobCardId: `pk${i}`, ...DONE, pic1Id: "w1" })),
    // Un-complete two again.
    each(2, (i) => ({ poId: `po${i}`, jobCardId: `jc${i}`, status: "WAITING", completedDate: null })),
  ];
  const bulk = build();
  const single = build();
  for (const patches of steps) {
    const { body } = await bulk.save(patches);
    assert.deepEqual(body.results.filter((r) => !r.success), []);
    for (const { poId, ...fields } of patches) assert.equal((await single.patch(poId, fields)).status, 200);
  }
  assert.ok(stored(single).ledger.length > 0, "the fixture posts labour");
  assert.deepEqual(stored(bulk), stored(single));
});

// Orders of 2 pieces, 1 m of fabric each: 2 m an order. The old batch holds 3 m.
const fabricOrders = (n, stock = [3, 10]) => {
  const w = world(
    each(n, (i) => order(i, { productCode: "P1", productId: "p1", quantity: 2 })),
    each(n, (i) => [
      { id: `jc${i}`, productionOrderId: `po${i}`, departmentCode: "FAB_CUT", wipKey: "", wipCode: `W${i}` },
      { id: `pk${i}`, productionOrderId: `po${i}`, departmentCode: "PACKING", sequence: 9, wipCode: `W${i}` },
    ]).flat(),
  );
  const bom = [{ wipCode: "HB", wipType: "HEADBOARD", quantity: 1, processes: [{ deptCode: "FAB_CUT", minutes: 1 }],
    materials: [{ code: "FAB", name: "Fabric", inventoryCode: "FAB", qty: 1, unit: "M" }] }];
  w.sqlite
    .prepare(`INSERT INTO bom_templates (id, productCode, baseModel, category, l1Processes, wipComponents, version, versionStatus, effectiveFrom)
              VALUES ('b1', 'P1', 'P1', 'BEDFRAME', '[]', ?, '1', 'ACTIVE', '2026-01-01')`)
    .run(JSON.stringify(bom));
  w.sqlite
    .prepare(`INSERT INTO raw_materials (id, itemCode, description, baseUOM, itemGroup, isActive, balanceQty)
              VALUES ('fab', 'FAB', 'Fabric', 'M', 'FABRIC', 1, ?)`)
    .run(stock[0] + stock[1]);
  stock.forEach((qty, i) =>
    w.sqlite
      .prepare(`INSERT INTO rm_batches (id, rmId, source, receivedDate, originalQty, remainingQty, unitCostSen, created_at)
                VALUES (?, 'fab', 'GRN', ?, ?, ?, ?, '2026-01-01')`)
      .run(`b${i}`, `2026-0${i + 1}-01`, qty, qty, 100 * (i + 1)),
  );
  return w;
};
const material = (w) => ({
  batches: w.rows("SELECT id, remainingQty FROM rm_batches ORDER BY id"),
  balance: w.rows("SELECT balanceQty FROM raw_materials"),
  issued: w.rows("SELECT refId, batchId, qty, totalCostSen FROM cost_ledger WHERE type = 'RM_ISSUE' ORDER BY 1, 2"),
  marks: w.count("SELECT COUNT(*) n FROM rm_consume_marks"),
});
/** Run `act` once, after the fabric batches are read and before they are written. */
const between = (w, act) => {
  let read = false;
  w.db.before = (sql) => {
    if (/FROM rm_batches/.test(sql)) read = true;
  };
  const batch = w.db.batch;
  w.db.batch = async (statements) => {
    if (read) {
      w.db.batch = batch;
      act();
    }
    return batch(statements);
  };
};

/** Everything a completion posts, without the ids and times that differ per run. */
const posted = (w) => ({
  ...material(w),
  cards: w.rows("SELECT id, status, completedDate FROM job_cards ORDER BY id"),
  wip: w.rows("SELECT code, stockQty, status FROM wip_items ORDER BY code"),
  claims: w.rows("SELECT job_card_id, from_status, to_status FROM wip_cascade_log ORDER BY 1"),
  ledger: w.rows("SELECT type, itemType, refId, qty, totalCostSen FROM cost_ledger ORDER BY 1, 2, 3, 4, 5"),
  lots: w.rows("SELECT productionOrderId, originalQty, unitCostSen FROM fg_batches ORDER BY 1"),
  boxes: w.rows("SELECT poId, COUNT(*) n, COUNT(batchId) inLot FROM fg_units GROUP BY poId ORDER BY 1"),
  orders: w.rows("SELECT id, status, progress, stockedIn FROM production_orders ORDER BY id"),
  sales: w.rows("SELECT id, status FROM sales_orders ORDER BY id"),
});

const REFUSE_CARD = (id) => `CREATE TRIGGER refuse_card BEFORE UPDATE ON job_cards WHEN NEW.id = '${id}'
                             BEGIN SELECT RAISE(ABORT, 'bad value'); END`;

for (const [name, n, spoil] of [["", 2, ""], [" with a card the database refuses", 3, REFUSE_CARD("jc1")]])
test(`a save${name}, killed at any statement, is made whole by applying it again, and a third time changes nothing`, async (t) => {
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "warn", () => {});
  const build = () => {
    const w = fabricOrders(n);
    w.sqlite.exec(spoil);
    return w;
  };
  const patches = each(n, (i) => ["jc", "pk"].map((card) => ({ poId: `po${i}`, jobCardId: `${card}${i}`, ...DONE }))).flat();
  const whole = build();
  await whole.save(patches);
  const expected = posted(whole);
  assert.equal(expected.lots.length, 2, "the save finishes two orders");
  const wrong = [];
  let killed = true;
  for (let last = 1; killed; last++) {
    const w = build();
    let ran = 0;
    let at = null;
    w.db.before = (sql) => {
      if (++ran <= last) return;
      at ??= sql.trim().split("\n")[0].slice(0, 60);
      throw new Error("CONNECTION_CLOSED");
    };
    await w.save(patches).catch(() => {});
    killed = at !== null;
    w.db.before = () => {};
    for (const time of ["second", "third"]) {
      await w.save(patches);
      try {
        assert.deepEqual(posted(w), expected);
      } catch (e) {
        wrong.push(`${last} ${at} (${time}): ${e.message.split("\n").filter((l) => /^[+-] /.test(l)).join(" ").slice(0, 160)}`);
      }
    }
  }
  assert.deepEqual(wrong, []);
});

test("orders that share a fabric batch take from it in turn, oldest batch first", async () => {
  const w = fabricOrders(3);
  await w.save(patchAll(3, DONE));
  assert.deepEqual(material(w), {
    batches: [{ id: "b0", remainingQty: 0 }, { id: "b1", remainingQty: 7 }],
    balance: [{ balanceQty: 7 }],
    issued: [
      { refId: "po0", batchId: "b0", qty: 2, totalCostSen: 200 },
      { refId: "po1", batchId: "b0", qty: 1, totalCostSen: 100 },
      { refId: "po1", batchId: "b1", qty: 1, totalCostSen: 200 },
      { refId: "po2", batchId: "b1", qty: 2, totalCostSen: 400 },
    ],
    marks: 3,
  });
  const single = fabricOrders(3);
  for (const { poId, ...fields } of patchAll(3, DONE)) await single.patch(poId, fields);
  assert.deepEqual(material(single), material(w));
});

test("fabric another save takes at the same moment is not taken twice", async () => {
  const w = fabricOrders(3);
  between(w, () => w.sqlite.exec("UPDATE rm_batches SET remainingQty = 0 WHERE id = 'b0'; UPDATE raw_materials SET balanceQty = 10"));
  await w.save(patchAll(3, DONE));
  const { batches, balance, marks } = material(w);
  assert.deepEqual(batches, [{ id: "b0", remainingQty: 0 }, { id: "b1", remainingQty: 4 }]);
  assert.deepEqual(balance, [{ balanceQty: 4 }]);
  assert.equal(marks, 3);
});

test("an order whose fabric another save just issued is skipped, the others are not", async () => {
  const w = fabricOrders(3);
  // The other save's mark names the slice exactly as this one would.
  const probe = fabricOrders(1);
  await probe.save(patchAll(1, DONE));
  const [{ wip_key }] = probe.rows("SELECT wip_key FROM rm_consume_marks");
  between(w, () =>
    w.sqlite.prepare("INSERT INTO rm_consume_marks (id, po_id, wip_key, dept_code) VALUES ('other', 'po0', ?, 'FAB_CUT')").run(wip_key),
  );
  await w.save(patchAll(3, DONE));
  assert.deepEqual([...new Set(material(w).issued.map((r) => r.refId))], ["po1", "po2"]);
  assert.deepEqual(material(w).balance, [{ balanceQty: 9 }]);
});

test("a single PATCH that runs out of fabric says how much is missing", async () => {
  const w = fabricOrders(1, [1, 0]);
  const { body } = await w.patch("po0", { jobCardId: "jc0", ...DONE });
  assert.equal(body.success, true);
  assert.match(body.movementErrors[0], /Not enough Fabric in stock — 1 short/);
});

// The Fab Cut card a Fab Sew card draws from, when its own branch names none. `found` is the label taken.
const cutCard = (id, po, wipKey, wipQty) => ({ id, productionOrderId: po, departmentCode: "FAB_CUT", sequence: 0, wipKey, wipLabel: `${id} (FC)`, wipCode: id, wipQty, ...DONE });
const SEW_FALLBACKS = {
  "the cut of its own order, by key": (i) => ({
    cards: [cutCard(`other${i}`, `po${i}`, "odd", 5), cutCard(`own${i}`, `po${i}`, `po${i}::NEW::F1::FAB_CUT`, 2)], found: `own${i}`,
  }),
  "the cut of its sofa set, by key": (i) => ({
    cards: [cutCard(`other${i}`, `po${i}`, "odd", 5), cutCard(`set${i}`, `sib${i}`, `so${i}::NEW::F1::FAB_CUT`, 3)], found: `set${i}`,
  }),
  "any cut of its own order": (i) => ({
    cards: [cutCard(`far${i}`, `sib${i}`, "odd", 5), cutCard(`own${i}`, `po${i}`, "odd", 4)], found: `own${i}`,
  }),
  "any cut of its sofa set": (i) => ({ cards: [cutCard(`far${i}`, `sib${i}`, "odd", 6)], found: `far${i}` }),
};
const sewing = (n, fallback) => {
  const links = each(n, SEW_FALLBACKS[fallback]);
  const set = (i) => ({ salesOrderId: `so${i}`, companySOId: `so${i}`, productCode: "SOFA-1", itemCategory: "SOFA", fabricCode: "F1" });
  const w = world(
    each(n, (i) => [order(i, set(i)), { id: `sib${i}`, ...set(i) }]).flat(),
    each(n, (i) => [
      { id: `jc${i}`, productionOrderId: `po${i}`, departmentCode: "FAB_SEW", sequence: 1, wipCode: `S${i}`, wipLabel: `S${i}` },
      { id: `up${i}`, productionOrderId: `po${i}`, departmentCode: "UPHOLSTERY", sequence: 9, wipLabel: `U${i}` },
      ...links[i].cards,
    ]).flat(),
  );
  w.sqlite.exec(`INSERT INTO bom_templates (id, productCode, baseModel, category, l1Processes, wipComponents, version, versionStatus, effectiveFrom) VALUES
    ('old', 'SOFA-1', 'OLD', 'SOFA', '[]', '[]', '1', 'ACTIVE', '2025-01-01'), ('new', 'SOFA-1', 'NEW', 'SOFA', '[]', '[]', '2', 'DRAFT', '2026-01-01')`);
  return { w, taken: links.map(({ found, cards }) => ({ code: `${found} (FC)`, stockQty: -cards.find((c) => c.id === found).wipQty })) };
};
const cutStock = (w) => w.rows("SELECT code, stockQty FROM wip_items WHERE code LIKE '%(FC)' ORDER BY length(code), code");

for (const fallback of Object.keys(SEW_FALLBACKS)) {
  test(`Fab Sew takes ${fallback}, in as many reads for 55 cards as for 5`, async () => {
    const reads = async (n) => {
      const { w, taken } = sewing(n, fallback);
      const { body } = await w.save(patchAll(n, DONE));
      assert.deepEqual(body.results.filter((r) => !r.success), []);
      assert.deepEqual(cutStock(w), taken);
      return w.db.log.filter((sql) => /^\s*SELECT/.test(sql) && /bom_templates|job_cards/.test(sql)).length;
    };
    const { w, taken } = sewing(1, fallback);
    await w.patch("po0", { jobCardId: "jc0", ...DONE });
    assert.deepEqual(cutStock(w), taken);
    assert.equal(await reads(55), await reads(5));
  });
}

test("a merged cut is taken once by its sofa set, by the first card sewn, and handed back by the last undone", async () => {
  const build = () => {
    const set = { salesOrderId: "so", companySOId: "so", productCode: "SOFA-1", itemCategory: "SOFA", fabricCode: "F1" };
    return world(
      each(3, (i) => ({ id: `po${i}`, ...set })),
      [
        cutCard("cut", "po0", "so::SOFA-1::F1::FAB_CUT", 3),
        ...each(3, (i) => ({ id: `jc${i}`, productionOrderId: `po${i}`, departmentCode: "FAB_SEW", sequence: 1, wipCode: `S${i}`, wipLabel: `S${i}` })),
        ...each(3, (i) => ({ id: `up${i}`, productionOrderId: `po${i}`, departmentCode: "UPHOLSTERY", sequence: 9, wipLabel: `U${i}` })),
      ],
    );
  };
  const w = build();
  await w.save(patchAll(3, DONE));
  assert.deepEqual(cutStock(w), [{ code: "cut (FC)", stockQty: -3 }]);
  await w.save(patchAll(2, { status: "WAITING", completedDate: null }));
  assert.deepEqual(cutStock(w), [{ code: "cut (FC)", stockQty: -3 }]);
  await w.save([{ poId: "po2", jobCardId: "jc2", status: "WAITING", completedDate: null }]);
  assert.deepEqual(cutStock(w), [{ code: "cut (FC)", stockQty: 0 }]);
  // The same, all three undone in one save.
  await w.save(patchAll(3, DONE));
  assert.deepEqual(cutStock(w), [{ code: "cut (FC)", stockQty: -3 }]);
  await w.save(patchAll(3, { status: "WAITING", completedDate: null }));
  assert.deepEqual(cutStock(w), [{ code: "cut (FC)", stockQty: 0 }]);
});

test("material from a flat component list, or a leg bound to its height, costs no read per order", async () => {
  const statements = async (n) => {
    const w = fabricOrders(n, [1000, 0]);
    // Odd orders: a product with no template. Even orders: a leg 6" high, bound in Maintenance.
    w.sqlite.exec(`
      INSERT INTO products (id, code, name, category, status) VALUES ('flat', 'FLAT', 'Flat', 'BEDFRAME', 'ACTIVE');
      INSERT INTO bom_components (id, productId, materialCategory, materialName, qtyPerUnit, unit, wastePct) VALUES ('c1', 'flat', 'FABRIC', 'Fabric', 3, 'M', 0);
      UPDATE production_orders SET productId = 'flat', productCode = 'FLAT' WHERE CAST(substr(id, 3) AS INTEGER) % 2 = 1;
      UPDATE production_orders SET legHeightInches = 6 WHERE productId = 'p1';
      INSERT INTO kv_config (key, value) VALUES ('variants-config', '{"legHeights":[{"value":"6\\"","legSku":"BOUND"}]}');
      INSERT INTO raw_materials (id, itemCode, description, baseUOM, itemGroup, isActive, balanceQty) VALUES
        ('bound', 'BOUND', 'Oak', 'PCS', 'LEG', 1, 1000);
      INSERT INTO rm_batches (id, rmId, source, receivedDate, originalQty, remainingQty, unitCostSen, created_at)
        SELECT 'b-' || id, id, 'GRN', '2026-01-01', 1000, 1000, 50, '2026-01-01' FROM raw_materials WHERE id <> 'fab';
      UPDATE bom_templates SET wipComponents = json_insert(wipComponents, '$[0].materials[#]',
        json('{"code":"","name":"Leg (from order)","qty":4,"unit":"PCS","autoDetect":"LEG"}'))`);
    w.db.log.length = 0;
    const { body } = await w.save(patchAll(n, DONE));
    assert.equal(body.movementErrors, undefined);
    const issued = w.rows("SELECT refId, itemId, qty FROM cost_ledger WHERE type = 'RM_ISSUE' AND refId IN ('po0', 'po1', 'po2') ORDER BY 1, 2");
    assert.deepEqual(issued, [
      { refId: "po0", itemId: "bound", qty: 8 }, { refId: "po0", itemId: "fab", qty: 2 },
      { refId: "po1", itemId: "fab", qty: 6 },
      { refId: "po2", itemId: "bound", qty: 8 }, { refId: "po2", itemId: "fab", qty: 2 },
    ]);
    return w.db.log.filter((sql) => /bom_components|kv_config|raw_materials/.test(sql)).length;
  };
  assert.equal(await statements(40), await statements(4));
});

test("a due-date save readies an order whose Upholstery was already done, and only that one", async () => {
  const w = world(
    each(3, (i) => order(i, { salesOrderId: `so${i}` })),
    each(3, (i) => [
      { id: `up${i}`, productionOrderId: `po${i}`, departmentCode: "UPHOLSTERY", status: i === 1 ? "COMPLETED" : "WAITING" },
      { id: `jc${i}`, productionOrderId: `po${i}`, departmentCode: "PACKING", sequence: 9 },
    ]).flat(),
  );
  await w.save(patchAll(3, { dueDate: "2027-01-15" }));
  assert.deepEqual(w.rows("SELECT stockedIn FROM production_orders ORDER BY id").map((r) => r.stockedIn), [0, 1, 0]);
  assert.deepEqual(w.rows("SELECT status FROM sales_orders ORDER BY id").map((r) => r.status), [
    "IN_PRODUCTION", "READY_TO_SHIP", "IN_PRODUCTION",
  ]);
  assert.equal(w.db.log.filter((sql) => /SET stockedIn/.test(sql)).length, 1);
});

// The journal both ways must say the same; only the instants differ.
const journal = (w) =>
  w
    .rows("SELECT resource, resourceId, action, actorUserId, source, beforeJson, afterJson FROM audit_events ORDER BY resourceId")
    .map((r) => ({
      ...r,
      beforeJson: JSON.parse(r.beforeJson),
      afterJson: JSON.parse(r.afterJson.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "<t>")),
    }));

test("bulk-patch writes the same audit rows as PATCH", async () => {
  const build = () => {
    const w = world(
      each(3, (i) => order(i)),
      each(3, (i) => [
        { id: `jc${i}`, productionOrderId: `po${i}`, departmentCode: "FAB_CUT", wipCode: `W${i}`, wipQty: 2 },
        { id: `pk${i}`, productionOrderId: `po${i}`, departmentCode: "PACKING", sequence: 9, wipCode: `W${i}` },
      ]).flat(),
      { audit: true },
    );
    return w;
  };
  const fields = { ...DONE, pic1Id: "w1", dueDate: "2027-01-15" };
  const single = build();
  for (let i = 0; i < 3; i++) await single.patch(`po${i}`, { jobCardId: `jc${i}`, ...fields });
  const bulk = build();
  await bulk.save(patchAll(3, fields));
  assert.equal(journal(single).length, 3);
  assert.deepEqual(journal(bulk), journal(single));
});

const sentLog = (w) =>
  w.rows(`SELECT resourceId, action, actorUserId, actorUserName, actorRole, source, beforeJson, afterJson
          FROM audit_events WHERE resource = 'job-cards' ORDER BY resourceId, action`);
const SENT_AT = "2026-12-25T02:00:00.000Z";

test("ticking Sent on 60 cards takes as many statements as on 20", async () => {
  const trips = [];
  for (const n of [20, 60]) {
    const w = manyOrders(n);
    const { body } = await w.save(patchAll(n, { distributedAt: SENT_AT }));
    assert.deepEqual(body.results.filter((r) => !r.success), []);
    assert.equal(sentLog(w).length, n);
    trips.push(w.db.trips);
  }
  assert.equal(trips[1], trips[0]);
});

test("a bulk Sent tick and untick log the same rows as single PATCHes", async () => {
  const build = () => {
    const w = manyOrders(3);
    w.sqlite.exec("INSERT INTO users (id, email, passwordHash, createdAt, displayName) VALUES ('u1', 'u1@example.test', 'x', '2026-01-01', 'Demo User')");
    return w;
  };
  const single = build();
  const bulk = build();
  for (const distributedAt of [SENT_AT, null]) {
    for (let i = 0; i < 3; i++) await single.patch(`po${i}`, { jobCardId: `jc${i}`, distributedAt });
    await bulk.save(patchAll(3, { distributedAt }));
  }
  assert.deepEqual(sentLog(bulk), sentLog(single));
  assert.deepEqual(sentLog(bulk)[0], {
    resourceId: "jc0",
    action: "sent",
    actorUserId: "u1",
    actorUserName: "Demo User",
    actorRole: "SUPER_ADMIN",
    source: "ui",
    beforeJson: '{"distributedAt":null}',
    afterJson: `{"distributedAt":"${SENT_AT}","distributedBy":"Demo User","productionOrderId":"po0","departmentCode":"FAB_CUT"}`,
  });
  assert.equal(sentLog(bulk).length, 6);
});

test("a Sent log row the database refuses costs neither the save nor the other rows", async () => {
  const w = manyOrders(3);
  w.sqlite.exec(`CREATE TRIGGER refuse BEFORE INSERT ON audit_events WHEN NEW.resourceId = 'jc1'
                 BEGIN SELECT RAISE(ABORT, 'refused'); END`);
  const { body } = await w.save(patchAll(3, { distributedAt: SENT_AT }));
  assert.deepEqual(body.results.map((r) => r.success), [true, true, true]);
  assert.deepEqual([0, 1, 2].map((i) => w.card(`jc${i}`).distributedAt), [SENT_AT, SENT_AT, SENT_AT]);
  assert.deepEqual(sentLog(w).map((r) => r.resourceId), ["jc0", "jc2"]);
});

test("a legacy order outside the completed rows is not issued its material twice", async () => {
  const w = fabricOrders(3, [10, 10]);
  // po0: taken under the old whole-order rule (RM_ISSUE, no marks); cards done, stored status stale.
  w.sqlite.exec("UPDATE job_cards SET status = 'COMPLETED', completedDate = '2026-11-01' WHERE productionOrderId = 'po0'");
  w.sqlite.exec(`INSERT INTO cost_ledger (id, date, type, itemType, itemId, qty, direction, unitCostSen, totalCostSen, refType, refId)
                 VALUES ('old', '2026-11-01', 'RM_ISSUE', 'RM', 'fab', 2, 'OUT', 100, 200, 'PRODUCTION_ORDER', 'po0')`);
  const { body } = await w.save([
    { poId: "po0", jobCardId: "jc0", dueDate: "2027-01-15" },
    // Two completions, so the postings preload what they read.
    { poId: "po1", jobCardId: "jc1", ...DONE },
    { poId: "po2", jobCardId: "jc2", ...DONE },
  ]);
  assert.deepEqual(body.results.map((r) => r.success), [true, true, true]);
  assert.deepEqual(material(w).issued.filter((r) => r.refId === "po0").map((r) => r.qty), [2]);
});

test("a value the database refuses fails its own row only", async () => {
  const w = manyOrders(3);
  const patches = patchAll(3, { dueDate: "2027-01-15" });
  patches[1].status = "BOGUS";
  const { status, body } = await w.save(patches);
  assert.equal(status, 200);
  assert.deepEqual(body.results.map((r) => r.success), [true, false, true]);
  assert.equal(w.card("jc0").dueDate, "2027-01-15");
  assert.equal(w.card("jc1").dueDate, null);
  const alone = await w.save([patches[1]]);
  assert.equal(alone.status, 200);
  assert.equal(alone.body.results[0].success, false);
});

test("a failed order write after the cards are saved is not a failed row, and the roll-up still runs", async () => {
  const w = manyOrders(3);
  w.db.before = (sql) => {
    if (/targetEndDate = CASE/.test(sql)) throw new Error("deadlock");
  };
  const { body } = await w.save(patchAll(3, DONE));
  assert.deepEqual(body.results.map((r) => r.success), [true, true, true]);
  assert.equal(w.count("SELECT COUNT(*) n FROM production_orders WHERE progress = 50"), 3);
});

test("a scan stamp write that fails is retried card by card", async () => {
  const w = manyOrders(3);
  w.sqlite.exec("UPDATE job_cards SET wipQty = 2");
  let failed = false;
  w.db.before = (sql) => {
    if (!failed && /INSERT INTO piece_pics/.test(sql)) {
      failed = true;
      throw new Error("connection lost");
    }
  };
  // A date without a status is the body that writes stamps.
  const { body } = await w.save(patchAll(3, { completedDate: "2026-12-01", pic1Id: "w1" }));
  assert.deepEqual(body.results.map((r) => r.success), [true, true, true]);
  assert.equal(w.count("SELECT COUNT(*) n FROM piece_pics WHERE pic1Id = 'w1'"), 6);
});

test("a save leaves alone the order fields it was not sent", async () => {
  const w = manyOrders(2);
  // A rack scan lands while the save is running.
  w.db.before = (sql) => {
    if (/^\s*UPDATE job_cards/.test(sql)) w.sqlite.exec("UPDATE production_orders SET rackingNumber = 'Rack 9', stockedIn = 1");
  };
  await w.save(patchAll(2, { dueDate: "2027-01-15" }));
  assert.equal(w.count("SELECT COUNT(*) n FROM production_orders WHERE rackingNumber = 'Rack 9' AND stockedIn = 1"), 2);
});

for (const [name, soStatus, stocked, upStatus, fields] of [
  ["rolls a ready sales order back", "READY_TO_SHIP", 1, "COMPLETED", { status: "WAITING", completedDate: "" }],
  ["stocks in an order of an already ready sales order", "READY_TO_SHIP", 0, "COMPLETED", { dueDate: "2027-01-15" }],
  ["advances a sales order whose Upholstery is done", "IN_PRODUCTION", 0, "COMPLETED", { dueDate: "2027-01-15" }],
]) {
  test(`bulk ${name}, as one by one does`, async () => {
    const run = async (bulk) => {
      const w = world(
        each(2, (i) => order(i, { salesOrderId: `so${i}`, stockedIn: stocked })),
        each(2, (i) => [
          { id: `up${i}`, productionOrderId: `po${i}`, departmentCode: "UPHOLSTERY", status: upStatus,
            completedDate: "2026-12-01" },
        ]).flat(),
      );
      w.sqlite.exec(`UPDATE sales_orders SET status = '${soStatus}'`);
      const patches = each(2, (i) => ({ poId: `po${i}`, jobCardId: `up${i}`, ...fields }));
      if (bulk) await w.save(patches);
      else for (const { poId, ...body } of patches) await w.patch(poId, body);
      return [
        w.rows("SELECT id, status FROM sales_orders ORDER BY id"),
        w.rows("SELECT id, stockedIn FROM production_orders ORDER BY id"),
      ];
    };
    assert.deepEqual(await run(true), await run(false));
  });
}

// Upholstery done, Packing still open: ready to ship, but not finished.
const upholstered = (n) =>
  each(n, (i) => [
    { id: `jc${i}`, productionOrderId: `po${i}`, departmentCode: "UPHOLSTERY", wipCode: `W${i}`, ...DONE },
    { id: `pk${i}`, productionOrderId: `po${i}`, departmentCode: "PACKING", sequence: 9, wipCode: `W${i}` },
  ]).flat();

test("a due-date save readies 23 sales orders with one write, and never looks at consignments", async () => {
  const w = world(
    each(23, (i) => order(i)),
    upholstered(23),
  );
  const { body } = await w.save(patchAll(23, { dueDate: "2027-01-15" }));
  assert.deepEqual(body.results.filter((r) => !r.success), []);
  assert.equal(w.count("SELECT COUNT(*) n FROM sales_orders WHERE status = 'READY_TO_SHIP'"), 23);
  assert.equal(w.count("SELECT COUNT(*) n FROM production_orders WHERE stockedIn = 1"), 23);
  assert.equal(w.db.log.filter((sql) => /UPDATE sales_orders/.test(sql)).length, 1);
  assert.deepEqual(w.db.log.filter((sql) => /consignment_orders/.test(sql)), []);
  assert.ok(w.db.trips < 50, `${w.db.trips} statements`);
});

// Two consignments of two orders each.
const consignments = (status, stockedIn) => {
  const w = world(
    each(4, (i) => ({ id: `po${i}`, consignmentOrderId: `co${i % 2}`, itemCategory: "BEDFRAME", stockedIn })),
    upholstered(4),
  );
  w.sqlite.exec(`UPDATE consignment_orders SET status = '${status}'`);
  return w;
};
const consigned = (w) => ({
  orders: w.rows("SELECT id, status FROM consignment_orders ORDER BY id").map((r) => r.status),
  stocked: w.rows("SELECT stockedIn FROM production_orders ORDER BY id").map((r) => r.stockedIn),
  history: w.rows("SELECT co_id, from_status, to_status, changed_by, notes, auto_actions FROM co_status_changes ORDER BY co_id"),
});

test("a bulk save readies consignments, each with its history row", async () => {
  const w = consignments("IN_PRODUCTION", 0);
  await w.save(patchAll(4, { dueDate: "2027-01-15" }));
  assert.deepEqual(consigned(w), {
    orders: ["READY_TO_SHIP", "READY_TO_SHIP"],
    stocked: [1, 1, 1, 1],
    history: [0, 1].map((i) => ({
      co_id: `co${i}`, from_status: "IN_PRODUCTION", to_status: "READY_TO_SHIP", changed_by: "System",
      notes: "All sibling COs' UPH job cards completed",
      auto_actions: `["PO po${i} UPH completion bumped CO to READY_TO_SHIP"]`,
    })),
  });
});

test("un-completing Upholstery pulls its consignment back and clears only that order's stock flag", async () => {
  const w = consignments("READY_TO_SHIP", 1);
  await w.save([{ poId: "po0", jobCardId: "jc0", status: "WAITING", completedDate: "" }, { poId: "po1", jobCardId: "jc1", dueDate: "2027-01-15" }]);
  assert.deepEqual(consigned(w), {
    orders: ["IN_PRODUCTION", "READY_TO_SHIP"],
    stocked: [0, 1, 1, 1],
    history: [{
      co_id: "co0", from_status: "READY_TO_SHIP", to_status: "IN_PRODUCTION", changed_by: "System",
      notes: "UPH job card rolled back to non-DONE",
      auto_actions: `["PO po0 UPH rolled back — CO no longer fully upholstered"]`,
    }],
  });
});

test("a consignment shipped between the check and the write is left alone, without a history row", async () => {
  const w = consignments("IN_PRODUCTION", 0);
  w.db.before = (sql) => {
    if (/UPDATE consignment_orders/.test(sql)) w.sqlite.exec("UPDATE consignment_orders SET status = 'SHIPPED' WHERE id = 'co0'");
  };
  await w.save(patchAll(4, { dueDate: "2027-01-15" }));
  const { orders, history } = consigned(w);
  assert.deepEqual(orders, ["SHIPPED", "READY_TO_SHIP"]);
  assert.deepEqual(history.map((h) => h.co_id), ["co1"]);
});

test("a readiness write that fails is retried sales order by sales order", async () => {
  const w = world(
    each(3, (i) => order(i)),
    upholstered(3),
  );
  let failed = false;
  w.db.before = (sql) => {
    if (!failed && /UPDATE sales_orders/.test(sql)) {
      failed = true;
      throw new Error("deadlock");
    }
  };
  const { body } = await w.save(patchAll(3, { dueDate: "2027-01-15" }));
  assert.deepEqual(body.results.map((r) => r.success), [true, true, true]);
  assert.equal(w.count("SELECT COUNT(*) n FROM sales_orders WHERE status = 'READY_TO_SHIP'"), 3);
});

// n orders of 2 king bedframes (3 boxes each) with only Packing left to complete.
// Fabric: 2 m at 1.00 an order, taken when the order finishes. Packing: 10 minutes, posted at 1.41.
const finishing = (n) => {
  const w = fabricOrders(n, [1000, 0]);
  w.sqlite.exec(`
    INSERT INTO products (id, code, name, category, sizeCode, status) VALUES
      ('p1', 'P1', 'Bed', 'BEDFRAME', 'K', 'ACTIVE'), ('divan', 'DIVAN-K', 'Divan', 'BEDFRAME', 'K', 'ACTIVE');
    UPDATE workers SET basicSalarySen = 140400, workingHoursPerDay = 9, workingDaysPerMonth = 26;
    UPDATE job_cards SET status = 'COMPLETED', completedDate = '2026-11-30' WHERE departmentCode = 'FAB_CUT';
    UPDATE job_cards SET estMinutes = 10, productionTimeMinutes = 10, pic1Id = 'w1', pic1Name = 'Demo Worker'
     WHERE departmentCode = 'PACKING'`);
  return w;
};
const pack = (ids) => ids.map((i) => ({ poId: `po${i}`, jobCardId: `pk${i}`, ...DONE }));
const upTo = (n) => each(n, (i) => i);
/** Finished goods, their cost and their stock events. The random ends of ids are cut. */
const finishedGoods = (w) => ({
  units: w.rows(`SELECT id, unitSerial, soId, poNo, productCode, unitNo, totalUnits, pieceNo, totalPieces, pieceName,
                        customerHub, mfdDate, status, substr(batchId, 1, 13) lot FROM fg_units ORDER BY id`),
  lots: w.rows(`SELECT substr(id, 1, 13) lot, productId, productionOrderId, completedDate, originalQty, remainingQty,
                       unitCostSen, materialCostSen, laborCostSen, overheadCostSen FROM fg_batches ORDER BY 1`),
  ledger: w.rows(`SELECT type, itemType, itemId, substr(date, 1, 10) day, substr(batchId, 1, 13) lot, qty, direction, unitCostSen,
                         totalCostSen, refId, notes FROM cost_ledger WHERE type IN ('FG_COMPLETED', 'RM_ISSUE') ORDER BY refId, type`),
  wip: w.rows("SELECT itemId, qty, unitCostSen, totalCostSen, refId, notes FROM cost_ledger WHERE type = 'WIP_COMPLETED' ORDER BY refId"),
  events: w.rows("SELECT id, fg_unit_id, event_type, direction, to_status, doc_type, doc_id, doc_no, product_code, note FROM fg_stock_events ORDER BY id"),
});

test("orders finished in one save get their boxes, one lot each and its cost", async () => {
  const w = finishing(3);
  const { body } = await w.save(pack(upTo(3)));
  assert.deepEqual(body.results.map((r) => r.success), [true, true, true]);
  assert.equal(body.movementErrors, undefined);
  const { units, lots, ledger, wip, events } = finishedGoods(w);
  assert.equal(units.length, 18);
  assert.deepEqual(units[1], {
    id: "fgu-po0-1-2", unitSerial: "-R1-U01-P2/3", soId: "so0", poNo: "po0", productCode: "P1", unitNo: 1, totalUnits: 2,
    pieceNo: 2, totalPieces: 3, pieceName: "Divan", customerHub: null, mfdDate: "2026-12-01", status: "PACKED", lot: "FGB-261201-01",
  });
  assert.deepEqual(lots.map((l) => [l.lot, l.productionOrderId]), [
    ["FGB-261201-01", "po0"], ["FGB-261201-02", "po1"], ["FGB-261201-03", "po2"],
  ]);
  // 200 fabric + 141 labour = 341 over 6 boxes, 56.83 each.
  assert.deepEqual(lots[2], {
    lot: "FGB-261201-03", productId: "p1", productionOrderId: "po2", completedDate: "2026-12-01", originalQty: 6, remainingQty: 6,
    unitCostSen: 57, materialCostSen: 200, laborCostSen: 141, overheadCostSen: 0,
  });
  assert.deepEqual(ledger.filter((r) => r.type === "FG_COMPLETED")[2], {
    type: "FG_COMPLETED", itemType: "FG", itemId: "p1", day: "2026-12-01", lot: "FGB-261201-03", qty: 6, direction: "IN",
    unitCostSen: 57, totalCostSen: 341, refId: "po2", notes: "FG completion for PO po2",
  });
  assert.equal(ledger.length, 6);
  assert.deepEqual(wip[0], {
    itemId: "po0", qty: 6, unitCostSen: 0, totalCostSen: 0, refId: "po0",
    notes: "WIP_COMPLETED — 6 FG from PO po0. TODO(wip-phase-2): full WIP layer tracking.",
  });
  assert.equal(events.length, 18);
  assert.deepEqual(events[17], {
    id: "fge-po-fgu-po2-2-3", fg_unit_id: "fgu-po2-2-3", event_type: "IN", direction: 1, to_status: "PACKED",
    doc_type: "PRODUCTION_ORDER", doc_id: "po2", doc_no: "po2", product_code: "P1", note: "Produced on po2",
  });
});

test("finishing in one save or one by one, twice over, leaves the same finished goods", async () => {
  const bulk = finishing(4);
  await bulk.save(pack(upTo(4)));
  const single = finishing(4);
  for (const { poId, ...fields } of pack(upTo(4))) await single.patch(poId, fields);
  assert.deepEqual(finishedGoods(bulk), finishedGoods(single));
  const once = finishedGoods(bulk);
  for (const { poId, ...fields } of pack(upTo(4))) assert.equal((await bulk.patch(poId, fields)).status, 200);
  assert.deepEqual(finishedGoods(bulk), once);
});

test("an order whose boxes cannot be made is named and left out; the others finish", async () => {
  const w = finishing(3);
  w.sqlite.exec("UPDATE production_orders SET productId = 'divan', productCode = 'DIVAN-K', specialOrder = 'Headboard Only' WHERE id = 'po1'");
  const { body } = await w.save(pack(upTo(3)));
  assert.deepEqual(body.results.map((r) => r.success), [true, true, true]);
  assert.equal(body.movementErrors.length, 1);
  assert.match(body.movementErrors[0], /Finished goods not posted: .*DIVAN-K.*Headboard Only/);
  assert.deepEqual(finishedGoods(w).lots.map((l) => l.productionOrderId), ["po0", "po2"]);
  const one = await w.patch("po1", { jobCardId: "pk1", ...DONE });
  assert.match(one.body.movementErrors.join(), /Finished goods not posted/);
});

test("a finish the database refuses is tried again order by order", async () => {
  const w = finishing(3);
  w.sqlite.exec(`CREATE TRIGGER refuse BEFORE INSERT ON fg_batches WHEN NEW.productionOrderId = 'po1'
                 BEGIN SELECT RAISE(ABORT, 'lot refused'); END`);
  const { body } = await w.save(pack(upTo(3)));
  assert.deepEqual(body.movementErrors, ["Finished goods not posted: lot refused"]);
  const { units, lots, wip } = finishedGoods(w);
  assert.deepEqual(lots.map((l) => l.productionOrderId), ["po0", "po2"]);
  assert.deepEqual([...new Set(units.map((u) => u.poNo))], ["po0", "po2"], "no boxes without their lot");
  assert.deepEqual(wip.map((r) => r.refId), ["po0", "po2"]);
  w.sqlite.exec("DROP TRIGGER refuse");
  await w.patch("po1", { jobCardId: "pk1", ...DONE });
  assert.equal(finishedGoods(w).lots.length, 3);
  assert.equal(w.count("SELECT COUNT(*) n FROM cost_ledger WHERE type = 'RM_ISSUE'"), 3, "fabric taken once");
});

test("boxes are linked to their lot only when the link is certain", async () => {
  const w = finishing(4);
  const lot = (id, po, product) =>
    w.sqlite.prepare(`INSERT INTO fg_batches (id, productId, productionOrderId, completedDate, originalQty, remainingQty, unitCostSen)
                      VALUES (?, ?, ?, '2026-12-01', 6, 6, 0)`).run(id, product, po);
  lot("two-a", "po0", "p1");
  lot("two-b", "po0", "p1");
  lot("other-product", "po1", "divan");
  lot("mine", "po2", "p1");
  w.sqlite.exec("INSERT INTO fg_units (id, unitSerial, poId, productCode, status, batchId) VALUES ('old', 's', 'po3', 'P1', 'PACKED', 'kept')");
  await w.save(pack(upTo(4)));
  assert.deepEqual(w.rows("SELECT DISTINCT poId, substr(batchId, 1, 13) lot FROM fg_units ORDER BY poId"), [
    { poId: "po0", lot: null }, { poId: "po1", lot: null }, { poId: "po2", lot: "mine" }, { poId: "po3", lot: "kept" },
  ]);
  assert.deepEqual(w.rows("SELECT id, unitCostSen FROM fg_batches WHERE productionOrderId = 'po0' ORDER BY id"), [
    { id: "two-a", unitCostSen: 57 }, { id: "two-b", unitCostSen: 0 },
  ], "the cost goes to the first lot only");
  // The order that already had a box keeps just that one; its lot takes the fifth number of the day.
  assert.deepEqual(w.rows("SELECT substr(id, 1, 13) lot, originalQty FROM fg_batches WHERE productionOrderId = 'po3'"), [
    { lot: "FGB-261201-05", originalQty: 1 },
  ]);
});

test("30 orders finish in as many finished-goods statements as 5", async () => {
  const statements = async (n) => {
    const w = finishing(n);
    await w.save(pack(upTo(n)));
    assert.equal(w.count("SELECT COUNT(*) n FROM fg_batches"), n);
    return w.db.log.filter((sql) => /fg_units|fg_batches|fg_stock_events|FROM products|delivery_hubs|(FG|WIP)_COMPLETED/.test(sql)).length;
  };
  assert.equal(await statements(30), await statements(5));
});

// n finished-but-for-three-steps orders: Framing, Webbing and Packing in a row,
// so completing all three is three waves.
const STEPS = ["FRAMING", "WEBBING", "PACKING"];
const threeSteps = (n) => {
  const w = finishing(n);
  w.sqlite.exec("DELETE FROM job_cards WHERE departmentCode = 'PACKING'");
  const add = w.sqlite.prepare(`INSERT INTO job_cards (id, productionOrderId, departmentCode, sequence, status, wipKey, branchKey, wipQty, wipCode,
                                  wipLabel, estMinutes, productionTimeMinutes) VALUES (?, ?, ?, ?, 'WAITING', 'K', '', 1, ?, ?, 10, 10)`);
  for (const i of upTo(n)) STEPS.forEach((dept, s) => add.run(`${dept}${i}`, `po${i}`, dept, s + 2, `W${i}`, `${dept} W${i}`));
  return w;
};
const step = (dept, n, more) => each(n, (i) => ({ poId: `po${i}`, jobCardId: `${dept}${i}`, ...DONE, pic1Id: "w1", ...more }));

test("orders finished by the third of three waves are finished once, dated by their last card", async () => {
  const endOfSave = async (waves) => {
    const w = threeSteps(3);
    if (waves === 1) w.sqlite.exec("UPDATE job_cards SET status = 'COMPLETED', completedDate = '2026-11-30' WHERE departmentCode IN ('FRAMING', 'WEBBING')");
    const steps = STEPS.slice(-waves);
    const { body } = await w.save(steps.flatMap((dept) => step(dept, 3, { completedDate: dept === "PACKING" ? "2026-12-02" : "2026-12-01" })));
    assert.deepEqual(body.results.filter((r) => !r.success), []);
    assert.deepEqual(w.rows("SELECT productionOrderId po, substr(id, 1, 13) lot, completedDate, laborCostSen FROM fg_batches ORDER BY 2"),
      each(3, (i) => ({ po: `po${i}`, lot: `FGB-261202-0${i + 1}`, completedDate: "2026-12-02", laborCostSen: waves * 141 })));
    return w.db.log.filter((sql) => /UPDATE production_orders|UPDATE sales_orders|FROM sales_orders|fg_units|fg_batches/.test(sql)).length;
  };
  assert.equal(await endOfSave(3), await endOfSave(1));
});

test("three waves are read once and posted once, and leave what one by one leaves", async () => {
  const stored = (w) => [
    w.rows("SELECT code, stockQty, status, deptStatus FROM wip_items ORDER BY code"),
    w.rows("SELECT type, refType, refId, qty, unitCostSen, totalCostSen FROM cost_ledger WHERE type <> 'FG_COMPLETED' ORDER BY 1, 2, 3, 6"),
    w.rows("SELECT jobCardId, eventType, payload FROM job_card_events ORDER BY 1, 2, 3"),
    w.rows("SELECT id, status, completedDate, pic1Id, overdue FROM job_cards ORDER BY id"),
    w.rows("SELECT id, status, progress, completedDate, currentDepartment FROM production_orders ORDER BY id"),
  ];
  const patches = STEPS.flatMap((dept) => step(dept, 3));
  const bulk = threeSteps(3);
  const { body } = await bulk.save(patches);
  assert.deepEqual(body.results.filter((r) => !r.success), []);
  const single = threeSteps(3);
  for (const { poId, ...fields } of patches) await single.patch(poId, fields);
  assert.deepEqual(stored(bulk), stored(single));
  const times = (sql) => bulk.db.log.filter((ran) => sql.test(ran)).length;
  assert.equal(times(/^\s*UPDATE job_cards SET\s+status/), 3);
  for (const once of [/SELECT \* FROM job_cards WHERE productionOrderId/, /INTO job_card_events/, /INTO wip_cascade_log/, /INTO labor_post_marks/]) {
    assert.equal(times(once), 1, String(once));
  }
});

test("a later step sent with an earlier one that was not saved is refused, and posts nothing", async () => {
  const w = twoSteps();
  w.sqlite.exec(`CREATE TRIGGER refuse BEFORE UPDATE ON job_cards WHEN NEW.id = 'cut' BEGIN SELECT RAISE(ABORT, 'bad value'); END`);
  const { body } = await w.save([done("cut"), done("frame")]);
  assert.equal(body.results[0].error, "bad value");
  assert.equal(body.results[1].code, "UPSTREAM_INCOMPLETE");
  assert.deepEqual(body.results[1].blockedBy.map((b) => b.id), ["cut"]);
  assert.equal(w.card("frame").status, "WAITING");
  for (const table of ["wip_cascade_log", "job_card_events", "labor_post_marks"]) assert.equal(w.count(`SELECT COUNT(*) n FROM ${table}`), 0);
});

test("a card finished, undone and finished again in one save posts each move", async () => {
  const run = async (bulk) => {
    const w = finishing(2);
    const patches = [DONE, { status: "WAITING", completedDate: null }, DONE].flatMap((fields) => pack(upTo(2)).map((p) => ({ ...p, ...fields })));
    if (bulk) await w.save(patches);
    else for (const { poId, ...fields } of patches) await w.patch(poId, fields);
    return [
      w.rows("SELECT job_card_id, from_status, to_status, attempt FROM wip_cascade_log ORDER BY 1, 4, 3"),
      w.rows("SELECT code, stockQty FROM wip_items ORDER BY code"),
      w.rows("SELECT id, status FROM job_cards ORDER BY id"),
      w.count("SELECT COUNT(*) n FROM cost_ledger WHERE type = 'LABOR_POSTED'"),
    ];
  };
  const bulk = await run(true);
  assert.equal(bulk[0].length, 6);
  assert.deepEqual(bulk, await run(false));
});

test("order fields sent with two cards of one order are all kept", async () => {
  const w = twoSteps();
  await w.save([
    { ...done("cut"), targetEndDate: "2027-01-15", rackingNumber: "Rack 1" },
    { ...done("frame"), rackingNumber: "Rack 2" },
  ]);
    assert.deepEqual(w.rows("SELECT targetEndDate, rackingNumber FROM production_orders"), [{ targetEndDate: "2027-01-15", rackingNumber: "Rack 2" }]);
});

test("orders saved before the time ran out, or before a chunk that failed, are finished all the same", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-01T00:00:00Z") });
  const slow = () => t.mock.timers.tick(10_000);
  for (const spoil of [slow, (nth) => { if (nth > 2) throw new Error("connection lost"); }]) {
    const w = finishing(250);
    if (spoil !== slow) w.db.allOrNothing = undefined; // the step-by-step way, which keeps the chunks before the failed one
    let writes = 0;
    w.db.before = (sql) => {
      if (/^\s*UPDATE job_cards SET\s+status/.test(sql)) spoil(++writes);
    };
    const { body } = await w.save(pack(upTo(250)));
    assert.deepEqual(body.results.map((r) => r.success), each(250, (i) => i < 200));
    assert.equal(w.count("SELECT COUNT(*) n FROM fg_batches"), 200);
    assert.equal(w.count("SELECT COUNT(*) n FROM production_orders WHERE status = 'COMPLETED'"), 200);
  }
});

test("one order that cannot finish costs a few retries, not one per order", async () => {
  const w = finishing(64);
  w.sqlite.exec(`CREATE TRIGGER refuse BEFORE INSERT ON fg_batches WHEN NEW.productionOrderId = 'po40'
                 BEGIN SELECT RAISE(ABORT, 'lot refused'); END`);
  const { body } = await w.save(pack(upTo(64)));
  assert.deepEqual(body.movementErrors, ["Finished goods not posted: lot refused"]);
  assert.equal(w.count("SELECT COUNT(*) n FROM fg_batches"), 63);
  const tries = w.db.log.filter((sql) => /INSERT INTO fg_batches/.test(sql)).length;
  assert.ok(tries <= 13, `${tries} tries`);
});

test("one refused card costs a few smaller tries, and the others keep their turn at the material", async () => {
  // As in the test above: po0 is finished in the first 100 and takes the last of the 1.00 fabric.
  const w = fabricOrders(131, [200, 1000]);
  w.sqlite.exec("UPDATE job_cards SET status = 'COMPLETED', completedDate = '2026-11-30' WHERE id = 'jc0'");
  w.sqlite.exec(REFUSE_CARD("jc101"));
  const [, ...cuts] = patchAll(131, DONE);
  const { body } = await w.save([{ poId: "po0", jobCardId: "pk0", ...DONE }, ...cuts]);
  assert.deepEqual(body.results.filter((r) => !r.success).map((r) => [r.jobCardId, r.error]), [["jc101", "bad value"]]);
  assert.deepEqual(w.rows("SELECT refId, batchId FROM cost_ledger WHERE type = 'RM_ISSUE' AND refId IN ('po0', 'po99', 'po100') ORDER BY refId"), [
    { refId: "po0", batchId: "b0" }, { refId: "po100", batchId: "b1" }, { refId: "po99", batchId: "b0" },
  ]);
  assert.equal(w.count("SELECT COUNT(*) n FROM wip_items WHERE stockQty = 1"), 129);
  const writes = w.db.log.filter((sql) => /^\s*UPDATE job_cards SET\s+status/.test(sql)).length;
  assert.ok(writes <= 20, `${writes} card writes`);
});

/** Card events are refused for the cards `refused` picks. Returns how each transaction ended. */
const refuseEvents = (w, refused) => {
  w.sqlite.function("refused", (jc) => (refused(jc) ? 1 : 0));
  w.sqlite.exec(`CREATE TRIGGER refuse_event BEFORE INSERT ON job_card_events WHEN refused(NEW.jobCardId)
                 BEGIN SELECT RAISE(ABORT, 'log refused'); END`);
  const { allOrNothing } = w.db;
  const tries = [];
  w.db.allOrNothing = (fn) => allOrNothing(fn).then(() => tries.push(true), (err) => { tries.push(false); throw err; });
  return tries;
};

for (const [name, refused, mostTries] of [["every card", () => true, 12], ["one card", (jc) => jc === "jc5", 14]])
test(`a log write that fails for ${name} costs no card, and only a few tries`, async (t) => {
  t.mock.method(console, "error", () => {});
  const w = manyOrders(64);
  const tries = refuseEvents(w, refused);
  const { body } = await w.save(patchAll(64, DONE));
  assert.deepEqual(body.results.filter((r) => !r.success), []);
  assert.equal(w.count("SELECT COUNT(*) n FROM wip_items WHERE stockQty = 1"), 64);
  assert.ok(tries.length <= mostTries, `${tries.length} tries`);
  // After one bad card the others still go in a transaction.
  assert.equal(tries.at(-1), name === "one card");
});

test("cards refused by the rules do not hide a log write that fails for every card", async (t) => {
  t.mock.method(console, "error", () => {});
  const w = manyOrders(64);
  const tries = refuseEvents(w, () => true);
  // Every second one is a PACKING card whose FAB_CUT is still open.
  const { body } = await w.save(patchAll(64, DONE).map((p, i) => (i % 2 ? { ...p, jobCardId: `pk${i}` } : p)));
  assert.deepEqual(body.results.map((r) => r.success), each(64, (i) => i % 2 === 0));
  assert.ok(tries.length <= 14, `${tries.length} tries`);
});

test("when every log write fails, at most 100 cards at a time are without their WIP", async (t) => {
  t.mock.method(console, "error", () => {});
  const w = manyOrders(400);
  refuseEvents(w, () => true);
  const { allOrNothing } = w.db;
  let inside = false;
  w.db.allOrNothing = (fn) => { inside = true; return allOrNothing(fn).finally(() => { inside = false; }); };
  let most = 0;
  w.db.before = () => {
    if (inside) return;
    most = Math.max(most, w.count("SELECT COUNT(*) n FROM job_cards WHERE status = 'COMPLETED'") - w.count("SELECT COUNT(*) n FROM wip_items WHERE stockQty = 1"));
  };
  const { body } = await w.save(patchAll(400, DONE));
  assert.deepEqual(body.results.filter((r) => !r.success), []);
  assert.ok(most > 0 && most <= 100, `${most} cards`);
});

test("a slow try that was undone does not use up the time of the next one", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-01T00:00:00Z") });
  const w = manyOrders(3);
  let failed = false;
  w.db.before = (sql) => {
    if (failed) return;
    if (/^\s*UPDATE job_cards SET\s+status/.test(sql)) t.mock.timers.tick(11_000);
    if (/INSERT INTO wip_cascade_log/.test(sql)) {
      failed = true;
      throw new Error("deadlock detected");
    }
  };
  const { body } = await w.save(patchAll(3, DONE));
  assert.deepEqual(body.results.map((r) => r.success), [true, true, true]);
});

test("cards and their stock are stored together: a group that fails half way stores nothing", async () => {
  const w = finishing(250);
  let writes = 0;
  w.db.before = (sql) => {
    if (/^\s*UPDATE job_cards SET\s+status/.test(sql) && ++writes > 2) throw new Error("connection lost");
  };
  const { body } = await w.save(pack(upTo(250)));
  assert.deepEqual([...new Set(body.results.map((r) => r.error))], ["connection lost"]);
  assert.equal(w.count("SELECT COUNT(*) n FROM job_cards WHERE departmentCode = 'PACKING' AND status = 'COMPLETED'"), 0);
  w.db.before = () => {};
  assert.deepEqual((await w.save(pack(upTo(250)))).body.results.filter((r) => !r.success), []);
  assert.equal(w.count("SELECT COUNT(*) n FROM fg_batches"), 250);
});

/** `finishing`, with a warehouse: a Floor and rack A1. */
const racking = (n) => {
  const w = finishing(n);
  w.sqlite.exec(`
    INSERT INTO rack_locations (id, rack, position, status, reserved) VALUES ('floor', 'Floor', '1', 'EMPTY', 0), ('a1', 'A1', '1', 'EMPTY', 0);
    UPDATE production_orders SET salesOrderNo = salesOrderId`);
  return w;
};
const racks = (w) => ({
  cards: w.rows("SELECT id, rackingNumber FROM job_cards WHERE departmentCode = 'PACKING' ORDER BY id").map((r) => `${r.id} ${r.rackingNumber}`),
  orders: w.rows("SELECT id, rackingNumber FROM production_orders ORDER BY id").map((r) => `${r.id} ${r.rackingNumber}`),
  items: w.rows("SELECT rackLocationId, productionOrderId, productName, qty, notes FROM rack_items ORDER BY productionOrderId, id"),
  slots: w.rows("SELECT id, status FROM rack_locations ORDER BY id").map((r) => `${r.id} ${r.status}`),
});
const boxOf = (i, more) => ({ rackLocationId: "floor", productionOrderId: `po${i}`, productName: "P1", qty: 1, notes: `SO so${i}`, ...more });

test("two saves that finish the same orders wait for each other, always in the same order", async () => {
  const w = finishing(3);
  await w.save(pack([2, 0, 1]));
  const locked = w.db.log.findIndex((sql) => /FROM production_orders .* ORDER BY id FOR UPDATE$/.test(sql));
  const firstWrite = w.db.log.findIndex((sql) => /INSERT INTO (fg_units|fg_stock_events|fg_batches)/.test(sql));
  assert.ok(locked >= 0 && locked < firstWrite, `lock at ${locked}, first finished-goods write at ${firstWrite}`);
  const claimed = w.rows("SELECT po_id, wip_key, dept_code FROM rm_consume_marks ORDER BY rowid").map((m) => `${m.po_id}|${m.wip_key}|${m.dept_code}`);
  assert.ok(claimed.length > 2);
  assert.deepEqual(claimed, [...claimed].sort());
});

test("goods finished without a rack land on the Floor, once; a rack already picked stays", async () => {
  const w = racking(4);
  // po1 was racked by hand; po2's box stands on A1 but its card lost the rack.
  w.sqlite.exec(`
    UPDATE job_cards SET rackingNumber = 'A1' WHERE id = 'pk1';
    UPDATE rack_locations SET status = 'OCCUPIED' WHERE id = 'a1';
    INSERT INTO rack_items (rackLocationId, productionOrderId, productName, qty, notes) VALUES ('a1', 'po2', 'P1', 1, 'SO so2')`);
  await w.save(pack(upTo(4)));
  const after = {
    cards: ["pk0 Floor", "pk1 A1", "pk2 Floor", "pk3 Floor"],
    orders: ["po0 Floor", "po1 null", "po2 Floor", "po3 Floor"],
    items: [boxOf(0), boxOf(2), boxOf(3)],
    slots: ["a1 EMPTY", "floor OCCUPIED"],
  };
  assert.deepEqual(racks(w), after);
  for (const { poId, ...fields } of pack(upTo(4))) await w.patch(poId, fields);
  assert.deepEqual(racks(w), after);
});

test("a rack picked by hand while the order finishes is kept", async () => {
  const w = racking(2);
  w.db.before = (sql) => {
    if (/^\s*UPDATE job_cards SET rackingNumber/.test(sql)) w.sqlite.exec("UPDATE job_cards SET rackingNumber = 'A1' WHERE id = 'pk0'");
  };
  await w.save(pack(upTo(2)));
  assert.deepEqual(racks(w).cards, ["pk0 A1", "pk1 Floor"]);
  assert.deepEqual(racks(w).items, [boxOf(1)]);
});

test("the order's other pillows follow the carton to the Floor, unless they have a sticker or a rack", async () => {
  const w = racking(6);
  w.sqlite.exec(`
    ALTER TABLE job_cards ADD COLUMN qr_token TEXT;
    UPDATE production_orders SET salesOrderId = 'so0', salesOrderNo = 'so0', productName = 'Pillow ' || id WHERE id <> 'po4';
    UPDATE production_orders SET salesOrderId = 'so0', salesOrderNo = 'so0', productName = 'Bed' WHERE id = 'po4';
    UPDATE production_orders SET status = 'CANCELLED' WHERE id = 'po5';
    UPDATE job_cards SET qr_token = 't' WHERE id = 'pk2';
    UPDATE job_cards SET rackingNumber = 'A1' WHERE id = 'pk3'`);
  await w.save(pack([0]));
  assert.deepEqual(racks(w).cards, ["pk0 Floor", "pk1 Floor", "pk2 null", "pk3 A1", "pk4 null", "pk5 null"]);
  assert.deepEqual(racks(w).items.map((r) => r.productName), ["Pillow po0", "Pillow po1"]);
});

test("a warehouse write that fails never fails the finish, and costs only its own order", async () => {
  const w = racking(3);
  w.sqlite.exec(`CREATE TRIGGER refuse BEFORE INSERT ON rack_items WHEN NEW.productionOrderId = 'po1'
                 BEGIN SELECT RAISE(ABORT, 'rack refused'); END`);
  const { body } = await w.save(pack(upTo(3)));
  assert.equal(body.movementErrors, undefined);
  assert.equal(finishedGoods(w).lots.length, 3);
  assert.deepEqual(racks(w).cards.filter((r) => !r.startsWith("pk1")), ["pk0 Floor", "pk2 Floor"]);
  assert.deepEqual(racks(w).items, [boxOf(0), boxOf(2)]);
});

test("60 cards go to the Floor in as many statements as 5", async () => {
  const statements = async (n) => {
    const w = racking(n);
    await w.save(pack(upTo(n)));
    assert.equal(w.count("SELECT COUNT(*) n FROM rack_items WHERE rackLocationId = 'floor'"), n);
    return w.db.log.filter((sql) => /rack_locations|rack_items|rackingNumber/.test(sql) && !/SET status = v\./.test(sql)).length;
  };
  assert.equal(await statements(60), await statements(5));
});

/** Run `act` on somebody else's connection: its clock and what fails there are not ours. */
const elsewhere = async (w, act) => {
  const { failure } = w.db;
  const { txBegan } = w.sqlite;
  w.sqlite.txBegan = null;
  await new Promise((ok) => setTimeout(ok, 5));
  await act();
  await new Promise((ok) => setTimeout(ok, 5));
  w.db.failure = failure;
  w.sqlite.txBegan = txBegan;
};

/** Run `act` right after the nth card write of the next save. */
const afterWrite = (w, nth, act) => {
  const prepare = w.db.prepare;
  let writes = 0;
  const spied = (statement) => ({
    ...statement,
    bind: (...args) => spied(statement.bind(...args)),
    all: async () => {
      const answer = await statement.all();
      if (++writes === nth) {
        w.db.prepare = prepare;
        await elsewhere(w, act);
      }
      return answer;
    },
  });
  w.db.prepare = (sql) => (/^\s*UPDATE job_cards SET\s+status/.test(sql) ? spied(prepare(sql)) : prepare(sql));
};
const UNDONE = { status: "WAITING", completedDate: null };

test("what another user saves on a card while a large save runs is kept", async () => {
  const w = manyOrders(250);
  await w.patch("po242", { jobCardId: "jc242", ...DONE });
  afterWrite(w, 1, async () => {
    await w.patch("po240", { jobCardId: "jc240", dueDate: "2027-05-05" });
    await w.patch("po241", { jobCardId: "jc241", pic1Id: "w1" });
    await w.patch("po242", { jobCardId: "jc242", ...UNDONE });
    w.sqlite.exec("UPDATE production_orders SET status = 'ON_HOLD' WHERE id = 'po243'");
  });
  const { body } = await w.save(patchAll(250, DONE));
  assert.deepEqual(body.results.filter((r) => !r.success).map((r) => [r.jobCardId, r.code]), [["jc243", "PO_LOCKED"]]);
  assert.equal(w.card("jc240").dueDate, "2027-05-05");
  assert.equal(w.card("jc241").pic1Id, "w1");
  assert.equal(w.card("jc243").status, "WAITING");
  assert.equal(w.count("SELECT COUNT(*) n FROM job_cards WHERE departmentCode = 'FAB_CUT' AND status = 'COMPLETED'"), 249);
  assert.equal(w.count("SELECT SUM(stockQty) n FROM wip_items"), 249, "the undone card is completed again, stock included");
});

test("a card another user starts while a bulk completion waits for it still gets its stock", async () => {
  const w = manyOrders(2);
  const { allOrNothing } = w.db;
  w.db.allOrNothing = (fn) =>
    allOrNothing(async (tx) => {
      w.db.allOrNothing = allOrNothing; // the other user's save is a transaction too
      await elsewhere(w, () => w.patch("po0", { jobCardId: "jc0", status: "IN_PROGRESS" }));
      return fn(tx);
    });
  await w.save(patchAll(2, DONE));
  assert.deepEqual(w.rows("SELECT code, stockQty FROM wip_items WHERE stockQty <> 0 ORDER BY code").map((r) => r.stockQty), [1, 1]);
  assert.deepEqual(
    w.rows("SELECT to_status FROM wip_cascade_log WHERE job_card_id = 'jc0' ORDER BY applied_at").map((r) => r.to_status),
    ["IN_PROGRESS", "COMPLETED"],
  );
});

test("a change that lands between the read and the write is kept, one card or many", async () => {
  for (const n of [1, 3]) {
    const w = manyOrders(3);
    let landed = false;
    w.db.before = (sql) => {
      if (landed || !/^\s*UPDATE job_cards/.test(sql)) return;
      landed = true;
      w.sqlite.exec("UPDATE job_cards SET dueDate = '2027-05-05', pic2Id = 'w9', pic2Name = 'Other' WHERE id = 'jc0'");
    };
    if (n === 1) assert.equal((await w.patch("po0", { jobCardId: "jc0", pic1Id: "w1" })).status, 200);
    else assert.deepEqual((await w.save(patchAll(n, { pic1Id: "w1" }))).body.results.map((r) => r.success), [true, true, true]);
    const { dueDate, pic1Id, pic2Id } = w.card("jc0");
    assert.deepEqual([dueDate, pic1Id, pic2Id], ["2027-05-05", "w1", "w9"]);
  }
});

// A read refused once is asked again by itself (db-reads.ts askBatch).
for (const [title, refused, errors, statuses] of [
  ["a failed second look costs only the card it was for", [2, 3], ["read refused", null, null], ["WAITING", "COMPLETED", "COMPLETED"]],
  ["a second look refused once costs nothing", [2], [null, null, null], ["COMPLETED", "COMPLETED", "COMPLETED"]],
]) test(title, async () => {
  const w = manyOrders(3);
  w.db.allOrNothing = undefined; // the step-by-step way: in one transaction the group is simply written again
  let reads = 0;
  w.db.before = (sql) => {
    if (/^\s*UPDATE job_cards/.test(sql)) w.sqlite.exec("UPDATE job_cards SET dueDate = '2027-05-05' WHERE id = 'jc0'");
    if (/^\s*SELECT \* FROM job_cards WHERE productionOrderId/.test(sql) && refused.includes(++reads)) throw new Error("read refused");
  };
  const { body } = await w.save(patchAll(3, DONE));
  assert.deepEqual(body.results.map((r) => r.error ?? null), errors);
  assert.deepEqual([0, 1, 2].map((i) => w.card(`jc${i}`).status), statuses);
});

test("a card that changes at every try is refused, and says why", async () => {
  const w = manyOrders(2);
  let minute = 0;
  w.db.before = (sql) => {
    if (/^\s*UPDATE job_cards/.test(sql)) w.sqlite.exec(`UPDATE job_cards SET actualMinutes = ${++minute} WHERE id = 'jc0'`);
  };
  const { body } = await w.save(patchAll(2, DONE));
  assert.deepEqual(body.results.map((r) => r.success), [false, true]);
  assert.match(body.results[0].error, /someone else is changing this card/i);
  assert.equal(w.card("jc0").status, "WAITING");
});

for (const start of [null, 0, 10]) {
  test(`a card undone while its save still runs leaves no stock, and counts when completed again (row at ${start})`, async () => {
    const w = manyOrders(250);
    if (start !== null) {
      await w.patch("po5", { jobCardId: "jc5", ...DONE });
      await w.patch("po5", { jobCardId: "jc5", ...UNDONE });
      w.sqlite.exec(`UPDATE wip_items SET stockQty = ${start}`);
    }
    afterWrite(w, 2, () => w.patch("po5", { jobCardId: "jc5", ...UNDONE }));
    await w.save(patchAll(250, DONE));
    const stock = () => w.rows("SELECT stockQty FROM wip_items WHERE code LIKE 'W5 %'")[0]?.stockQty ?? 0;
    assert.equal(w.card("jc5").status, "WAITING");
    assert.equal(stock(), start ?? 0);
    await w.patch("po5", { jobCardId: "jc5", ...DONE });
    assert.equal(stock(), (start ?? 0) + 1);
  });
}

test("a card undone and done again by someone else while its save runs counts once", async () => {
  const w = manyOrders(250);
  await w.patch("po5", { jobCardId: "jc5", ...DONE });
  await w.patch("po5", { jobCardId: "jc5", ...UNDONE });
  afterWrite(w, 2, async () => {
    await w.patch("po5", { jobCardId: "jc5", ...UNDONE });
    await w.patch("po5", { jobCardId: "jc5", ...DONE });
  });
  await w.save(patchAll(250, DONE));
  assert.deepEqual(w.rows("SELECT stockQty FROM wip_items WHERE code LIKE 'W5 %'"), [{ stockQty: 1 }]);
});

test("Upholstery undone and done again in one save leaves the order stocked in", async () => {
  const run = async (bulk) => {
    const w = world([order(0, { stockedIn: 1 })], upholstered(1));
    w.sqlite.exec("UPDATE sales_orders SET status = 'READY_TO_SHIP'");
    const patches = [UNDONE, DONE].map((fields) => ({ poId: "po0", jobCardId: "jc0", ...fields }));
    if (bulk) await w.save(patches);
    else for (const { poId, ...fields } of patches) await w.patch(poId, fields);
    return [w.rows("SELECT stockedIn FROM production_orders"), w.rows("SELECT status FROM sales_orders")];
  };
  assert.deepEqual(await run(true), [[{ stockedIn: 1 }], [{ status: "READY_TO_SHIP" }]]);
  assert.deepEqual(await run(false), await run(true));
});

test("1000 cards of 9 materials each stay under Postgres's parameter limit", async () => {
  const w = fabricOrders(1000, [1, 0]);
  const codes = each(9, (i) => `M${i}`);
  w.sqlite.prepare("UPDATE bom_templates SET wipComponents = json_set(wipComponents, '$[0].materials', json(?))")
    .run(JSON.stringify(codes.map((code) => ({ code, name: code, inventoryCode: code, qty: 1, unit: "M" }))));
  for (const code of codes) {
    w.sqlite.exec(`
      INSERT INTO raw_materials (id, itemCode, description, baseUOM, itemGroup, isActive, balanceQty) VALUES ('${code}', '${code}', '${code}', 'M', 'FABRIC', 1, 5000);
      INSERT INTO rm_batches (id, rmId, source, receivedDate, originalQty, remainingQty, unitCostSen, created_at)
        VALUES ('b${code}', '${code}', 'GRN', '2026-01-01', 5000, 5000, 100, '2026-01-01')`);
  }
  w.db.before = (sql) => {
    if (sql.split("?").length - 1 > 65_534) throw new Error("MAX_PARAMETERS_EXCEEDED");
  };
  const { body } = await w.save(patchAll(1000, DONE));
  assert.deepEqual(body.results.filter((r) => !r.success || r.movementErrors), []);
  assert.equal(w.count("SELECT COUNT(*) n FROM cost_ledger WHERE type = 'RM_ISSUE'"), 9000);
  assert.deepEqual(w.rows("SELECT DISTINCT remainingQty FROM rm_batches WHERE id LIKE 'bM%'"), [{ remainingQty: 3000 }]);
  assert.equal(w.db.log.filter((sql) => /INTO rm_consume_marks/.test(sql)).length, 1, "no retry");
});

// BUG-2026-12-25-154842: ids of 8 random characters repeat within one large save, and
// against the rows already stored.
for (const [name, build, steps, stored] of [
  ["finished orders", () => {
    const w = fabricOrders(3, [1000, 0]);
    w.sqlite.exec("UPDATE job_cards SET productionTimeMinutes = 30");
    return w;
  }, [patchAll(3, DONE), patchAll(3, DONE).map((p, i) => ({ ...p, jobCardId: `pk${i}` }))], (w) => posted(w)],
  ["consignments", () => consignments("IN_PRODUCTION", 0), [patchAll(4, { dueDate: "2027-01-15" })], (w) => consigned(w)],
]) test(`${name} whose random ids all start with the same 8 characters save without a retry`, async (t) => {
  const run = async () => {
    const w = build();
    for (const patches of steps) {
      const { body } = await w.save(patches);
      assert.deepEqual(body.results.filter((r) => !r.success || r.movementErrors), []);
    }
    return { stored: stored(w), statements: w.db.log };
  };
  const plain = await run();
  const random = crypto.randomUUID.bind(crypto);
  const uuid = t.mock.method(crypto, "randomUUID", () => `deadbeef${random().slice(8)}`);
  const alike = await run();
  assert.ok(uuid.mock.callCount() > 0);
  assert.deepEqual(alike, plain);
});

test("one card whose material cannot be posted costs a few retries, not one per card", async () => {
  const w = fabricOrders(64, [1000, 0]);
  w.sqlite.exec(`CREATE TRIGGER refuse BEFORE INSERT ON cost_ledger WHEN NEW.type = 'RM_ISSUE' AND NEW.refId = 'po40'
                 BEGIN SELECT RAISE(ABORT, 'ledger refused'); END`);
  const { body } = await w.save(patchAll(64, DONE));
  assert.deepEqual(body.results.flatMap((r) => (r.movementErrors ? [[r.jobCardId, r.movementErrors]] : [])), [
    ["jc40", ["Raw material was not taken from stock, so this job is under-costed."]],
  ]);
  assert.equal(w.count("SELECT COUNT(*) n FROM cost_ledger WHERE type = 'RM_ISSUE'"), 63);
  const tries = w.db.log.filter((sql) => /INTO rm_consume_marks/.test(sql)).length;
  assert.ok(tries <= 13, `${tries} tries`);
});

test("an order finished by the first 100 cards takes its material before the cards after them", async () => {
  const w = fabricOrders(101, [200, 1000]);
  w.sqlite.exec(`
    UPDATE production_orders SET completedDate = '2026-10-10' WHERE id = 'po0';
    UPDATE job_cards SET status = 'COMPLETED', completedDate = '2026-11-30' WHERE id = 'jc0'`);
  const [, ...cuts] = patchAll(101, DONE);
  const { body } = await w.save([{ poId: "po0", jobCardId: "pk0", ...DONE }, ...cuts]);
  assert.deepEqual(body.results.filter((r) => !r.success || r.movementErrors), []);
  // 99 cut cards, then po0, share the 200 m at 1.00; the 101st row is in the next 100.
  assert.deepEqual(
    w.rows("SELECT refId, batchId, qty, substr(date, 1, 10) day FROM cost_ledger WHERE type = 'RM_ISSUE' AND refId = 'po0' OR batchId = 'b1' ORDER BY refId"),
    [
      { refId: "po0", batchId: "b0", qty: 2, day: "2026-12-01" },
      { refId: "po100", batchId: "b1", qty: 2, day: new Date().toISOString().slice(0, 10) },
    ],
  );
  assert.equal(w.count("SELECT COUNT(*) n FROM cost_ledger WHERE type = 'RM_ISSUE'"), 101, "each order once");
});

// The fabric belongs to a department without a card, so each order takes it when it
// finishes: 2 m at 1.00, the rest at 2.00. po0 is finished by the first row.
const LEFTOVER = {
  "a card finished last week is ticked again": `
    UPDATE job_cards SET status = 'COMPLETED', completedDate = '2026-11-30' WHERE id = 'jc0'`,
  "a Headboard only order has a Divan card": `
    UPDATE production_orders SET specialOrder = 'Headboard only' WHERE id = 'po0';
    UPDATE job_cards SET wipType = 'DIVAN', wipKey = 'D' WHERE id = 'jc0';
    UPDATE job_cards SET wipType = 'HEADBOARD', wipKey = 'H' WHERE id = 'pk0'`,
};
for (const [name, sql] of Object.entries(LEFTOVER)) {
  test(`an order takes its leftover material when it finishes, not at its last row: ${name}`, async () => {
    const w = fabricOrders(2, [2, 1000]);
    w.sqlite.exec("UPDATE bom_templates SET wipComponents = replace(wipComponents, 'FAB_CUT', 'FOAM')");
    w.sqlite.exec(sql);
    const patches = ["pk0", "jc1", "pk1", "jc0"].map((id) => ({ poId: `po${id.slice(2)}`, jobCardId: id, ...DONE }));
    const { body } = await w.save(patches);
    assert.deepEqual(body.results.map((r) => r.success), [true, true, true, true]);
    assert.deepEqual(material(w).issued.map((r) => [r.refId, r.totalCostSen]), [["po0", 200], ["po1", 400]]);
  });
}

test("material that runs out while an order finishes is reported on the card that finished it", async () => {
  const build = () => {
    const w = finishing(3);
    w.sqlite.exec("UPDATE rm_batches SET remainingQty = CASE id WHEN 'b0' THEN 3 ELSE 0 END");
    return w;
  };
  const w = build();
  const { body } = await w.save(pack(upTo(3)));
  assert.deepEqual(body.results.map((r) => r.movementErrors ?? []), [
    [],
    ["Not enough Fabric in stock — 1 short, so this job is under-costed."],
    ["Not enough Fabric in stock — 2 short, so this job is under-costed."],
  ]);
  assert.equal(finishedGoods(w).lots.length, 3, "the orders still finish");
  const one = build();
  one.sqlite.exec("UPDATE rm_batches SET remainingQty = 0");
  assert.match((await one.patch("po0", { jobCardId: "pk0", ...DONE })).body.movementErrors.join(), /Not enough Fabric in stock — 2 short/);
});

test("undoing the sewing hands the cut back although a cached read says it is still sewn", async () => {
  const w = world(
    [{ id: "po0", salesOrderId: "so", companySOId: "so", productCode: "BED", itemCategory: "BEDFRAME", fabricCode: "F1" }],
    [
      cutCard("cut", "po0", "po0::BED::F1::FAB_CUT", 2),
      ...["hb", "dv"].map((id) => ({ id, productionOrderId: "po0", departmentCode: "FAB_SEW", wipKey: id, wipCode: id, wipLabel: id })),
      ...["hb", "dv"].map((id) => ({ id: `up-${id}`, productionOrderId: "po0", departmentCode: "UPHOLSTERY", sequence: 9, wipKey: id, wipLabel: `U-${id}` })),
    ],
  );
  w.db.cache = new Map();
  const both = (fields) => w.save(["hb", "dv"].map((jobCardId) => ({ poId: "po0", jobCardId, ...fields })));
  await both(DONE);
  assert.deepEqual(cutStock(w), [{ code: "cut (FC)", stockQty: -2 }]);
  await both(UNDONE);
  assert.deepEqual(cutStock(w), [{ code: "cut (FC)", stockQty: 0 }]);
});

test("readiness locks the sales order before its production orders, as the sales order screens do", async () => {
  for (const [w, parent] of [
    [world(each(2, (i) => order(i)), upholstered(2)), "sales_orders"],
    [consignments("IN_PRODUCTION", 0), "consignment_orders"],
  ]) {
    await w.save(patchAll(2, { dueDate: "2027-01-15" }));
    const at = (sql) => w.db.log.findIndex((ran) => sql.test(ran));
    const parentAt = at(new RegExp(`UPDATE ${parent}`));
    assert.ok(parentAt >= 0 && parentAt < at(/SET stockedIn = 1/), parent);
  }
});

test("only rows the server reports saved are painted as saved", () => {
  const patches = [{ jobCardId: "a" }, { jobCardId: "b" }, { jobCardId: "c" }];
  assert.deepEqual([...savedJcIds(patches, [{ success: true }, { success: false }, { success: true }])], ["a", "c"]);
  assert.equal(savedJcIds(patches, undefined).size, 0);
});
