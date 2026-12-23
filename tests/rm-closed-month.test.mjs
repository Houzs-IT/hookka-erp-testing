// A month not counted yet shows no raw-material opening / closing (owner 2026-12-07).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { countedRmMonths, lastCountedAtOrBefore, rmStockKeys } from "../src/lib/rm-closed-month.ts";

const st = new Map([
  ["B.M-FABR", new Map([["2026-08", 1], ["2026-09", 2], ["2026-10", 3], ["2026-11", 4]])],
  ["WIP", new Map([["2026-12", 9]])], // a WIP/FG entry does not count a month
]);
const counted = countedRmMonths(st, "2026-03");

test("counted months: real groups and the seed month, never WIP/FG", () => {
  assert.deepEqual([...counted].sort(), ["2026-03", "2026-08", "2026-09", "2026-10", "2026-11"]);
});

test("last counted at or before", () => {
  assert.equal(lastCountedAtOrBefore(counted, "2026-12"), "2026-11");
  assert.equal(lastCountedAtOrBefore(counted, "2026-11"), "2026-11");
  assert.equal(lastCountedAtOrBefore(counted, "2026-07"), "2026-03");
  assert.equal(lastCountedAtOrBefore(counted, "2026-02"), null);
  assert.equal(lastCountedAtOrBefore(counted, null), null);
});

test("an uncounted month alone: no opening, no closing — raw materials are its purchases", () => {
  assert.deepEqual(rmStockKeys(counted, "2026-11", "2026-12"), { openKey: null, closeKey: null, blank: true });
});

test("a counted month: its own count and the month before, as always", () => {
  assert.deepEqual(rmStockKeys(counted, "2026-10", "2026-11"), { openKey: "2026-10", closeKey: "2026-11", blank: false });
});

test("FY accumulated ending in an uncounted month closes on the last count", () => {
  assert.deepEqual(rmStockKeys(counted, "2026-08", "2026-12"), { openKey: "2026-08", closeKey: "2026-11", blank: false });
});

test("the month after an uncounted one opens on the last count (no purchase counted twice)", () => {
  const c2 = new Set([...counted, "2027-01"]);
  assert.deepEqual(rmStockKeys(c2, "2026-12", "2027-01"), { openKey: "2026-11", closeKey: "2027-01", blank: false });
});

test("materialWindow uses the keys under stock_take_only only", () => {
  const src = readFileSync(new URL("../src/api/routes/accounting.ts", import.meta.url), "utf8");
  assert.match(src, /const rmKeys = noAuto\n\s+\? rmStockKeys\(countedRmMonths\(data\.stockTakeByGroupYm, data\.seedYm\), prevKey, endKey\)\n\s+: null;/);
  assert.match(src, /\? importedVal\(g, rmKeys\?\.openKey \?\? null\)/);
  assert.match(src, /\? importedVal\(g, rmKeys\?\.closeKey \?\? null\)/);
});
