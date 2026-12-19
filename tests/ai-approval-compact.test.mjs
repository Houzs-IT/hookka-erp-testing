// AI approvals compact list (owner 2026-12-19: "排版要能fit到几百line ... 不要那么复杂",
// "show 一些重要的 ... 不要重复show"): one line per change, the rest behind a
// click, 50 lines at a time, a module filter, and no repeated text.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const v = await import("../src/lib/ai-approval-view.ts");

test("raw field names read as words", () => {
  assert.equal(v.niceField("line 1 1005-(Q) basePriceSen"), "line 1 1005-(Q) unit price");
  assert.equal(v.niceField("deliveryDate"), "delivery date");
  assert.equal(v.niceField("totalAmountSen"), "total amount");
  assert.equal(v.niceField("Status"), "Status");
});

test("the document is not repeated when the title names it", () => {
  assert.equal(v.pairDoc("SO-2612-358", "Change line prices on sales order SO-2612-358 (Carress)."), "");
  assert.equal(v.pairDoc("SO-2612-999", "Change line prices on sales order SO-2612-358."), "SO-2612-999");
});

test("a note that repeats the unit price already shown is shortened", () => {
  const n = ["Line 1: unit price RM 425.00 -> RM 450.00, line total -> RM 450.00", 'Order total -> RM 450.00. Reason kept with the price override: "x".'];
  assert.equal(v.noteLine(n, true), 'Line 1 line total -> RM 450.00 · Order total -> RM 450.00. Reason kept with the price override: "x".');
  assert.equal(v.noteLine(n, false), n.join(" · "));
});

test("modules are counted, most first", () => {
  assert.deepEqual(v.moduleCounts([{ module: "b" }, { module: "a" }, { module: "b" }]), [
    { module: "b", n: 2 },
    { module: "a", n: 1 },
  ]);
});

test("desktop and phone show 50 at a time with Show more; rows open on click", () => {
  const desk = readFileSync(new URL("../src/pages/settings/AiConnectorApprovals.tsx", import.meta.url), "utf8");
  const phone = readFileSync(new URL("../src/pages/m/screens/AiApprovalsScreen.tsx", import.meta.url), "utf8");
  assert.match(desk, /shown\.slice\(0, limit\)/);
  assert.match(desk, /evShown\s*\.slice\(0, limit\)/);
  assert.match(desk, /setLimit\(\(n\) => n \+ PAGE\)/);
  assert.match(desk, /aria-label="Module"/);
  assert.match(desk, /aria-expanded=\{open\}/);
  assert.match(phone, /waiting\.slice\(0, limit\)/);
  assert.match(phone, /setLimit\(\(n\) => n \+ PAGE\)/);
  // The results box lists only the ones that did not go through.
  assert.match(desk, /\.filter\(\(b\) => !b\.ok\)/);
  assert.equal(v.PAGE, 50);
});
