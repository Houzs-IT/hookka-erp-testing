// ---------------------------------------------------------------------------
// dept-revenue.test.mjs — /dashboard Department Revenue + Bedframe/Sofa split
// (src/api/lib/dept-revenue.ts, owner 2026-10-15).
//
// "正常来说，如果我一套沙发卖 2000，我有几个部门，在整个部门汇总里可能就会算到
//  18000。也就是每一个部门都会有相同的 revenue" — every department books the
// full order value, on the Production (UPHOLSTERY) rule.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  summarizeDeptRevenue,
  countSets,
  allocateDocsByCategory,
  productionByCategory,
  revenueBuckets,
  weekMonday,
  DEPT_REVENUE_ORDER,
} from "../src/api/lib/dept-revenue.ts";

const days = ["2026-10-01", "2026-10-02"];
const same = (d) => d;

test("a RM 2,000 sofa through 9 departments books RM 2,000 in EACH — RM 18,000 across them", () => {
  const sofaDepts = ["FAB_CUT", "FAB_SEW", "WOOD_CUT", "FOAM", "FIBRE", "FRAMING", "WEBBING", "UPHOLSTERY", "PACKING"];
  const rows = sofaDepts.map((deptCode) => ({ deptCode, date: "2026-10-01", category: "SOFA", totalSen: 200000 }));
  const out = summarizeDeptRevenue(rows, days, same);
  const booked = out.filter((d) => d.period.total > 0);
  assert.equal(booked.length, 9);
  for (const d of booked) {
    assert.equal(d.period.sofa, 200000);
    assert.equal(d.period.total, 200000);
  }
  assert.equal(out.reduce((s, d) => s + d.period.total, 0), 1800000);
  // A department the order never went through books nothing (here Foam Cutting).
  assert.equal(out.find((d) => d.code === "FOAM_CUTTING").period.total, 0);
});

test("every production department is listed in flow order, even at zero", () => {
  const out = summarizeDeptRevenue([], days, same);
  assert.deepEqual(out.map((d) => d.code), DEPT_REVENUE_ORDER.map((d) => d.code));
  assert.equal(out.find((d) => d.code === "FOAM").label, "Foam Bonding");
});

test("department rows bucket by day and split Bedframe / Sofa", () => {
  const rows = [
    { deptCode: "FAB_CUT", date: "2026-10-01", category: "BEDFRAME", totalSen: 50000 },
    { deptCode: "FAB_CUT", date: "2026-10-02", category: "SOFA", totalSen: 120000 },
  ];
  const fc = summarizeDeptRevenue(rows, days, same).find((d) => d.code === "FAB_CUT");
  assert.deepEqual([fc.period.bedframe, fc.period.sofa, fc.period.total], [50000, 120000, 170000]);
  assert.equal(fc.byBucket[0].bedframe, 50000);
  assert.equal(fc.byBucket[1].sofa, 120000);
});

test("an unknown department code that booked revenue is appended, not dropped", () => {
  const out = summarizeDeptRevenue([{ deptCode: "QC", date: "2026-10-01", category: "SOFA", totalSen: 1 }], days, same);
  assert.equal(out[out.length - 1].code, "QC");
});

test("the Production line by category is exactly the UPHOLSTERY department", () => {
  const rows = [
    { deptCode: "UPHOLSTERY", date: "2026-10-01", category: "SOFA", totalSen: 300 },
    { deptCode: "UPHOLSTERY", date: "2026-10-01", category: "ACCESSORY", totalSen: 7 },
    { deptCode: "PACKING", date: "2026-10-01", category: "SOFA", totalSen: 999 },
  ];
  const p = productionByCategory(rows, days, same);
  assert.deepEqual([p[0].sofa, p[0].accessory, p[0].total], [300, 7, 307]);
});

test("SO / invoice totals are allocated by line share and sum to the document total to the sen", () => {
  // One SO of 1,000.01 (header total incl. charges) with a bedframe line 300 and a sofa line 700.
  const lines = [
    { docId: "so1", day: "2026-10-01", docTotalSen: 100001, category: "BEDFRAME", lineSen: 30000 },
    { docId: "so1", day: "2026-10-01", docTotalSen: 100001, category: "SOFA", lineSen: 70000 },
  ];
  const [d1] = allocateDocsByCategory(lines, days, same);
  assert.equal(d1.bedframe, 30000);
  assert.equal(d1.sofa, 70001); // last bucket absorbs rounding
  assert.equal(d1.total, 100001);
  assert.equal(d1.bedframe + d1.sofa + d1.accessory + d1.unclassified, d1.total);
});

test("a document with no categorised / positive lines is Unclassified, never guessed as Bedframe", () => {
  const lines = [
    { docId: "inv1", day: "2026-10-02", docTotalSen: 5000, category: null, lineSen: 5000 },
    { docId: "inv2", day: "2026-10-02", docTotalSen: 800, category: null, lineSen: 0 },
  ];
  const [, d2] = allocateDocsByCategory(lines, days, same);
  assert.equal(d2.bedframe, 0);
  assert.equal(d2.unclassified, 5800);
  assert.equal(d2.total, 5800);
});

