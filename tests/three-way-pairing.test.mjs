// ---------------------------------------------------------------------------
// three-way-pairing.test.mjs — BUG-2026-12-01-712.
//
// GET /api/three-way-match/by-po keyed PO lines by supplier SKU / description
// and GRN / PI lines by material code, so the keys never met: every item
// split into a "GRN 0, Match" row and a "PO 0, Variance" row, and the footer
// showed false over-billed / under-delivered sums (21 of the 25 newest
// received POs on prod, 2026-12-01). Now one row per PO line, paired by id,
// then a checked legacy position, then code, then name. The per-row verdict
// is the EXISTING desktop rule, unchanged (MATCH / VARIANCE; nothing
// received or billed counts as matched) — owner 2026-12-01. These pins also
// prove the REAL variances still show. Made-up data, modelled on PO-2611-066.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // Native type-stripping handles it on newer Node.
}
const { pairThreeWay, threeWaySummary } = await import(
  pathToFileURL(resolve(process.cwd(), "src/api/lib/three-way-pairing.ts")).href
);

const po = (id, code, sku, name, quantity, unitPriceSen, extra = {}) => ({
  id, materialCode: code, supplierSKU: sku, materialName: name, quantity, unitPriceSen, totalSen: quantity * unitPriceSen, materialCategory: "", unit: "PCS", ...extra,
});
const grn = (extra) => ({ id: null, poItemId: null, poItemIndex: null, materialCode: "", materialName: "", acceptedQty: 0, unitPrice: 0, ...extra });
const pi = (extra) => ({ poItemId: null, grnItemId: null, materialCode: "", materialName: "", qty: 0, unitPriceSen: 0, lineTotalSen: 0, ...extra });
const by = (rows) => Object.fromEntries(rows.map((r) => [r.poItemId ?? `${r.kind}:${r.materialCode}`, r]));

test("BUG-712: PO SKU 'OST- BN 629' vs GRN code 'BN 629' with po_item_id → ONE row, Match", () => {
  const rows = pairThreeWay(
    [po("p1", "BN 629", "OST- BN 629", "Webbing BN 629", 10, 1800)],
    [grn({ id: 11, poItemId: "p1", materialCode: "BN 629", acceptedQty: 10, unitPrice: 1800 })],
    [pi({ poItemId: "p1", materialCode: "BN 629", qty: 10, unitPriceSen: 1800, lineTotalSen: 18000 })],
  );
  assert.equal(rows.length, 1, "no PO-only / GRN-only split");
  assert.equal(rows[0].status, "MATCH");
  assert.deepEqual([rows[0].poQty, rows[0].grnQty, rows[0].piQty], [10, 10, 10]);
  const sum = threeWaySummary(rows);
  assert.deepEqual([sum.overBilledSen, sum.underDeliveredSen], [0, 0], "no false footer alarms");
});

test("BUG-712: even without any ids, the material code pairs (the SKU never was the key)", () => {
  const rows = pairThreeWay(
    [po("p1", "BN 629", "OST- BN 629", "Webbing", 10, 1800)],
    [grn({ materialCode: "bn-629", acceptedQty: 10, unitPrice: 1800 })],
    [pi({ materialCode: "BN 629", qty: 10, unitPriceSen: 1800, lineTotalSen: 18000 })],
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "MATCH");
});

test("BUG-712: a legacy GRN whose stale index points at another material pairs by code, not by the index", () => {
  // Like GRN-IMPORT-PI-2606-002: poItemIndex 0 but the line is the 2nd material.
  const rows = pairThreeWay(
    [po("pa", "FOAM-A", "", "Foam A", 5, 1000), po("pb", "GLUE-B", "", "Glue B", 6, 9561)],
    [grn({ id: 21, poItemIndex: 0, materialCode: "GLUE-B", acceptedQty: 6, unitPrice: 9561 })],
    [],
  );
  const r = by(rows);
  assert.equal(r.pa.grnQty, 0, "the index did not pull Glue onto Foam");
  assert.equal(r.pb.grnQty, 6);
  // Desktop rule: nothing received / nothing billed counts as matched.
  assert.equal(r.pa.status, "MATCH");
  assert.equal(r.pb.status, "MATCH", "received in full at the PO price, not yet billed");
  // …and a legacy index that DOES agree is used.
  const ok = pairThreeWay([po("pa", "FOAM-A", "", "Foam A", 5, 1000)], [grn({ poItemIndex: 0, materialCode: "FOAM-A", acceptedQty: 5, unitPrice: 1000 })], []);
  assert.equal(ok[0].grnQty, 5);
});

