// What each department finished per day (Scan page, Floor Live, dashboards): counted
// from the orders worked on lately, it must say exactly what one pass over every
// job card says; and one kept copy serves everybody.
import test from "node:test";
import assert from "node:assert/strict";
import { openPackDb } from "./_worker-pack-db.mjs";
import { hasSqlite } from "./_spare-wip-db.mjs";
import { DEPT_DONE_CTES, DEPT_DONE_SINCE_CTES, loadDeptRevenue } from "../src/api/lib/dept-revenue.ts";
import { deptCompletedByDay, loadDeptCompletedByDay, loadUpholsterySofaSets } from "../src/api/lib/dept-completed.ts";
import { cached, invalidate } from "../src/api/lib/kv-cache.ts";

const skip = hasSqlite ? {} : { skip: "node:sqlite requires Node 22+" };
const DEPTS = ["FAB_CUT", "FAB_SEW", "WOOD_CUT", "FOAM", "UPHOLSTERY", "PACKING"];
const dayBefore = (n) => new Date(Date.now() + 8 * 3600_000 - n * 86_400_000).toISOString().slice(0, 10);

/** A repeatable random number, 0 to 1. */
function dice(seed) {
  let s = seed;
  return () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
}
const quote = (v) => (v === null ? "NULL" : typeof v === "number" ? v : `'${v}'`);
const insert = (db, table, cols, rows) => rows.length && db.raw.exec(`INSERT INTO ${table} (${cols.join(", ")}) VALUES ${rows.map((r) => `(${r.map(quote).join(", ")})`).join(", ")}`);

/** Orders of every kind the rule knows: half done, reopened, cancelled, made with a
 *  combined card, without an order, done weeks ago with one card done today. */
function fill(db, seed, orders = 60) {
  const roll = dice(seed);
  const pick = (list) => list[Math.floor(roll() * list.length)];
  const pos = [];
  const cards = [];
  for (let o = 0; o < orders; o++) {
    const kind = pick(["so", "so", "so", "co", "none"]);
    const category = pick(["SOFA", "SOFA", "BEDFRAME", "ACCESSORY"]);
    const lastDay = Math.floor(roll() * 40);
    const combined = roll() < 0.35 ? pick(DEPTS) : null;
    const lines = kind === "none" ? 1 : 1 + Math.floor(roll() * 4);
    for (let l = 0; l < lines; l++) {
      const id = `po-${seed}-${o}-${l}`;
      const qty = 1 + Math.floor(roll() * 3);
      pos.push([id, `SO-${o}-0${l}`, kind === "so" ? `so-${o}` : null, kind === "co" ? `co-${o}` : null, l + 1, roll() < 0.1 ? "ACCESSORY" : category, qty, pick(["IN_PROGRESS", "IN_PROGRESS", "COMPLETED", "CANCELLED"]), `Shop ${o % 7}`, "hookka"]);
      for (const [i, dept] of DEPTS.entries()) {
        if (dept === combined && l > 0) continue; // the first line's card covers this one
        for (let k = 0; k < (roll() < 0.2 ? 2 : 1); k++) {
          if (roll() < 0.08) continue; // the item does not go there
          const done = roll() < 0.8;
          const on = done && roll() > 0.03 ? dayBefore(Math.min(40, lastDay + Math.floor(roll() * 9))) + (roll() < 0.05 ? "T09:30:00.000Z" : "") : null;
          cards.push([`${id}-${i}-${k}`, id, dept, i, done ? pick(["COMPLETED", "TRANSFERRED"]) : pick(["WAITING", "IN_PROGRESS"]), dept === combined ? "Part A+Part B" : "Part A", dept === combined ? qty + 1 : qty, on]);
        }
      }
    }
  }
  insert(db, "production_orders", ["id", "po_no", "sales_order_id", "consignment_order_id", "line_no", "item_category", "quantity", "status", "customer_name", "org_id"], pos);
  insert(db, "job_cards", ["id", "production_order_id", "department_code", "sequence", "status", "wip_label", "wip_qty", "completed_date"], cards);
}

const rows = async (db, sql, ...args) => (await db.prepare(sql).bind(...args).all()).results;
const sorted = (list) => list.map((r) => JSON.stringify(r)).sort();
const SINCE = [0, 1, 7, 20, 60];