test("revenue buckets match the Revenue chart: days of a month, 12 Monday weeks for all-time", () => {
  const running = revenueBuckets("2026-10", "2026-10-15");
  assert.equal(running.from, "2026-10-01");
  assert.equal(running.to, "2026-10-15");
  assert.equal(running.buckets.length, 15);
  const past = revenueBuckets("2026-09", "2026-10-15");
  assert.equal(past.to, "2026-09-30");
  assert.equal(past.buckets.length, 30);
  const all = revenueBuckets("all", "2026-10-15"); // a Thursday
  assert.equal(all.buckets.length, 12);
  assert.equal(all.buckets[11], "2026-10-12");
  assert.equal(all.to, "2026-10-18");
  assert.equal(weekMonday("2026-10-18"), "2026-10-12"); // Sunday → previous Monday
  assert.equal(all.bucketOf("2026-10-14"), "2026-10-12");
});

test("the department SQL keeps the Production Revenue gate (all cards done, full value × qty)", () => {
  const src = readFileSync(resolve(process.cwd(), "src/api/lib/dept-revenue.ts"), "utf8");
  assert.match(src, /GROUP BY productionOrderId, departmentCode/);
  assert.match(src, /CASE WHEN MIN\(CASE WHEN [\s\S]*?THEN 1 ELSE 0 END\) > 0/);
  assert.match(src, /\$\{PRODUCTION_ORDER_UNIT_PRICE_SQL\}/);
  assert.match(src, /\* po\.quantity AS total_sen/);
  assert.match(src, /WHERE po\.orgId = \?/);
});

// ---- Sets: bedframe = every SKU × qty (owner 2026-11-20, replacing HK-0148 pairing), sofa 1 set = 1 order.
const bf = (bedPiece, qty, orderKey = "SO-1") => ({ deptCode: "UPHOLSTERY", date: "2026-10-01", category: "BEDFRAME", totalSen: 1, qty, orderKey, bedPiece });
const sf = (orderKey, qty = 1) => ({ deptCode: "UPHOLSTERY", date: "2026-10-01", category: "SOFA", totalSen: 1, qty, orderKey });

test("sets: a full bedframe (HB + divan) PO is one set per unit", () => {
  assert.deepEqual(countSets([bf("SET", 1)]), { bedframe: 1, sofa: 0, total: 1, hbOnly: 0, divanOnly: 0, unknown: 0 });
});

test("sets: quantity above 1 counts every unit of a full bedframe", () => {
  assert.equal(countSets([bf("SET", 3)]).bedframe, 3);
});

test("sets: every bedframe SKU counts × qty, headboard-only and divan-only too (owner 2026-11-20 「床架就是1个sku算一个」)", () => {
  const c = countSets([bf("HB", 2), bf("DIVAN", 1, "SO-2"), bf("UNKNOWN", 1, "SO-3")]);
  assert.deepEqual([c.bedframe, c.total, c.hbOnly, c.divanOnly, c.unknown], [4, 4, 0, 0, 0]);
});

test("sets: a sofa order with several lines / pieces is ONE set; two orders are two", () => {
  assert.equal(countSets([sf("SO-9", 2), sf("SO-9"), sf("SO-9")]).sofa, 1);
  assert.equal(countSets([sf("SO-9"), sf("CO-4")]).sofa, 2);
});

test("sets: accessories make no sets; total = bedframe + sofa", () => {
  const acc = { deptCode: "UPHOLSTERY", date: "2026-10-01", category: "ACCESSORY", totalSen: 1, qty: 5, orderKey: "SO-7" };
  assert.deepEqual([countSets([acc, bf("SET", 2), sf("SO-8")]).total], [3]);
});

test("sets per department follow the same rows (and buckets) as its revenue", () => {
  const rows = [
    { ...bf("SET", 1), deptCode: "FAB_CUT", date: "2026-10-01" },
    { ...sf("SO-5"), deptCode: "FAB_CUT", date: "2026-10-02" },
    { ...sf("SO-5"), deptCode: "FAB_CUT", date: "2026-10-02" },
  ];
  const fc = summarizeDeptRevenue(rows, days, same).find((d) => d.code === "FAB_CUT");
  assert.equal(fc.sets.total, 2);
  assert.deepEqual(fc.setsByBucket.map((s) => s.total), [1, 1]);
  const wc = summarizeDeptRevenue(rows, days, same).find((d) => d.code === "WOOD_CUT");
  assert.equal(wc.sets.total, 0);
});

test("one rule for every department: a combined card covers its sibling modules (owner 2026-11-17)", () => {
  const src = readFileSync(resolve(process.cwd(), "src/api/lib/dept-revenue.ts"), "utf8");
  assert.match(src, /order_dept AS \(/);
  // No department is singled out: the rule is keyed by department, not FAB_CUT.
  assert.doesNotMatch(src, /departmentCode = 'FAB_CUT'/);
  assert.match(src, /cj\.wipLabel LIKE '%\+%' OR cj\.wipQty > cpo\.quantity/);
  assert.match(src, /AND od\.category = spo\.itemCategory/);
  assert.match(src, /NOT EXISTS \(SELECT 1 FROM job_cards sj\s+WHERE sj\.productionOrderId = spo\.id AND sj\.departmentCode = od\.dept\)/);
  assert.match(src, /WHERE od\.done_at IS NOT NULL\s+AND spo\.status <> 'CANCELLED'/);
  assert.match(src, /FROM dept_done\s+WHERE done_at IS NOT NULL[\s\S]*FROM days d\s+JOIN priced p ON p\.po_id = d\.po_id/);
});
