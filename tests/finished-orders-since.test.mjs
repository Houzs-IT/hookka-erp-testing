// Production revenue of a period is read from the orders worked on since its first
// day. It must be exactly what the pass over every Upholstery card says.
import test from "node:test";
import assert from "node:assert/strict";
import { openPackDb } from "./_worker-pack-db.mjs";
import { hasSqlite } from "./_spare-wip-db.mjs";
import { FINISHED_PRODUCTION_ORDERS_CTE, FINISHED_PRODUCTION_ORDERS_SINCE_CTE, loadProductionRevenue } from "../src/api/lib/production-revenue.ts";
import { collectCapacitySamples } from "../src/api/lib/planning-adaptive-capacity.ts";

const onPg = !!process.env.PG_TEST_URL;
const skip = hasSqlite ? {} : { skip: "node:sqlite requires Node 22+" };
const DAY0 = Date.UTC(2025, 2, 1);
const day = (n) => new Date(DAY0 + n * 86_400_000).toISOString().slice(0, 10);

function dice(seed) {
  let s = seed;
  return () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
}
const quote = (v) => (v === null ? "NULL" : typeof v === "number" ? v : `'${v}'`);
const insert = (db, table, cols, rows) => rows.length && db.raw.exec(`INSERT INTO ${table} (${cols.join(", ")}) VALUES ${rows.map((r) => `(${r.map(quote).join(", ")})`).join(", ")}`);

/** Sixty days of orders: with and without a combined card, one of its cards reopened
 *  (its old day kept or gone) and finished again, cancelled, without an order. */
function fill(db, seed, orders = 70) {
  const roll = dice(seed);
  const pick = (list) => list[Math.floor(roll() * list.length)];
  const pos = [], cards = [];
  for (let o = 0; o < orders; o++) {
    const kind = pick(["so", "so", "so", "co", "none"]);
    const category = pick(["SOFA", "BEDFRAME", "ACCESSORY"]);
    const combined = roll() < 0.4;
    const around = Math.floor(roll() * 50);
    const lines = kind === "none" ? 1 : 1 + Math.floor(roll() * 4);
    for (let l = 0; l < lines; l++) {
      const id = `po-${o}-${l}`;
      const qty = 1 + Math.floor(roll() * 3);
      pos.push([id, `N-${o}-${l}`, kind === "so" ? `so-${o}` : null, kind === "co" ? `co-${o}` : null, l + 1, roll() < 0.15 ? "ACCESSORY" : category, qty, pick(["IN_PROGRESS", "COMPLETED", "COMPLETED", "CANCELLED"]), "Shop", "hookka", `P-${l}`]);
      // Combined: the first line's cards cover the lines without any, and the cards of
      // a line that has its own decide with them.
      if (!combined || l === 0 || roll() < 0.35) {
        for (let k = 0; k < 1 + Math.floor(roll() * 3); k++) {
          const done = roll() < 0.85;
          const on = day(around + Math.floor(roll() * 10)) + (roll() < 0.1 ? "T17:30:00.000Z" : "");
          cards.push([`${id}-u${k}`, id, "UPHOLSTERY", 5, done ? pick(["COMPLETED", "TRANSFERRED"]) : "WAITING", combined ? pick(["A+B", "A"]) : "A", combined ? qty + Math.floor(roll() * 2) : qty, (done ? roll() < 0.96 : roll() < 0.3) ? on : null, 30]);
        }
      }
      // Another department's later day decides nothing here.
      cards.push([`${id}-p`, id, "PACKING", 6, "COMPLETED", "A", qty, day(around + 12), 7]);
    }
  }
  insert(db, "production_orders", ["id", "po_no", "sales_order_id", "consignment_order_id", "line_no", "item_category", "quantity", "status", "customer_name", "org_id", "product_code"], pos);
  insert(db, "job_cards", ["id", "production_order_id", "department_code", "sequence", "status", "wip_label", "wip_qty", "completed_date", "est_minutes"], cards);
  insert(db, "products", ["id", "code", "name", "category", "base_price_sen"], [0, 1, 2, 3].map((l) => [`p-${l}`, `P-${l}`, `Item ${l}`, "SOFA", 10_000 + l * 777]));
  return cards;
}
const rows = async (db, sql, ...args) => (await db.prepare(sql).bind(...args).all()).results;
const sorted = (list) => list.map((r) => JSON.stringify(r)).sort();
const PERIODS = [[0, 60], [0, 0], [10, 10], [10, 30], [30, 31], [45, 60], [61, 70]];
const LIST = `SELECT per_po.productionOrderId AS "po", per_po.unit_completed_at AS "at" FROM per_po JOIN production_orders po ON po.id = per_po.productionOrderId`;