test("the days since a day are counted the same from the orders worked on since then as from every card", { ...skip, timeout: 240_000 }, async () => {
  let days = 0;
  for (const seed of [1, 2, 3, 4, 5, 6]) {
    const db = openPackDb();
    fill(db, seed);
    const every = await loadDeptCompletedByDay(db, "hookka");
    const everySet = await loadUpholsterySofaSets(db, "hookka", "2000-01-01", "2999-12-31");
    const everyDone = await rows(db, `WITH ${DEPT_DONE_CTES} SELECT productionOrderId AS "po", departmentCode AS "dept", substr(done_at::text, 1, 10) AS "day" FROM dept_done WHERE done_at IS NOT NULL`);
    for (const n of SINCE) {
      const since = dayBefore(n);
      const want = every.filter((d) => d.date >= since);
      days += want.length;
      assert.deepEqual(sorted(await loadDeptCompletedByDay(db, "hookka", since)), sorted(want), `count, seed ${seed}, ${n} days`);
      assert.deepEqual(
        sorted(await rows(db, `WITH ${DEPT_DONE_SINCE_CTES} SELECT productionOrderId AS "po", departmentCode AS "dept", substr(done_at::text, 1, 10) AS "day" FROM dept_done WHERE done_at IS NOT NULL AND substr(done_at::text, 1, 10) >= ?`, since, since)),
        sorted(everyDone.filter((d) => d.day >= since)), `finished departments, seed ${seed}, ${n} days`);
      assert.deepEqual(sorted(await loadUpholsterySofaSets(db, "hookka", since, dayBefore(0))), sorted(everySet.filter((s) => s.day >= since)), `sofa sets, seed ${seed}, ${n} days`);
    }
  }
  assert.ok(days > 300, `only ${days} department days compared`);
});

test("the revenue rows of a period are the same whatever day the orders are read from", { skip: process.env.PG_TEST_URL ? false : "LATERAL needs Postgres (npm run test:pg)", timeout: 240_000 }, async () => {
  const db = openPackDb();
  fill(db, 11);
  const every = await loadDeptRevenue(db, "hookka", "2000-01-01", "2999-12-31");
  assert.ok(every.length > 100);
  for (const n of SINCE) {
    const [from, to] = [dayBefore(n), dayBefore(Math.floor(n / 3))];
    assert.deepEqual(sorted(await loadDeptRevenue(db, "hookka", from, to)), sorted(every.filter((r) => r.date >= from && r.date <= to)), `${n} days`);
  }
});

/** A request as the routes see it, with a KV that lives in memory. */
function request(db, kv = new Map()) {
  const behind = [];
  return {
    env: { SESSION_CACHE: { get: async (k) => (kv.has(k) ? JSON.parse(kv.get(k)) : null), put: async (k, v) => void kv.set(k, v), delete: async (k) => void kv.delete(k) } },
    var: { DB: db },
    executionCtx: { waitUntil: (p) => void behind.push(p) },
    /** Everything the request left running, and what that left running. */
    async settle() { while (behind.length) await behind.shift(); },
  };
}

test("one kept copy: a refresh counts the last week, the pass over every card runs once an hour", { ...skip, timeout: 120_000 }, async (t) => {
  // Noon in Malaysia: run at 23:58, the three minutes below used to end on another day.
  const start = Date.parse(`${dayBefore(0)}T04:00:00Z`);
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const db = openPackDb();
  fill(db, 21);
  const seen = { every: 0, week: 0 };
  const prepare = db.prepare;
  db.prepare = (sql) => {
    if (sql.includes("sofa_sets AS (")) seen[sql.includes("orders_since") ? "week" : "every"]++;
    return prepare(sql);
  };
  const live = async () => sorted(await loadDeptCompletedByDay({ prepare }, "hookka"));
  const c = request(db);
  assert.deepEqual(sorted(await deptCompletedByDay(c, "hookka")), await live());
  await c.settle();
  assert.deepEqual(seen, { every: 1, week: 1 });
  await deptCompletedByDay(c, "hookka");
  assert.deepEqual(seen, { every: 1, week: 1 }, "within two minutes nothing is counted");

  // A department finishes an order; an old day is corrected as well.
  const before = await live();
  insert(db, "production_orders", ["id", "po_no", "sales_order_id", "line_no", "item_category", "quantity", "status", "org_id"], [["po-new", "SO-NEW-01", "so-new", 1, "BEDFRAME", 5, "IN_PROGRESS", "hookka"]]);
  insert(db, "job_cards", ["id", "production_order_id", "department_code", "sequence", "status", "wip_qty", "completed_date"], [["new-1", "po-new", "FOAM", 1, "COMPLETED", 5, dayBefore(0)], ["new-2", "po-new", "WOOD_CUT", 0, "COMPLETED", 5, dayBefore(30)]]);
  t.mock.timers.setTime(start + 3 * 60_000);
  assert.deepEqual(sorted(await deptCompletedByDay(c, "hookka")), before, "the old copy answers at once");
  await c.settle();
  assert.deepEqual(seen, { every: 1, week: 2 }, "only the last week was counted again");
  const now = await deptCompletedByDay(c, "hookka");
  const of = (list, dept, day) => list.find((d) => d.dept === dept && d.date === day)?.bedframeUnits ?? 0;
  const truth = await loadDeptCompletedByDay({ prepare }, "hookka");
  assert.equal(of(now, "FOAM", dayBefore(0)), of(truth, "FOAM", dayBefore(0)), "today's work is in");
  assert.equal(of(now, "WOOD_CUT", dayBefore(30)), of(truth, "WOOD_CUT", dayBefore(30)) - 5, "an older day waits for the hourly pass");

  // The five-minute job, an hour later: both copies are new before it answers.
  t.mock.timers.setTime(start + 64 * 60_000);
  assert.deepEqual(sorted(await deptCompletedByDay(c, "hookka", { awaitStale: true })), await live());
  assert.deepEqual(seen, { every: 2, week: 3 });
});

