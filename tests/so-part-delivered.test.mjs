// An order still in production of which a part has gone out says so, on the
// computer and on the phone (BUG-2026-12-30-090746 names the reason).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { partDelivered } from "../src/lib/so-part-delivered.ts";

test("a part that has gone out is told while the rest is made, waits or is on the way", () => {
  for (const s of ["CONFIRMED", "IN_PRODUCTION", "READY_TO_SHIP", "SHIPPED", "DELIVERED"])
    assert.equal(partDelivered(s, 1, 5), "1/5 delivered", s);
});

test("nothing gone, all gone, or a status that says more: no such words", () => {
  assert.equal(partDelivered("IN_PRODUCTION", 0, 5), "");
  assert.equal(partDelivered("IN_PRODUCTION", 5, 5), "");
  assert.equal(partDelivered("IN_PRODUCTION", 6, 5), "");
  for (const s of ["DRAFT", "ON_HOLD", "INVOICED", "CLOSED", "CANCELLED", ""])
    assert.equal(partDelivered(s, 1, 5), "", s);
});

test("both lists use this one rule and the same count of delivered pieces", () => {
  for (const f of ["src/pages/sales/index.tsx", "src/pages/m/screens/SalesScreen.tsx"]) {
    const src = readFileSync(f, "utf8");
    assert.match(src, /partDelivered\(/, f);
    assert.ok(src.includes('"/api/sales-orders/delivery-progress"'), f);
  }
});

test("the phone's title bar stays: the column of every screen cuts sideways overflow with clip", () => {
  const css = readFileSync("src/pages/m/touch-targets.css", "utf8").replace(/\r\n/g, "\n");
  assert.match(css, /@supports \(overflow: clip\) \{\n {2}\[data-mobile-content\] \{\n {4}overflow-x: clip;/);
  const layout = readFileSync("src/pages/m/MobileLayout.tsx", "utf8");
  assert.doesNotMatch(layout, /overflowX: page \?/, "an inline value would win over the rule");
});
