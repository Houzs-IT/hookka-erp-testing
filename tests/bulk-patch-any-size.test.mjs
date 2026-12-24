// ---------------------------------------------------------------------------
// bulk-patch-any-size.test.mjs — "Apply due date / completion / PIC" with any
// number of cards ticked, in one request.
//
// Runs the real routes on an in-memory SQLite built from migrations/, so any
// way of writing the save (row by row or grouped) is judged by what it stored.
// Not covered: Postgres-only SQL, Hyperdrive, KV throttling, real latency.
//
// RED = what "done" means. Delete the marker when the feature lands.
// GUARD = holds today and must still hold afterwards.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { register } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));

const { Hono } = await import("hono");
const routes = (await import("../src/api/routes/production-orders.ts")).default;

const RED = { todo: "bulk-patch still has the 50 cap and one loopback request per row" };
const MANY = 386;
// 30 s browser timeout / 17 ms per statement (prod, 12 single-order reads, 2026-12-24)
// = 1,764 in a row on the one connection. Half of that leaves room for slow queries.
const MAX_TRIPS = 882;

function schemaDb() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.function("NOW", () => new Date().toISOString());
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
    ALTER TABLE wip_items ADD COLUMN org_id TEXT NOT NULL DEFAULT 'hookka';
    CREATE UNIQUE INDEX uniq_wip_items_org_code ON wip_items (org_id, code);
  `);
  return sqlite;
}

// D1-shaped wrapper. trips = client/server round trips on Postgres:
// one per statement, plus BEGIN and COMMIT for a batch (supabase-compat.ts).
// Self-apply DDL and its catalog reads run once per isolate: skipped, uncounted.
function d1(sqlite) {
  const db = {
    trips: 0,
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
        db.trips++;
        const st = sqlite.prepare(sql);
        if (isRead || /\bRETURNING\b/i.test(sql)) {
          const results = st.all(...args);
          return { success: true, results, meta: { changes: results.length } };
        }
        return { success: true, results: [], meta: { changes: Number(st.run(...args).changes) } };
      };
      const bound = (args) => ({
        exec: () => exec(args),
        bind: (...a) => bound(a.map((v) => (v === undefined ? null : typeof v === "boolean" ? Number(v) : v))),
        all: async () => exec(args),
        run: async () => exec(args),
        first: async () => exec(args).results[0] ?? null,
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
  };
  return db;
}

function world(orders, cards) {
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
  app.route("/api/production-orders", routes);

  return {
    db,
    kvPuts,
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
        const res = await app.request(
          "http://local.test/api/production-orders/bulk-patch",
          { method: "POST", headers: { Cookie: role }, body: JSON.stringify({ patches }) },
          env,
          ctx,
        );
        await Promise.allSettled(pending);
        return { status: res.status, body: await res.json() };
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
  test(`RED ${name}: ${MANY} cards save in one request, each with its history row`, RED, async () => {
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

  test(`RED ${name}: ${MANY} cards stay within ${MAX_TRIPS} database statements`, RED, async () => {
    const w = manyOrders(MANY);
    const { status, body } = await w.save(patchAll(MANY, fields));
    assert.equal(status, 200, body.error);
    assert.ok(w.db.trips <= MAX_TRIPS, `${w.db.trips} statements`);
  });
}

test("RED no row goes out as its own HTTP request", RED, async () => {
  const w = manyOrders(3);
  await w.save(patchAll(3, { dueDate: "2027-01-15" }));
  assert.equal(w.loopbacks, 0);
});

test("RED the list-cache version is written once per save, not once per row", RED, async () => {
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

test("GUARD a later step is refused while the earlier step is open", async () => {
  const w = twoSteps();
  const { body } = await w.save([done("frame")]);
  const [r] = body.results;
  assert.equal(r.success, false);
  assert.equal(r.code, "UPSTREAM_INCOMPLETE");
  assert.deepEqual(r.blockedBy.map((b) => b.id), ["cut"]);
  assert.equal(r.canSelfUnlock, true);
  assert.equal(w.card("frame").status, "WAITING");
});

test("GUARD earlier step then later step, same order, same save: both complete", async () => {
  const w = twoSteps();
  const { body } = await w.save([done("cut"), done("frame")]);
  assert.deepEqual(body.results.map((r) => r.success), [true, true]);
  assert.equal(w.card("frame").status, "COMPLETED");
});

test("GUARD one bad row fails alone, and results keep the request order", async () => {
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

test("GUARD a read-only user is refused and nothing is saved", async () => {
  const w = manyOrders(2);
  const { status } = await w.save(patchAll(2, { dueDate: "2027-01-15" }), "READ_ONLY");
  assert.equal(status, 403);
  assert.equal(w.card("jc0").dueDate, null);
});
