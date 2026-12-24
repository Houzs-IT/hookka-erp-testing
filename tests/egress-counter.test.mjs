import test from "node:test";
import assert from "node:assert/strict";

const { EgressMeter, meteredSql, resultBytes, sqlTable } = await import("../src/api/lib/egress.ts");
const { summariseEgress, routeShape } = await import("../src/api/lib/egress-summary.ts");
const { SupabaseAdapter } = await import("../src/api/lib/supabase-compat.ts");
const { timingMiddleware } = await import("../src/api/lib/observability.ts");

const card = (i) => ({ id: `jc-${i}`, status: i % 2 ? "COMPLETED" : "WAITING", qty: i, due: null, done: new Date(0), note: "x".repeat(i % 40) });
const cards = (n) => Array.from({ length: n }, (_, i) => card(i));

/** A postgres.js stand-in: unsafe, begin, savepoint. */
function fakeSql(answer) {
  const tx = { unsafe: async (q, p) => answer(q, p), savepoint: async (fn) => fn(tx) };
  return { unsafe: async (q, p) => answer(q, p), begin: async (fn) => fn(tx) };
}

test("the size is the cells plus the wire overhead, and a sample of a long list lands close", () => {
  assert.equal(resultBytes([{ a: "hello", b: 12, c: null, d: true }]), 7 + (4 + 5) + (4 + 2) + 4 + (4 + 1));
  const rows = cards(30_000);
  const exact = rows.reduce((sum, r) => sum + resultBytes([r]), 0);
  assert.ok(Math.abs(resultBytes(rows) - exact) / exact < 0.05, `${resultBytes(rows)} against ${exact}`);
  assert.equal(resultBytes([]), 0);
  assert.equal(resultBytes(undefined), 0);
});

test("a parsed JSON column counts, one stored list of 5,000 orders included", () => {
  const body = { data: cards(5_000) };
  const real = JSON.stringify(body).length;
  const got = resultBytes([{ body }]);
  assert.ok(Math.abs(got - real) / real < 0.25, `${got} against ${real}`);
});

test("a long result is sampled, not walked: no second copy in memory", () => {
  let read = 0;
  const rows = Array.from({ length: 50_000 }, () => Object.defineProperty({}, "v", { enumerable: true, get: () => (read++, "abc") }));
  resultBytes(rows);
  assert.ok(read <= 200, `read ${read} cells`);
});

test("the table is the first one named", () => {
  assert.equal(sqlTable("WITH x AS (SELECT * FROM job_cards) SELECT * FROM x JOIN production_orders p ON true"), "job_cards");
  assert.equal(sqlTable('select * from "public"."sales_orders"'), "sales_orders");
  assert.equal(sqlTable("UPDATE fg_units SET a = 1"), "fg_units");
  assert.equal(sqlTable("SELECT NOW()"), "-");
});

test("results pass through unchanged on every road: all, first, run, batch, transaction", async () => {
  const rows = Object.assign(cards(3), { count: 3 });
  const points = [];
  const meter = new EgressMeter((p) => points.push(p));
  const db = new SupabaseAdapter(meteredSql(fakeSql(() => rows), meter));
  assert.equal((await db.prepare("SELECT * FROM job_cards").all()).results, rows);
  assert.equal(await db.prepare("SELECT * FROM job_cards").first(), rows[0]);
  assert.equal((await db.prepare("UPDATE job_cards SET a = ?").bind(1).run()).meta.changes, 3);
  assert.equal((await db.batch([db.prepare("SELECT * FROM job_cards")]))[0].results, rows);
  await db.transaction(async (tx) => {
    assert.equal((await tx.prepare("SELECT * FROM job_cards").all()).results, rows);
    assert.equal((await tx.batch([tx.prepare("SELECT * FROM job_cards")]))[0].results, rows);
  });
  assert.equal(meter.finish(), 6 * resultBytes(rows));
});

test("a failing query still fails with its own error, a failing count fails nothing", async () => {
  const meter = new EgressMeter(() => { throw new Error("metrics down"); });
  const bad = new SupabaseAdapter(meteredSql(fakeSql(() => { throw new Error("column nope"); }), meter));
  await assert.rejects(bad.prepare("SELECT nope FROM a").all(), /column nope/);
  const trap = [Object.defineProperty({}, "v", { enumerable: true, get() { throw new Error("no"); } })];
  assert.equal((await new SupabaseAdapter(meteredSql(fakeSql(() => trap), meter)).prepare("SELECT v FROM a").all()).results, trap);
  meter.add("SELECT * FROM a", cards(5_000));
  assert.ok(meter.finish() > 64 * 1024);
});

test("tables under 64 KB stay in the total; large reads after the response are reported late, at most 40", () => {
  const points = [];
  const meter = new EgressMeter((p) => points.push(p));
  meter.add("SELECT * FROM small", cards(3));
  for (let i = 0; i < 60; i++) meter.add("SELECT * FROM many_times", cards(60));
  meter.finish();
  assert.deepEqual(points.map((p) => [p.table, p.queries, p.late]), [["many_times", 60, false]]);
  for (let i = 0; i < 50; i++) meter.add("SELECT * FROM job_cards", cards(5_000));
  meter.add("SELECT * FROM small", cards(3));
  assert.equal(points.length, 41);
  assert.ok(points.slice(1).every((p) => p.late && p.table === "job_cards"));
});

test("a request writes its bytes, its large tables and which site it ran on", async () => {
  for (const [host, site] of [["hookka-erp-testing.pages.dev", "production"], ["staging.hookka-erp-testing.pages.dev", "staging"]]) {
    const written = [];
    const vars = {};
    const c = {
      req: { url: `https://${host}/api/production-orders`, method: "GET", header: () => undefined },
      res: new Response("{}"),
      env: { ENVIRONMENT: "production", ERP_METRICS: { writeDataPoint: (d) => written.push(d) } },
      set: (k, v) => { vars[k] = v; },
      get: (k) => vars[k],
    };
    await timingMiddleware(c, async () => { vars.egressMeter.add("SELECT * FROM job_cards", cards(5_000)); });
    const req = written.find((d) => d.blobs[0] === "req");
    const table = written.find((d) => d.blobs[0] === "egress");
    assert.equal(req.blobs[6], site);
    assert.equal(req.doubles[4], resultBytes(cards(5_000)));
    assert.deepEqual(table.blobs, ["egress", "/api/production-orders", "job_cards", site, ""]);
    assert.equal(table.doubles[1], 5_000);
  }
});

test("the summary joins ids into one line and adds late reads to their route once", () => {
  assert.equal(routeShape("/api/sales-orders/so-21566d4b/edit"), "/api/sales-orders/:id/edit");
  assert.equal(routeShape("/api/v1/items"), "/api/v1/items");
  const s = summariseEgress(
    [{ route: "/api/sales-orders/so-1", bytes: 100, hits: 1 }, { route: "/api/sales-orders/so-2", bytes: "50", hits: "2" }, { route: "/api/health", bytes: 0, hits: 9 }],
    [{ route: "/api/sales-orders/so-1", tbl: "sales_orders", late: "", bytes: 90, rowsRead: 4 }, { route: "/api/list", tbl: "job_cards", late: "late", bytes: 1000, rowsRead: 7 }],
  );
  assert.equal(s.totalBytes, 1150);
  assert.deepEqual(s.byRoute, [{ route: "/api/list", bytes: 1000, hits: 0 }, { route: "/api/sales-orders/:id", bytes: 150, hits: 3 }]);
  assert.deepEqual(s.byTable[0], { table: "job_cards", bytes: 1000, rows: 7, topRoute: "/api/list" });
});
