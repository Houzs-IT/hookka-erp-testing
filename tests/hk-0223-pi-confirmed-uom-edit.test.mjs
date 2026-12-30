// HK-0223: the unit of a line on a CONFIRMED purchase invoice can change. When
// the invoice's own stock-in received that line, the PUT takes the receipt back
// in its batch and posts it again from the edited lines.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { resolveUomsWithAutoReceipt, giveBackFor } from "../src/api/lib/pi-auto-grn-redo.ts";
import { buildGrnLotReversal, buildPoReceivedDecrements } from "../src/api/routes/grn.ts";

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import("node:sqlite"));
} catch {
  // Node < 22: the SQL-level test below is skipped.
}
const needsSqlite = DatabaseSync ? {} : { skip: "node:sqlite requires Node 22+" };

const read = (p) => readFileSync(resolve(process.cwd(), p), "utf8").replace(/\r\n/g, "\n");

// PI-1 billed 2 ROLL of BROWNIE-03 off PO line poi-1. Its auto receipt
// grn-pi-pi-1 holds one line (id 501) and one untouched lot of 2.
function fakeDb({ lotRemaining = 2, baseUom = "MTR", poUnit = "ROLL", poStatus = "RECEIVED", threeWay = false, secondLine = false } = {}) {
  const receiptLines = [{ id: 501, poId: "po-1", poItemId: "poi-1", qty: 2 }];
  if (secondLine) receiptLines.push({ id: 502, poId: "po-1", poItemId: "poi-1", qty: 3 });
  // First matching key wins, so the more specific keys come first.
  const tables = [
    ["FROM grn_items", receiptLines],
    ["FROM purchase_order_items poi", [{ id: "poi-1", poId: "po-1", mc: "BROWNIE-03", name: "Brownie", qty: 2, recv: 2, st: poStatus }]],
    ["FROM purchase_order_items", [{ id: "poi-1", unit: poUnit, receivedQty: 2 }]],
    ["FROM rm_batches", [{ id: "lot-1", rmId: "rm-1", code: "BROWNIE-03", originalQty: 2, remainingQty: lotRemaining }]],
    ["FROM purchase_orders", [{ id: "po-1", poNo: "PO-1", status: poStatus }]],
    ["FROM raw_materials", [{ itemCode: "BROWNIE-03", description: "Brownie", baseUOM: baseUom }]],
    ["FROM three_way_matches", threeWay ? [{ x: 1 }] : []],
  ];
  const rowsFor = (q) => tables.find(([k]) => q.includes(k))?.[1] ?? [];
  return {
    prepare(sql) {
      const stmt = {
        sql,
        args: [],
        bind: (...a) => ((stmt.args = a), stmt),
        all: async () => ({ results: rowsFor(sql) }),
        first: async () => rowsFor(sql)[0] ?? null,
        run: async () => ({}),
      };
      return stmt;
    },
  };
}

const oldLines = [{ id: "pii-1", grn_item_id: "501", po_item_id: "poi-1", uom: null, po_qty: null, qty: 2 }];
// One edited row of the PUT, as normalizeItems + resolvePiLineUoms leave it.
const line = (uom, grnItemId = "501", extra = {}) => ({
  id: "pii-1", poId: "po-1", poItemId: "poi-1", materialCode: "BROWNIE-03", qty: 2, unitPriceSen: 100,
  lineType: "STOCKED", uom, poQty: 2, grnItemId, ...extra,
});

test("unit changed on a line the invoice's own stock-in received -> the receipt is taken back", async () => {
  const rows = [line("MTR")];
  const res = await resolveUomsWithAutoReceipt(fakeDb(), "pi-1", rows, oldLines, true);
  assert.equal(res.ok, true);
  assert.ok(res.undo, "a receipt undo is returned for the PUT's batch");
  assert.equal(rows[0].uom, "MTR", "the new unit is kept");
  assert.equal(rows[0].grnItemId, null, "the line no longer points at the receipt being removed");
});

