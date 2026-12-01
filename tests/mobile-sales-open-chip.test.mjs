// mobile-sales-open-chip.test.mjs — BUG-2026-12-01-650 (owner 2026-12-01, mobile QA M3).
// The Sales list opened on "All" sorted by Expected DD, so orders with no date and old
// cancelled / invoiced ones came first. It now opens on "Open" (Confirmed → Ready to ship),
// soonest Expected DD first, empty dates last.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  OPEN_CHIP, OPEN_STATUSES, chipMatches, chipStatuses, emptyLast, seedDraft, splitStatus,
} from "../src/pages/m/lib/so-filter-presets.ts";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("Open = the orders still being worked on", () => {
  assert.deepEqual([...OPEN_STATUSES], ["CONFIRMED", "IN_PRODUCTION", "READY_TO_SHIP"]);
  for (const st of OPEN_STATUSES) assert.equal(chipMatches(st, OPEN_CHIP), true, st);
  for (const st of ["DRAFT", "ON_HOLD", "SHIPPED", "DELIVERED", "INVOICED", "CLOSED", "CANCELLED"]) {
    assert.equal(chipMatches(st, OPEN_CHIP), false, st);
  }
  assert.equal(chipMatches("CANCELLED", "all"), true);
  assert.equal(chipMatches("DRAFT", "DRAFT"), true);
  assert.equal(chipStatuses("all"), null);
});

test("empty dates go last in either direction", () => {
  const rows = [{ d: "" }, { d: "2026-11-20" }, { d: null }, { d: "2026-11-10" }];
  assert.deepEqual(emptyLast(rows, (r) => r.d).map((r) => r.d), ["2026-11-20", "2026-11-10", "", null]);
  assert.equal(emptyLast(rows, null), rows);
});

test("the filter sheet reads Open as its three statuses, and gives Open back", () => {
  assert.deepEqual(seedDraft({}, OPEN_CHIP, [], "2026-12-01").status, [...OPEN_STATUSES]);
  const chipKeys = [OPEN_CHIP, "DRAFT", "CONFIRMED", "IN_PRODUCTION", "READY_TO_SHIP", "DELIVERED", "CANCELLED"];
  const back = splitStatus({ status: { type: "enum", selected: ["READY_TO_SHIP", "CONFIRMED", "IN_PRODUCTION"] } }, chipKeys);
  assert.equal(back.chip, OPEN_CHIP);
  assert.deepEqual(back.filters, {});
  // Two of the three is a real Status filter, not Open.
  const two = splitStatus({ status: { type: "enum", selected: ["CONFIRMED", "IN_PRODUCTION"] } }, chipKeys);
  assert.equal(two.chip, "all");
  assert.ok(two.filters.status);
});

test("the list opens on Open and sorts empty dates last", () => {
  const src = read("src/pages/m/screens/SalesScreen.tsx");
  assert.match(src, /q: "", chip: OPEN_CHIP, filters: \{\}, sort: source\.defaultSort \?\? null,/);
  assert.match(src, /\{ key: OPEN_CHIP, label: "Open" \},\n  \{ key: "all", label: "All" \},/);
  assert.match(src, /return emptyLast\(applySort\(/);
});
