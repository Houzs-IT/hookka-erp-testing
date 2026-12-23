// ---------------------------------------------------------------------------
// stock-match-modal.test.mjs — old stock goes to an order line only when its
// spec matches EXACTLY and a person checked it usable (owner 2026-11-30).
//
// Before: confirm auto-allocated on product code alone, so a line in fabric A
// could be handed a stock piece in fabric B, with no one asked.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { specMatches, loadStockMatches, planAutoAllocation, SYSTEM_ALLOCATION_ACTOR } =
  await import(
    pathToFileURL(resolve(process.cwd(), "src/api/lib/stock-allocations.ts")).href
  );

const read = (p) =>
  readFileSync(resolve(process.cwd(), p), "utf8").replace(/\r\n/g, "\n");

function fakeDb(rowsFor) {
  const written = [];
  return {
    written,
    prepare(sql) {
      const q = sql.replace(/\s+/g, " ").trim();
      const mk = (args) => ({
        sql: q,
        args,
        bind: (...a) => mk(a),
        async run() {
          written.push({ sql: q, args });
          return { success: true };
        },
        async all() {
          return { results: rowsFor(q, args) };
        },
        async first() {
          return rowsFor(q, args)[0] ?? null;
        },
      });
      return mk([]);
    },
  };
}

const SPEC = {
  fabricCode: "PC151-01",
  gapInches: 4,
  divanHeightInches: 10,
  legHeightInches: 2,
  specialOrder: "",
};

const stockPO = (id, over = {}) => ({
  id,
  poNo: `SOH-${id}`,
  productCode: "1013-(Q)",
  quantity: 1,
  stockOriginSoId: "so-stock",
  status: "COMPLETED",
  fabricCode: SPEC.fabricCode,
  gapInches: SPEC.gapInches,
  divanHeightInches: SPEC.divanHeightInches,
  legHeightInches: SPEC.legHeightInches,
  specialOrder: null,
  rackingNumber: "R-01",
  completedDate: "2026-10-01",
  ...over,
});

const poolDb = (pool) =>
  fakeDb((q) => {
    if (/GROUP BY product_code/i.test(q)) return [];
    if (/sales_order_id <> stock_origin_so_id/i.test(q)) return [];
    if (/sales_order_id = stock_origin_so_id/i.test(q)) return pool;
    return [];
  });

test("specMatches: every field equal is a match", () => {
  assert.equal(specMatches(SPEC, { ...SPEC }), true);
});

test("specMatches: one field different is NOT a match", () => {
  for (const [k, v] of Object.entries({
    fabricCode: "PC151-02",
    gapInches: 5,
    divanHeightInches: 12,
    legHeightInches: 4,
    specialOrder: "HB +2",
  })) {
    assert.equal(specMatches(SPEC, { ...SPEC, [k]: v }), false, k);
  }
});

test("specMatches: blank matches blank only (null, undefined and '' are all blank)", () => {
  assert.equal(specMatches({ specialOrder: null }, { specialOrder: "" }), true);
  assert.equal(specMatches({}, { fabricCode: null }), true);
  assert.equal(specMatches({ divanHeightInches: null }, { divanHeightInches: 10 }), false);
});

test("specMatches: 10 and '10' are the same height; case and spaces do not matter", () => {
  assert.equal(specMatches({ divanHeightInches: 10 }, { divanHeightInches: "10" }), true);
  assert.equal(specMatches({ fabricCode: " pc151-01" }, { fabricCode: "PC151-01" }), true);
});

test("loadStockMatches lists only exact-spec stock no larger than the line", async () => {
  const db = poolDb([
    stockPO("a"),
    stockPO("b", { fabricCode: "PC151-02" }), // wrong colour
    stockPO("c", { quantity: 3 }), // bigger than the line
    stockPO("d", { status: "IN_PROGRESS", currentDepartment: "UPHOLSTERY" }),
  ]);
  const out = await loadStockMatches(db, [
    { id: "i1", lineNo: 1, productCode: "1013-(Q)", quantity: 2, ...SPEC },
    { id: "i2", lineNo: 2, productCode: "1013-(Q)", quantity: 1, ...SPEC, fabricCode: "ZZ" },
  ]);
  assert.equal(out.length, 1, "a line with no match is left out");
  assert.equal(out[0].soItemId, "i1");
  assert.deepEqual(out[0].candidates.map((p) => p.id), ["a", "d"]);
  assert.equal(out[0].candidates[0].rackingNumber, "R-01", "the modal shows the rack");
  assert.equal(out[0].candidates[1].isFinished, false, "the modal can label floor pieces");
});

const ORDER = { id: "so-1", companySOId: "SO-2611-001", isStock: false };
const line = (over = {}) => ({
  productCode: "1013-(Q)",
  soItemId: "i1",
  soLineNo: 1,
  quantity: 2,
  spec: SPEC,
  ...over,
});
const plan = (db, lines) =>
  planAutoAllocation(db, "hookka", ORDER, lines, SYSTEM_ALLOCATION_ACTOR, "2026-11-30T00:00:00Z");

test("no picks = nothing taken, everything produced", async () => {
  const p = await plan(poolDb([stockPO("a"), stockPO("b")]), [line({ pickedPoIds: [] })]);
  assert.equal(p.statements.length, 0);
  assert.equal(p.allocatedByItemId.size, 0);
});

test("only the picked pieces are taken, and production drops by that much", async () => {
  const p = await plan(poolDb([stockPO("a"), stockPO("b")]), [line({ pickedPoIds: ["b"] })]);
  assert.equal(p.allocatedByItemId.get("i1"), 1);
  const ledger = p.statements.filter((s) => /INSERT INTO stock_allocations/i.test(s.sql));
  assert.equal(ledger.length, 1);
  assert.ok(ledger[0].args.includes("b"), "the ledger names the picked PO");
});

test("a picked piece whose spec does not match is NOT taken", async () => {
  const p = await plan(
    poolDb([stockPO("a", { legHeightInches: 6 })]),
    [line({ pickedPoIds: ["a"] })],
  );
  assert.equal(p.statements.length, 0);
});

test("two lines cannot take the same picked piece", async () => {
  const p = await plan(poolDb([stockPO("a")]), [
    line({ soItemId: "i1", quantity: 1, pickedPoIds: ["a"] }),
    line({ soItemId: "i2", soLineNo: 2, quantity: 1, pickedPoIds: ["a"] }),
  ]);
  assert.equal(p.allocatedByItemId.get("i1"), 1);
  assert.equal(p.allocatedByItemId.has("i2"), false);
});

test("the confirm route passes each line's spec and the user's picks", () => {
  const src = read("src/api/routes/sales-orders.ts");
  assert.match(src, /spec: it,/);
  assert.match(src, /pickedPoIds: Array\.isArray\(pickMap\[it\.id\]\)/);
  assert.match(src, /pickMap\[it\.id\] as unknown\[\]\)\.map\(String\)\n\s+: \[\],\n/, "no picks must mean an empty list, not undefined (= take all)");
});

test("/matches does not offer a product the order already holds (confirm would drop the tick)", () => {
  const src = read("src/api/routes/stock-allocations.ts");
  const route = src.slice(src.indexOf('app.get("/matches"'), src.indexOf('app.get("/",'));
  assert.match(route, /loadAllocatedPOsForOrder\(c\.var\.DB, salesOrderId\)/);
  assert.match(route, /filter\(\(it\) => !held\.has\(/);
});

test("manual Allocate with a line checks that line's spec", () => {
  const src = read("src/api/routes/stock-allocations.ts");
  assert.match(src, /specMatches\(line, p\.spec \?\? \{\}\)/);
});
