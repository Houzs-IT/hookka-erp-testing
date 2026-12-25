// BUG-2026-12-25-991: typed shelf counts are not lost, and a line that moved is counted again.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { without, anyTyped } from "../src/pages/inventory/shelf-filter.ts";

const read = (p) => readFileSync(new URL(`../src/pages/inventory/${p}`, import.meta.url), "utf8");

test("without removes only the named ids and leaves the input alone", () => {
  const map = { a: "1", b: "2" };
  assert.deepEqual(without(map, ["a"]), { b: "2" });
  assert.deepEqual(map, { a: "1", b: "2" });
  assert.deepEqual(without(map, ["zz"]), map);
});

test("anyTyped: blanks do not count, a zero in any tab does", () => {
  assert.equal(anyTyped({ WIP: {}, FG: {} }), false);
  assert.equal(anyTyped({ WIP: { a: "  " }, FG: {} }), false);
  assert.equal(anyTyped({ WIP: {}, FG: { a: "0" } }), true);
});

test("the counts live in the page, not in the tab", () => {
  assert.ok(read("stock-take.tsx").includes("counted={shelfCounts[shelf]}"));
  const tab = read("ShelfCount.tsx");
  assert.ok(!tab.includes("Nothing was changed; please try again"));
  assert.ok(!tab.includes("useNavGuard"));
});

test("a running save and its request id survive a tab change", () => {
  const page = read("stock-take.tsx");
  assert.ok(page.includes("disabled={shelfSaving}"));
  assert.ok(page.includes("saving={shelfSaving} setSaving={setShelfSaving} sentRef={shelfSent}"));
  const tab = read("ShelfCount.tsx");
  assert.ok(!tab.includes("useRef"));
  assert.ok(!tab.includes("[saving, setSaving]"));
  assert.ok(tab.includes("requestId: sentRef.current[kind].id"));
});