test("BUG-712: one material on two PO lines at two prices → two rows, each with its own qty", () => {
  const P = [po("p1", "MAT-X", "", "Fabric X", 10, 1800), po("p2", "MAT-X", "", "Fabric X", 5, 1900)];
  // With ids: exact.
  const withIds = by(pairThreeWay(P,
    [grn({ id: 1, poItemId: "p1", materialCode: "MAT-X", acceptedQty: 10, unitPrice: 1800 }), grn({ id: 2, poItemId: "p2", materialCode: "MAT-X", acceptedQty: 5, unitPrice: 1900 })],
    [pi({ grnItemId: "1", materialCode: "MAT-X", qty: 10, unitPriceSen: 1800, lineTotalSen: 18000 }), pi({ grnItemId: "2", materialCode: "MAT-X", qty: 5, unitPriceSen: 1900, lineTotalSen: 9500 })]));
  assert.deepEqual([withIds.p1.grnQty, withIds.p1.piQty, withIds.p1.status], [10, 10, "MATCH"]);
  assert.deepEqual([withIds.p2.grnQty, withIds.p2.piQty, withIds.p2.status], [5, 5, "MATCH"]);
  // Code only (legacy): fills in PO order, surplus to the last line.
  const legacy = by(pairThreeWay(P, [grn({ materialCode: "MAT-X", acceptedQty: 12, unitPrice: 1800 })], []));
  assert.deepEqual([legacy.p1.grnQty, legacy.p2.grnQty], [10, 2]);
  assert.equal(legacy.p1.status, "MATCH");
  assert.equal(legacy.p2.status, "VARIANCE", "desktop rule: 2 of 5 received is a qty variance");
});

test("BUG-712: real variances still flag", () => {
  const over = pairThreeWay([po("p1", "A", "", "A", 10, 1800)], [grn({ poItemId: "p1", materialCode: "A", acceptedQty: 12, unitPrice: 1800 })], []);
  assert.equal(over[0].status, "VARIANCE");
  assert.equal(over[0].qtyVarianceVsPo, 2);

  const price = pairThreeWay([po("p1", "A", "", "A", 10, 1800)],
    [grn({ poItemId: "p1", materialCode: "A", acceptedQty: 10, unitPrice: 1800 })],
    [pi({ poItemId: "p1", materialCode: "A", qty: 10, unitPriceSen: 1900, lineTotalSen: 19000 })]);
  assert.equal(price[0].status, "VARIANCE");
  assert.equal(price[0].piVsPoSenVariance, 1000);
  assert.equal(threeWaySummary(price).overBilledSen, 1000);

  // PO-2611-066's sofa glue: billed 6, received 0.
  const glue = by(pairThreeWay(
    [po("pf", "FOAM", "", "Foam", 4, 1000), po("pg", "SG 1133", "", "Sofa glue", 6, 9561)],
    [grn({ poItemId: "pf", materialCode: "FOAM", acceptedQty: 4, unitPrice: 1000 })],
    [pi({ poItemId: "pf", materialCode: "FOAM", qty: 4, unitPriceSen: 1000, lineTotalSen: 4000 }), pi({ poItemId: "pg", materialCode: "SG 1133", qty: 6, unitPriceSen: 9561, lineTotalSen: 57366 })],
  ));
  assert.equal(glue.pf.status, "MATCH");
  // Paired on its own row now (not split into a PO-only and a PI-only row).
  assert.deepEqual([glue.pg.poQty, glue.pg.grnQty, glue.pg.piQty], [6, 0, 6]);
  // Desktop rule (kept, flagged for review): the invoice is judged against the
  // PO, and "nothing received" counts as matched — so the row reads MATCH.
  // The footer still shows the RM 573.66 as under-delivered.
  assert.equal(glue.pg.status, "MATCH");
  assert.equal(threeWaySummary(Object.values(glue)).underDeliveredSen, 57366);
  assert.equal(threeWaySummary(Object.values(glue)).overBilledSen, 0);
});

