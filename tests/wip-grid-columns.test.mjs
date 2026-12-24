// Owner 2026-12-24: the WIP list needs a total quantity at the bottom that
// follows the filters, and a column saying what the piece is (Base, Armrest...).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../src/pages/inventory/index.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const cols = src.slice(src.indexOf("const wipColumns"), src.indexOf("const _sofaSetColumns"));

test("the quantities have a total at the bottom", () => {
  for (const key of ["forOrdersQty", "deadStockQty", "totalQty"]) {
    assert.match(cols, new RegExp(`key: "${key}",\\n[^}]*?total: "sum"`), key);
  }
});

test("the list shows the item type", () => {
  assert.match(cols, /key: "wipType",\s+label: "Item Type"/);
});