test("same unit sent back -> nothing to redo, the line keeps its receipt link", async () => {
  const rows = [line("ROLL")];
  const res = await resolveUomsWithAutoReceipt(fakeDb(), "pi-1", rows, oldLines, true);
  assert.deepEqual(res, { ok: true, undo: null });
  assert.equal(rows[0].grnItemId, "501");
  assert.equal(rows[0].uom, null);
});

test("A3: a save that changes no unit is ok even when the PO unit is not in the unit list", async () => {
  const rows = [line("PALLET")];
  const res = await resolveUomsWithAutoReceipt(fakeDb({ poUnit: "PALLET", baseUom: "PALLET" }), "pi-1", rows, oldLines, true);
  assert.deepEqual(res, { ok: true, undo: null });
  assert.equal(rows[0].grnItemId, "501");
});

test("a line from a hand-posted GRN keeps its unit locked", async () => {
  const rows = [line("MTR", "77")];
  const res = await resolveUomsWithAutoReceipt(fakeDb(), "pi-1", rows, oldLines, true);
  assert.deepEqual(res, { ok: true, undo: null });
  assert.equal(rows[0].grnItemId, "77");
  assert.equal(rows[0].uom, null, "today's rule: a GRN line bills in the GRN's unit");
});

test("a DRAFT edit never touches a receipt", async () => {
  const rows = [line("MTR")];
  const res = await resolveUomsWithAutoReceipt(fakeDb(), "pi-1", rows, oldLines, false);
  assert.deepEqual(res, { ok: true, undo: null });
  assert.equal(rows[0].grnItemId, "501");
});

test("stock from the receipt already used -> refused, naming the material", async () => {
  const res = await resolveUomsWithAutoReceipt(fakeDb({ lotRemaining: 1 }), "pi-1", [line("MTR")], oldLines, true);
  assert.equal(res.ok, false);
  assert.equal(res.status, 409);
  assert.equal(
    res.error,
    "Stock from this invoice has already been used (BROWNIE-03 1 used). Fix the unit with a purchase return or a stock adjustment.",
  );
});

test("the receipt is matched in a three-way match -> 409 before anything is removed", async () => {
  const res = await resolveUomsWithAutoReceipt(fakeDb({ threeWay: true }), "pi-1", [line("MTR")], oldLines, true);
  assert.equal(res.ok, false);
  assert.equal(res.status, 409);
  assert.match(res.error, /matched in a three-way match/);
});

test("a receipt line whose PI line is removed in the same save -> 409, nothing taken back", async () => {
  const twoLines = [...oldLines, { id: "pii-2", grn_item_id: "502", po_item_id: "poi-1", uom: null, po_qty: null, qty: 3 }];
  const res = await resolveUomsWithAutoReceipt(fakeDb({ secondLine: true }), "pi-1", [line("MTR")], twoLines, true);
  assert.equal(res.ok, false);
  assert.equal(res.status, 409);
  assert.match(res.error, /removed in this save/);
});

test("A1: a re-post that would skip a line (stock unit is not the new unit) -> 409 before the receipt is touched", async () => {
  const res = await resolveUomsWithAutoReceipt(fakeDb({ baseUom: "ROLL" }), "pi-1", [line("MTR")], oldLines, true);
  assert.equal(res.ok, false);
  assert.equal(res.status, 409);
  assert.match(res.error, /would not be posted to stock again/);
  assert.equal(res.undo, undefined);
});

test("A2: two other-unit lines on one PO line give back their own po_qty, paired by metres", () => {
  const items = [
    { id: 503, poId: "po-1", poItemId: "poi-1", qty: 10 },
    { id: 504, poId: "po-1", poItemId: "poi-1", qty: 15 },
  ];
  const old = [
    { id: "a", uom: "MTR", poItemId: "poi-1", qty: 15, poQty: 2 },
    { id: "b", uom: "MTR", poItemId: "poi-1", qty: 10, poQty: 1 },
  ];
  assert.deepEqual(
    giveBackFor(items, old).map((g) => g.qty),
    [1, 2],
    "the 10-metre receipt line gives back 1 roll, the 15-metre one 2 rolls",
  );
});