test("BUG-712: only MATCH / VARIANCE — the existing desktop statuses", () => {
  const rows = pairThreeWay([po("p1", "A", "", "A", 10, 100), po("p2", "B", "", "B", 3, 100), po("p3", "C", "", "C", 4, 100)],
    [grn({ poItemId: "p1", materialCode: "A", acceptedQty: 10, unitPrice: 100 }), grn({ poItemId: "p3", materialCode: "C", acceptedQty: 1, unitPrice: 100 })], []);
  const r = by(rows);
  assert.equal(r.p1.status, "MATCH", "received in full, not yet billed");
  assert.equal(r.p2.status, "MATCH", "desktop rule: not received yet counts as matched (flagged for review)");
  assert.equal(r.p3.status, "VARIANCE", "desktop rule: partly received is a variance");
  for (const x of rows) assert.ok(["MATCH", "VARIANCE"].includes(x.status));
  for (const x of rows) assert.equal("reasons" in x || "kind" in x, false, "no new response fields beyond poItemId");
});

test("BUG-712: a line that matches no PO line is its own variance row", () => {
  const rows = pairThreeWay([po("p1", "A", "", "A", 1, 100)],
    [grn({ poItemId: "p1", materialCode: "A", acceptedQty: 1, unitPrice: 100 }), grn({ materialCode: "ZZZ", materialName: "Stray", acceptedQty: 2, unitPrice: 50 })],
    [pi({ poItemId: "p1", materialCode: "A", qty: 1, unitPriceSen: 100, lineTotalSen: 100 }), pi({ materialCode: "Q9", materialName: "Mystery", qty: 1, unitPriceSen: 70, lineTotalSen: 70 })]);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((r) => [r.poItemId, r.materialCode, r.status]), [["p1", "A", "MATCH"], [null, "ZZZ", "VARIANCE"], [null, "Q9", "VARIANCE"]]);
});

test("BUG-712: fabric keeps the desktop rule — the 2% is a flag, not part of the verdict", () => {
  const fab = { materialCategory: "FABRIC" };
  const rows = pairThreeWay([po("p1", "F", "", "Fabric", 100, 1000, fab)],
    [grn({ poItemId: "p1", materialCode: "F", acceptedQty: 101.5, unitPrice: 1000 })],
    [pi({ poItemId: "p1", materialCode: "F", qty: 101.5, unitPriceSen: 1000, lineTotalSen: 101500 })]);
  assert.equal(rows[0].status, "VARIANCE");
  assert.equal(rows[0].fabricVariancePct, 1.5);
  assert.equal(rows[0].fabricFlagged, false, "within 2%: not flagged");
  const far = pairThreeWay([po("p1", "F", "", "Fabric", 100, 1000, fab)], [grn({ poItemId: "p1", materialCode: "F", acceptedQty: 105, unitPrice: 1000 })], []);
  assert.equal(far[0].status, "VARIANCE");
  assert.equal(far[0].fabricFlagged, true);
});

test("BUG-712: the route uses the pairing, PO_ITEMS_ORDER, and keeps the desktop invoice set", async () => {
  const { readFileSync } = await import("node:fs");
  const SRC = readFileSync(resolve(process.cwd(), "src/api/routes/three-way-match.ts"), "utf8");
  assert.match(SRC, /const lines = pairThreeWay\(/);
  assert.match(SRC, /WHERE purchaseOrderId = \?\s*\n\s*\$\{PO_ITEMS_ORDER\}/);
  // Invoice status is not filtered — the pre-branch desktop behaviour (flagged, not changed).
  assert.doesNotMatch(SRC, /pi\.status, ''\) <> 'CANCELLED'/);
  assert.match(SRC, /COALESCE\(NULLIF\(pii\.po_id, ''\), pi\.purchaseOrderId\) = \?/);
  assert.doesNotMatch(SRC, /deriveMatCode/);
  const LIB = readFileSync(resolve(process.cwd(), "src/api/lib/three-way-pairing.ts"), "utf8");
  // The verdict is the pre-branch desktop rule, verbatim.
  assert.match(LIB, /r\.piQty === 0 \? true : Math\.abs\(r\.piVsPoQtyVariance\) < QTY_TOL && r\.piVsPoSenVariance === 0/);
  assert.match(LIB, /r\.grnQty === 0 \? true : Math\.abs\(r\.qtyVarianceVsPo\) < QTY_TOL && r\.senVarianceVsPo === 0/);
  assert.match(LIB, /r\.status = grnMatched && piMatched \? "MATCH" : "VARIANCE";/);
});

