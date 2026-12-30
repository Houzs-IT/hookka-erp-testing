// Every rebuild of a production list counted every piece ever scanned. The open
// lists now count the pieces of the orders they return, so nothing on the sheet
// may lose its "1/2": an order completed in the last 35 days is still listed.
import test from "node:test";
import assert from "node:assert/strict";
import { fetchFilteredPOs, fetchMinimalPOBatches } from "../src/api/routes/production-orders/_helpers.ts";
import { needsSqlite, sqliteD1 } from "./_sqlite-d1.mjs";

const daysAgo = (n) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
const DDL = `
  CREATE TABLE production_orders (id TEXT PRIMARY KEY, orgId TEXT, poNo TEXT, companySOId TEXT, salesOrderId TEXT, companyCOId TEXT,
    consignmentOrderId TEXT, itemCategory TEXT, productCode TEXT, fabricCode TEXT, gapInches REAL, divanHeightInches REAL, legHeightInches REAL, sizeCode TEXT, sizeLabel TEXT, quantity INTEGER, status TEXT, completedDate TEXT, targetEndDate TEXT, created_at TEXT);
  CREATE TABLE job_cards (id TEXT PRIMARY KEY, orgId TEXT, productionOrderId TEXT, departmentCode TEXT, wipKey TEXT, sequence INTEGER,
    status TEXT, dueDate TEXT, completedDate TEXT, wipQty INTEGER);
  CREATE TABLE piece_pics (id INTEGER PRIMARY KEY, orgId TEXT, jobCardId TEXT, pic1Id TEXT);
  CREATE TABLE bom_templates (id TEXT, productCode TEXT, baseModel TEXT, versionStatus TEXT, wipComponents TEXT);`;

function world() {
  const w = sqliteD1(DDL);
  const pieces = (jobCardId, done, waiting = 0, orgId = "hookka") => {
    for (let i = 0; i < done + waiting; i++) w.insert("piece_pics", { orgId, jobCardId, pic1Id: i < done ? "w1" : null });
  };
  const order = (id, status, completedDate, card, done, waiting) => {
    w.insert("production_orders", { id, orgId: "hookka", poNo: id, quantity: 2, status, completedDate, itemCategory: "BEDFRAME", productCode: "T1", created_at: "2026-12-01" });
    for (const dept of ["FOAM", "PACKING"]) {
      w.insert("job_cards", { id: `${id}-${dept}`, orgId: "hookka", productionOrderId: id, departmentCode: dept, wipKey: "K", sequence: 1, status: card, wipQty: 2 });
    }
    pieces(`${id}-FOAM`, done, waiting);
  };
  order("open", "IN_PROGRESS", null, "WAITING", 1, 1);
  order("openCardDone", "IN_PROGRESS", null, "COMPLETED", 2);
  order("doneLately", "COMPLETED", daysAgo(10), "COMPLETED", 2);
  order("doneLongAgo", "COMPLETED", daysAgo(60), "COMPLETED", 2);
  order("noScan", "PENDING", null, "WAITING", 0, 2);
  // Another organisation's scan on the same card id is never counted.
  pieces("open-FOAM", 5, 0, "other");
  const counted = [];
  const DB = {
    ...w.DB,
    prepare: (sql) => {
      if (/DISTINCT ON/.test(sql) || !/\b(production_orders|job_cards|piece_pics)\b/.test(sql)) {
        const none = { bind: () => none, all: async () => ({ results: [] }), first: async () => null, run: async () => ({}) };
        return none;
      }
      const s = w.DB.prepare(sql);
      if (!/"piecesDone"/.test(sql)) return s;
      const out = { bind: (...a) => (s.bind(...a), out), all: async () => { const r = await s.all(); counted.push(...r.results.map((x) => x.jobCardId)); return r; } };
      return out;
    },
  };
  return { DB, counted, order };
}
const done = (list) => Object.fromEntries(list.map((o) => [o.id, o.jobCards.find((j) => j.departmentCode === "FOAM").piecesDone ?? 0]));

for (const dept of ["FOAM", null]) {
  test(`the open list ${dept ?? "of all departments"} keeps every count it shows, and reads no other`, needsSqlite, async () => {
    const { DB, counted } = world();
    const list = await fetchFilteredPOs(DB, "hookka", null, true, false, true, dept, null, null, null, true);
    assert.deepEqual(done(list), { open: 1, openCardDone: 2, doneLately: 2, noScan: 0 });
    assert.deepEqual(counted.sort(), ["doneLately-FOAM", "open-FOAM", "openCardDone-FOAM"], "the order of 60 days ago is not counted");
  });
}

test("sticker reads count the pieces of the asked orders only", needsSqlite, async () => {
  const { DB, counted } = world();
  const list = await fetchFilteredPOs(DB, "hookka", null, true, false, true, null, null, null, null, false, ["doneLongAgo"]);
  assert.deepEqual(done(list), { doneLongAgo: 2 });
  assert.deepEqual(counted, ["doneLongAgo-FOAM"]);
});

test("a list past 3000 orders keeps the one count for all, with the same figures", needsSqlite, async () => {
  const { DB, order } = world();
  for (let i = 0; i < 3000; i++) order(`old${i}`, "COMPLETED", daysAgo(90), "COMPLETED", i % 3);
  const sql = [];
  const spy = { ...DB, prepare: (q) => { if (/"piecesDone"/.test(q)) sql.push(q); return DB.prepare(q); } };
  const list = [];
  for await (const part of fetchMinimalPOBatches(spy, "hookka", null, true, false, true, null)) list.push(...part);
  const got = done(list);
  assert.equal(list.length, 3005);
  assert.equal(got.open, 1);
  assert.equal(got.old2, 2);
  assert.equal(sql.length, 1);
  assert.doesNotMatch(sql[0], /FROM job_cards/);
});