test("the undo takes the lot off stock, gives the PO line its 2 ROLL back and removes the receipt", async () => {
  const res = await resolveUomsWithAutoReceipt(fakeDb(), "pi-1", [line("MTR")], oldLines, true);
  const s = res.undo.map((st) => [st.sql.replace(/\s+/g, " ").trim(), st.args]);
  const has = (re, args) => s.some(([q, a]) => re.test(q) && JSON.stringify(a) === JSON.stringify(args));
  assert.ok(has(/^UPDATE raw_materials SET balanceQty = balanceQty \+ \?/, [-2, "rm-1", "lot-1"]), "stock -2");
  assert.ok(has(/^DELETE FROM rm_batches WHERE id = \?/, ["lot-1"]), "lot removed");
  assert.ok(has(/^DELETE FROM cost_ledger/, ["grn-pi-pi-1"]), "its receipt cost entries removed");
  assert.ok(has(/^UPDATE purchase_order_items SET receivedQty = ROUND\(CAST\(receivedQty - \? AS NUMERIC\), 6\)/, [2, "poi-1", "grn-pi-pi-1"]), "PO line gets 2 back");
  assert.ok(s.some(([q]) => /^UPDATE purchase_orders SET status = 'CONFIRMED'/.test(q)), "PO status recomputed");
  assert.ok(has(/^DELETE FROM grns WHERE id = \?/, ["grn-pi-pi-1"]), "receipt removed so stock-in can post it again");
});

// A4: two saves that read the receipt before either writes must take its stock
// out once. The statements run against a real SQLite (node:sqlite).
test("A4: a second save built from the same snapshot is a no-op", needsSqlite, async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE raw_materials (id TEXT PRIMARY KEY, balanceQty REAL);
    CREATE TABLE rm_batches (id TEXT PRIMARY KEY, rmId TEXT, originalQty REAL, remainingQty REAL);
    CREATE TABLE grns (id TEXT PRIMARY KEY);
    CREATE TABLE purchase_order_items (id TEXT PRIMARY KEY, receivedQty REAL);
    INSERT INTO raw_materials VALUES ('rm-1', 10);
    INSERT INTO rm_batches VALUES ('lot-1', 'rm-1', 2, 2);
    INSERT INTO grns VALUES ('grn-pi-pi-1');
    INSERT INTO purchase_order_items VALUES ('poi-1', 2);
  `);
  const db = {
    prepare(sql) {
      const stmt = {
        sql,
        args: [],
        bind: (...a) => ((stmt.args = a), stmt),
        all: async () => ({ results: sqlite.prepare(sql).all(...stmt.args) }),
      };
      return stmt;
    },
  };
  // The statements a redo batch carries: lot reversal, PO give-back, receipt delete.
  const snapshotStatements = async () => [
    ...buildGrnLotReversal(db, [{ id: "lot-1", rmId: "rm-1", originalQty: 2 }]).statements,
    ...(await buildPoReceivedDecrements(db, [{ poItemId: "poi-1", qty: 2 }], "grn-pi-pi-1")).statements,
    db.prepare("DELETE FROM grns WHERE id = ?").bind("grn-pi-pi-1"),
  ];
  const first = await snapshotStatements();
  const second = await snapshotStatements();
  const run = (stmts) => {
    for (const st of stmts) sqlite.prepare(st.sql).run(...st.args);
  };
  run(first);
  run(second);
  assert.equal(sqlite.prepare("SELECT balanceQty FROM raw_materials").get().balanceQty, 8, "stock taken out once");
  assert.equal(sqlite.prepare("SELECT receivedQty FROM purchase_order_items").get().receivedQty, 0, "PO line given back once");
});

test("PUT stocks the invoice in again after a unit redo; GET flags auto-received lines; page unlocks them", () => {
  const pi = read("src/api/routes/purchase-invoices.ts");
  assert.match(pi, /resolveUomsWithAutoReceipt\(/);
  assert.match(pi, /restock \? await autoReceivePiStock\(db, id\)/);
  assert.match(pi, /autoReceived:/);
  const page = read("src/pages/procurement/PurchaseInvoiceDetail.tsx");
  assert.match(page, /editable=\{!!l\.poItemId && \(!l\.grnItemId \|\| !!l\.autoReceived\)\}/);
});