test("thirty phones that meet an old copy together start one refresh, not thirty", async (t) => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const c = request(null);
  let ran = 0;
  let fails = false;
  const ask = () => cached(c, "one-refresh", 120, async () => { ran++; if (fails) throw new Error("database busy"); return ran; });
  assert.equal(await ask(), 1);
  await c.settle();
  t.mock.timers.setTime(start + 121_000);
  assert.deepEqual(new Set(await Promise.all(Array.from({ length: 30 }, ask))), new Set([1]));
  await c.settle();
  assert.equal(ran, 2);
  assert.equal(await ask(), 2);

  // One that failed does not keep the next request from trying.
  t.mock.timers.setTime(start + 250_000);
  fails = true;
  assert.equal(await ask(), 2);
  await c.settle();
  fails = false;
  assert.equal(await ask(), 2);
  await c.settle();
  assert.equal(await ask(), 4);

  // After a save the kept copy is gone and the next reader waits for the new one.
  await invalidate(c, "one-refresh");
  assert.equal(await ask(), 5);
});

test("a phone that has just saved gets a count made since then; only the last week is counted for it", { ...skip, timeout: 120_000 }, async (t) => {
  const start = Date.parse(`${dayBefore(0)}T04:00:00Z`);
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const db = openPackDb();
  fill(db, 31);
  const seen = { every: 0, week: 0 };
  let refused = false;
  const prepare = db.prepare;
  db.prepare = (sql) => {
    if (sql.includes("sofa_sets AS (")) {
      if (refused) throw new Error("database gave no answer");
      seen[sql.includes("orders_since") ? "week" : "every"]++;
    }
    return prepare(sql);
  };
  const c = request(db);
  const of = (list) => list.find((d) => d.dept === "FOAM" && d.date === dayBefore(0))?.bedframeUnits ?? 0;
  const before = of(await deptCompletedByDay(c, "hookka"));
  await c.settle();
  assert.deepEqual(seen, { every: 1, week: 1 });

  // The copy was made after this save: it is used as it is.
  assert.equal(of(await deptCompletedByDay(c, "hookka", { notBefore: start - 5_000 })), before);
  assert.deepEqual(seen, { every: 1, week: 1 });

  // Half a minute later a department finishes an order.
  t.mock.timers.setTime(start + 30_000);
  insert(db, "production_orders", ["id", "po_no", "sales_order_id", "line_no", "item_category", "quantity", "status", "org_id"], [["po-new", "SO-NEW-01", "so-new", 1, "BEDFRAME", 5, "IN_PROGRESS", "hookka"]]);
  insert(db, "job_cards", ["id", "production_order_id", "department_code", "sequence", "status", "wip_qty", "completed_date"], [["new-1", "po-new", "FOAM", 1, "COMPLETED", 5, dayBefore(0)]]);
  const savedAt = start + 30_000;
  assert.equal(of(await deptCompletedByDay(c, "hookka")), before, "without it, the kept copy as before");

  // The database does not answer: an error, and the kept copy is left alone.
  refused = true;
  await assert.rejects(() => deptCompletedByDay(c, "hookka", { notBefore: savedAt }), /no answer/);
  assert.equal(of(await deptCompletedByDay(c, "hookka")), before);
  refused = false;

  t.mock.timers.setTime(savedAt + 2_000);
  assert.equal(of(await deptCompletedByDay(c, "hookka", { notBefore: savedAt })), before + 5);
  assert.deepEqual(seen, { every: 1, week: 2 }, "counted again once, the last week only");
  // The next phone with the same moment, and everybody else, read that copy.
  assert.equal(of(await deptCompletedByDay(c, "hookka", { notBefore: savedAt })), before + 5);
  assert.equal(of(await deptCompletedByDay(c, "hookka")), before + 5);
  await c.settle();
  assert.deepEqual(seen, { every: 1, week: 2 });
});
