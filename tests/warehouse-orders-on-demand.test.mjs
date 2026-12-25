// BUG-2026-12-25-962: Stock In ended without a word when the chosen order was no
// longer in the list. Also the rack grid no longer waits for that list.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../src/pages/warehouse.tsx", import.meta.url), "utf8");

test("the production orders are only asked for on Stock In/Out", () => {
  assert.match(src, /onStockTab \? "\/api\/production-orders\?fields=minimal&include=" : null/);
  assert.doesNotMatch(src.match(/const loading = .*/)[0], /poLoading/);
});

test("nothing can be stocked in before the list is here", () => {
  assert.match(src, /disabled=\{!posReady \|\| !selectedPO \|\| !stockInTarget \|\| actionLoading\}/);
});

test("an order that left the list is named, not ignored", () => {
  assert.doesNotMatch(src, /if \(!po\) return;\s*\n\s*(const|await)/);
  assert.match(src, /This production order is no longer in the list/);
});
