// mobile-production-headline.test.mjs — BUG-2026-12-01-649 (owner 2026-12-01, mobile QA H2 step 2).
// The SO detail's "Order progress" card opens with where production is, in words:
// "Now at Upholstery · 6/8 done", "Left: Upholstery, Packing", "Target 17 Nov · 14 days late".
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { productionHeadline } from "../src/pages/m/lib/so-detail.ts";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const jc = (departmentCode, status, extra = {}) => ({ departmentCode, status, dueDate: "2026-11-10", ...extra });
const DONE = (d) => jc(d, "COMPLETED", { completedDate: "2026-11-05" });

// The audit's SO-2611-247 shape: a PENDING bedframe PO, 6 of 8 departments done, at Upholstery.
const bug = {
  id: "po1", poNo: "SO-2611-247-01", status: "PENDING", itemCategory: "BEDFRAME", currentDepartment: "UPHOLSTERY",
  progress: 70, targetEndDate: "2026-11-17",
  jobCards: [
    DONE("FAB_CUT"), DONE("FAB_SEW"), DONE("FOAM"), DONE("WOOD_CUT"), DONE("FRAMING"), DONE("WEBBING"),
    jc("UPHOLSTERY", "WAITING"), jc("PACKING", "WAITING"),
  ],
};

test("the bug order: where it is, what is left, and how late", () => {
  const h = productionHeadline([bug], "2026-12-01");
  assert.ok(h);
  assert.match(h.now, /^Now at Upholstery · 6\/8 done$/);
  assert.equal(h.left, "Left: Upholstery, Packing");
  assert.equal(h.target, "Target 17 Nov · 14 days late");
  assert.equal(h.late, true);
});

test("on time: no late wording", () => {
  const h = productionHeadline([bug], "2026-11-17");
  assert.equal(h.target, "Target 17 Nov");
  assert.equal(h.late, false);
});

test("several production orders are summed", () => {
  const other = { ...bug, id: "po2", poNo: "SO-2611-247-02", currentDepartment: "PACKING", targetEndDate: "2026-11-20",
    jobCards: bug.jobCards.map((c) => (c.departmentCode === "UPHOLSTERY" ? DONE("UPHOLSTERY") : c)) };
  const h = productionHeadline([bug, other], "2026-12-01");
  assert.match(h.now, /^2 production orders · 13\/16 done · at Upholstery, Packing$/);
  assert.equal(h.left, "Left: Upholstery, Packing");
  // The latest target is when the whole order can be ready.
  assert.equal(h.target, "Target 20 Nov · 11 days late");
});

test("nothing open → no headline; finished orders are ignored", () => {
  assert.equal(productionHeadline([], "2026-12-01"), null);
  assert.equal(productionHeadline([{ ...bug, status: "COMPLETED" }], "2026-12-01"), null);
  assert.equal(productionHeadline([{ ...bug, status: "CANCELLED" }], "2026-12-01"), null);
});

test("a PO with no job cards yet says so, without a fake target", () => {
  const h = productionHeadline([{ id: "p", status: "PENDING", itemCategory: "BEDFRAME", jobCards: [] }], "2026-12-01");
  assert.equal(h.now, "Not scheduled yet");
  assert.equal(h.left, "");
  assert.equal(h.target, "");
});

test("an API that sends no stage data gets no made-up headline", () => {
  assert.equal(productionHeadline([{ id: "p", status: "PENDING", itemCategory: "BEDFRAME" }], "2026-12-01"), null);
});

test("the SO detail shows it first in Order progress", () => {
  const src = read("src/pages/m/screens/SalesOrderDetail.tsx");
  assert.match(src, /const prodHead = productionHeadline\(pos, localToday\(\)\);/);
  const card = src.slice(src.indexOf('ariaLabel="Order progress"'));
  assert.ok(card.indexOf('aria-label="Production summary"') < card.indexOf("CURRENT STAGE"));
});
