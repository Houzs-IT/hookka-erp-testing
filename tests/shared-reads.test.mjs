// ---------------------------------------------------------------------------
// The Cash Flow forecast reads each table once (owner 2026-12-21 「改快」).
// MEASURED on prod that day: every month shown worked out its own aging from
// the same tables, 263 queries / 79 s for November, and December was cut off
// (503), so its stored copy could not be rebuilt and Upcoming never showed.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sharedReads } from "../src/api/lib/shared-reads.ts";
import { receiptsAfter, receiptsAheadOf } from "../src/api/lib/aging-as-at.ts";

const read = (p) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");

function fakeDb(answer = () => [{ n: 1 }]) {
  const ran = [];
  const st = (sql, args) => ({
    bind: (...a) => st(sql, a),
    all: async () => { ran.push(sql); return { results: answer(sql, args), success: true }; },
    first: async () => { ran.push(sql); return answer(sql, args)[0] ?? null; },
    run: async () => { ran.push(sql); return { success: true }; },
  });
  return { ran, prepare: (sql) => st(sql, []), batch: async () => { ran.push("batch"); return []; } };
}

test("the same question is asked once; other SQL or other parameters are their own", async () => {
  const raw = fakeDb((_sql, args) => [{ args }]);
  const db = sharedReads(raw);
  const q = (a) => db.prepare("SELECT x FROM t WHERE a = ?").bind(a).all();
  const [a, b, c] = await Promise.all([q(1), q(1), q(2)]);
  assert.deepEqual(a.results, [{ args: [1] }]);
  assert.deepEqual(b.results, a.results);
  assert.deepEqual(c.results, [{ args: [2] }]);
  assert.equal(raw.ran.length, 2);
  a.results.pop();
  assert.equal((await q(1)).results.length, 1, "each caller has its own array");
  assert.equal(sharedReads(db), db, "sharing twice is sharing once");
});

test("a write goes through every time and forgets what was read; CREATE IF NOT EXISTS runs once", async () => {
  const raw = fakeDb();
  const db = sharedReads(raw);
  const sel = () => db.prepare("SELECT n FROM t").first();
  await sel(); await sel();
  await db.prepare("CREATE TABLE IF NOT EXISTS t (n INT)").run();
  await db.prepare("CREATE TABLE IF NOT EXISTS t (n INT)").run();
  assert.equal(raw.ran.length, 2);
  await db.prepare("INSERT INTO t VALUES (?)").bind(1).run();
  await db.prepare("INSERT INTO t VALUES (?)").bind(1).run();
  await sel();
  assert.equal(raw.ran.length, 5, "two inserts and a fresh read");
  await db.batch([]);
  await sel();
  assert.equal(raw.ran.length, 7, "a batch forgets too");
});

test("a failed read is not kept", async () => {
  let fail = true;
  const db = sharedReads(fakeDb(() => { if (fail) throw new Error("down"); return [{ n: 7 }]; }));
  await assert.rejects(db.prepare("SELECT n FROM t").first(), /down/);
  fail = false;
  assert.deepEqual(await db.prepare("SELECT n FROM t").first(), { n: 7 });
});

test("month after month shares one read of the receipts, each keeping its own dates", async () => {
  const rows = [
    { date: "2026-10-31", status: "CLEARED", allocations: JSON.stringify([{ invoiceId: "i", amount: 100 }]), customer_id: "c", receipt_number: "A" },
    { date: "2026-11-01", status: "CLEARED", allocations: JSON.stringify([{ invoiceId: "i", amount: 20 }]), customer_id: "c", receipt_number: "B" },
    { date: "2026-11-15", status: "CLEARED", allocations: JSON.stringify([{ invoiceId: "i", amount: 3 }]), customer_id: "c", receipt_number: "C" },
    { date: null, status: "CLEARED", allocations: JSON.stringify([{ invoiceId: "i", amount: 5000 }]), customer_id: "c", receipt_number: "D" },
  ];
  const raw = fakeDb(() => rows);
  const db = sharedReads(raw);
  assert.equal((await receiptsAfter(db, "2026-10-01")).get("i"), 123);
  assert.equal((await receiptsAfter(db, "2026-11-01")).get("i"), 3, "dated on the day itself is not after it");
  assert.equal((await receiptsAfter(db, "2026-12-01")).size, 0);
  assert.equal(raw.ran.length, 1);
  const ahead = await receiptsAheadOf(db, "2026-11-01", new Map([["i", "2026-12-05"]]));
  assert.deepEqual(ahead.get("c").items.map((x) => x.no), ["A", "B"], "dated by the day, a row with no date on neither side");
});

test("both forecasts run on shared reads, the plain statement does not; no read per trade-finance draw", () => {
  const api = read("src/api/routes/accounting.ts");
  assert.match(api, /\{ var: \{ DB: opts\?\.forecast \? sharedReads\(db\) : db \} \}/);
  const at = api.indexOf("async function bsForecastResponse(");
  assert.match(api.slice(at, at + 400), /const db = sharedReads\(c\.var\.DB\);/);
  const ag = api.slice(api.indexOf("async function computeAgingData("), api.indexOf('app.post("/aging"'));
  assert.doesNotMatch(ag, /supplier_payments WHERE paymentNo = \?/);
  assert.match(ag, /SELECT DISTINCT paymentNo, supplierName FROM supplier_payments/);
});

// The Financial Dashboard's stored copy stood at 18 Dec 2026: 205 queries / 69 s
// live, longer than the background rebuild is given (owner 2026-12-21 「改快」).
test("the Financial Dashboard runs on shared reads, its months and cards side by side", () => {
  const api = read("src/api/routes/accounting.ts");
  const at = api.indexOf('app.get("/dashboard"');
  const body = api.slice(at, api.indexOf("\n});", at));
  assert.match(body, /const db = sharedReads\(c\.var\.DB\);/);
  assert.match(body, /const windowsDash = new Map\(await Promise\.all\(/);
  assert.equal(body.match(/computePnlWindow\(/g).length, 1);
  assert.ok(body.indexOf("const cfStatementsDash =") < body.indexOf("await loadMaterialCostData("), "cash flow starts before the material replay");
  assert.ok(body.indexOf("const prodRevDash =") < body.indexOf("await loadMaterialCostData("), "production revenue too");
  assert.match(body, /cfStatementsDash\.catch\(/, "an early failure is not left unhandled");
  assert.match(body, /for \(const st of await cfStatementsDash\)/, "and still fails the request where it is used");
});