// ---- split rounding ------------------------------------------------------------------------------------------------
// Reported 2026-12-01: an RM 2.01 invoice line split across two PO lines of the
// same material became RM 1.01 + RM 1.01 = RM 2.02 (each half rounded up on its
// own). A split must always sum back to the line's amount, to the sen.
const twoLines = (q1, q2, code = "SPLIT") => [po("s1", code, "", "Split item", q1, 100), po("s2", code, "", "Split item", q2, 100)];

test("split rounding: RM 2.01 across two PO lines stays RM 2.01", () => {
  const rows = pairThreeWay(twoLines(1, 1), [], [pi({ materialCode: "SPLIT", qty: 2, unitPriceSen: 100.5, lineTotalSen: 201 })]);
  const r = by(rows);
  assert.equal(r.s1.piLineSen + r.s2.piLineSen, 201);
  assert.deepEqual([r.s1.piLineSen, r.s2.piLineSen].sort(), [100, 101]);
  assert.ok(Number.isInteger(r.s1.piLineSen) && Number.isInteger(r.s2.piLineSen), "integer sen");
  assert.equal(threeWaySummary(rows).piTotalSen, 201);
});

test("split rounding: every split sums to the original amount (invoice and receipt)", () => {
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  for (let i = 0; i < 2000; i++) {
    const nLines = 2 + rnd(3);
    const P = Array.from({ length: nLines }, (_, k) => po(`x${k}`, "SPLIT", "", "Split item", 1 + rnd(9), 100));
    const qty = 1 + rnd(40) + rnd(1000) / 1000; // fractional qty too (fabric metres)
    const sen = 1 + rnd(500000);
    const unitPrice = rnd(100000) / 100; // sub-sen unit price on the receipt
    const rows = pairThreeWay(P, [grn({ materialCode: "SPLIT", acceptedQty: qty, unitPrice })], [pi({ materialCode: "SPLIT", qty, unitPriceSen: sen / qty, lineTotalSen: sen })]);
    const piSum = rows.reduce((a, r) => a + r.piLineSen, 0);
    assert.equal(piSum, sen, `invoice case ${i}: ${sen} sen over ${nLines} lines, qty ${qty}`);
    for (const r of rows) assert.ok(Number.isInteger(r.piLineSen), `invoice case ${i}: integer sen`);
    // Receipt value is accepted qty × unit price, unrounded, exactly as before.
    const grnSum = rows.reduce((a, r) => a + r.grnLineSen, 0);
    assert.ok(Math.abs(grnSum - qty * unitPrice) < 1e-6, `receipt case ${i}: ${grnSum} vs ${qty * unitPrice}`);
  }
});

test("split rounding: a zero-qty line keeps its amount; splitSen edge cases", async () => {
  const rows = pairThreeWay(twoLines(1, 1), [], [pi({ materialCode: "SPLIT", qty: 0, unitPriceSen: 0, lineTotalSen: -150 })]);
  assert.equal(rows.reduce((a, r) => a + r.piLineSen, 0), -150);
  const { splitSen } = await import(pathToFileURL(resolve(process.cwd(), "src/api/lib/three-way-pairing.ts")).href);
  assert.deepEqual(splitSen(201, [1, 1]), [101, 100]);
  assert.deepEqual(splitSen(100, [1, 1, 1]), [33, 34, 33]);
  assert.deepEqual(splitSen(-201, [1, 1]), [-100, -101]);
  assert.deepEqual(splitSen(5, [0, 0]), [0, 5]);
  assert.deepEqual(splitSen(5, []), []);
});