test("the orders finished in a period are the same from the cards since its first day as from every card", { ...skip, timeout: 240_000 }, async () => {
  let compared = 0, covered = 0;
  for (const seed of onPg ? [1, 2, 3] : [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) {
    const db = openPackDb();
    const own = new Set(fill(db, seed).filter((c) => c[2] === "UPHOLSTERY").map((c) => c[1]));
    const every = await rows(db, `WITH ${FINISHED_PRODUCTION_ORDERS_CTE} ${LIST}`);
    covered += every.filter((r) => !own.has(r.po)).length;
    for (const [a, b] of PERIODS) {
      // As text, the way loadProductionRevenue asks; and by day, the way the operations report does.
      const text = every.filter((r) => r.at >= day(a) && r.at <= day(b));
      const byDay = every.filter((r) => r.at.slice(0, 10) >= day(a) && r.at.slice(0, 10) <= day(b));
      compared += byDay.length;
      assert.deepEqual(sorted(await rows(db, `WITH ${FINISHED_PRODUCTION_ORDERS_SINCE_CTE} ${LIST} WHERE per_po.unit_completed_at >= ? AND per_po.unit_completed_at <= ?`, day(a), day(a), day(b))), sorted(text), `seed ${seed}, ${day(a)} to ${day(b)}`);
      assert.deepEqual(sorted(await rows(db, `WITH ${FINISHED_PRODUCTION_ORDERS_SINCE_CTE} ${LIST} WHERE substr(per_po.unit_completed_at::text, 1, 10) >= ? AND substr(per_po.unit_completed_at::text, 1, 10) <= ?`, day(a), day(a), day(b))), sorted(byDay), `by day, seed ${seed}, ${day(a)} to ${day(b)}`);
    }
  }
  assert.ok(compared > 400, `only ${compared} orders compared`);
  assert.ok(covered > 20, `only ${covered} orders finished by a combined card`);
});

test("finished, reopened, finished again: the order books on the last day only", skip, async () => {
  const db = openPackDb();
  insert(db, "production_orders", ["id", "po_no", "line_no", "item_category", "quantity", "status", "org_id"], [["po-1", "N-1", 1, "SOFA", 1, "IN_PROGRESS", "hookka"]]);
  insert(db, "job_cards", ["id", "production_order_id", "department_code", "sequence", "status", "wip_qty", "completed_date"], [["a", "po-1", "UPHOLSTERY", 1, "COMPLETED", 1, day(3)], ["b", "po-1", "UPHOLSTERY", 1, "COMPLETED", 1, day(5)]]);
  const finished = async (from, to) => (await rows(db, `WITH ${FINISHED_PRODUCTION_ORDERS_SINCE_CTE} ${LIST} WHERE per_po.unit_completed_at >= ? AND per_po.unit_completed_at <= ?`, day(from), day(from), day(to))).map((r) => r.at);
  assert.deepEqual(await finished(5, 5), [day(5)]);
  assert.deepEqual(await finished(4, 9), [day(5)], "the card finished before the period still counts as done");
  db.raw.exec("UPDATE job_cards SET status = 'WAITING' WHERE id = 'b'");
  assert.deepEqual(await finished(0, 9), [], "a reopened card that kept its day");
  db.raw.exec(`UPDATE job_cards SET status = 'COMPLETED', completed_date = '${day(8)}' WHERE id = 'b'`);
  assert.deepEqual(await finished(0, 7), []);
  assert.deepEqual(await finished(8, 8), [day(8)]);
});

test("the revenue rows of a period are the rows of all time on those days", { skip: onPg ? false : "LATERAL needs Postgres (npm run test:pg)", timeout: 240_000 }, async () => {
  const db = openPackDb();
  fill(db, 21);
  const every = await loadProductionRevenue(db, "2000-01-01", "2999-12-31", "hookka");
  assert.ok(every.length > 40 && every.some((r) => r.totalPriceSen > 0));
  for (const [a, b] of PERIODS) {
    // "to" is compared as text: a last day written with a time of day was never in it.
    const got = await loadProductionRevenue(db, day(a), day(b), "hookka");
    const late = every.filter((r) => r.date === day(b)).length - got.filter((r) => r.date === day(b)).length;
    assert.ok(late >= 0);
    assert.deepEqual(sorted(got.filter((r) => r.date !== day(b))), sorted(every.filter((r) => r.date >= day(a) && r.date < day(b))), `${day(a)} to ${day(b)}`);
  }
});

test("a period's revenue binds its first day before anything else", async () => {
  const seen = [];
  const db = { prepare: (sql) => { const st = { bind: (...args) => (seen.push({ sql, args }), st), all: async () => ({ results: [] }), first: async () => null, run: async () => ({}) }; return st; }, batch: async () => [] };
  await loadProductionRevenue(db, "2025-03-01", "2025-03-31", "org-1");
  const asked = seen.filter((s) => /per_po AS \(/.test(s.sql));
  assert.equal(asked.length, 1);
  assert.match(asked[0].sql, /completedDate >= \?/, "reads the cards since the first day only");
  assert.deepEqual(asked[0].args, ["2025-03-01", "org-1", "2025-03-01", "2025-03-31"]);
});

test("a department's daily minutes: the condition for the index leaves no day out", { ...skip, timeout: 120_000 }, async () => {
  const db = openPackDb();
  const cards = fill(db, 31);
  for (const [a, b] of [[0, 60], [10, 11], [20, 40]]) {
    const want = {};
    for (const [, , dept, , status, , qty, on, est] of cards) {
      const d = on?.slice(0, 10);
      if (!["COMPLETED", "TRANSFERRED"].includes(status) || !d || d < day(a) || d >= day(b) || new Date(`${d}T00:00:00Z`).getUTCDay() === 0) continue;
      (want[dept] ??= {})[d] = (want[dept][d] ?? 0) + est * qty;
    }
    const got = await collectCapacitySamples(db, day(b), day(a), new Set());
    for (const dept of ["UPHOLSTERY", "PACKING"]) {
      assert.deepEqual([...(got.get(dept)?.daily ?? [])].sort(), Object.values(want[dept] ?? {}).sort(), `${dept} ${day(a)} to ${day(b)}`);
    }
  }
  const asked = [];
  await collectCapacitySamples({ prepare: (sql) => ({ bind: (...args) => (asked.push([sql, args]), { all: async () => ({ results: [] }) }) }) }, "2025-04-01", "2025-03-01", new Set());
  assert.match(asked[0][0], /AND jc\.completedDate >= \?/, "a condition idx_job_cards_completed_date can use");
  assert.deepEqual(asked[0][1], ["2025-03-01", "2025-03-01", "2025-04-01"]);
});
