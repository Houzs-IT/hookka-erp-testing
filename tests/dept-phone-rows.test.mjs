// A department's late / due today / on hold lists on a phone.
import test from "node:test";
import assert from "node:assert/strict";
import { byDue, dueWords, inBucket } from "../src/pages/production/dept-phone-rows.ts";

const today = "2026-05-10";
const card = (over) => ({ status: "WAITING", poStatus: "IN_PROGRESS", dueDate: "2026-05-10", ...over });

test("late, today and on hold do not overlap, and finished cards are in none", () => {
  assert.equal(inBucket(card({ dueDate: "2026-05-08" }), "late", today), true);
  assert.equal(inBucket(card({}), "late", today), false);
  assert.equal(inBucket(card({}), "today", today), true);
  const held = card({ poStatus: "ON_HOLD", dueDate: "2026-05-01" });
  assert.equal(inBucket(held, "hold", today), true);
  assert.equal(inBucket(held, "late", today), false);
  assert.equal(inBucket(held, "all", today), true);
  for (const status of ["COMPLETED", "TRANSFERRED", "CANCELLED"]) assert.equal(inBucket(card({ status }), "all", today), false);
  assert.equal(inBucket(card({ poStatus: "CANCELLED" }), "all", today), false);
  assert.equal(inBucket(card({ dueDate: "" }), "late", today), false);
});

test("the due words and the order", () => {
  const fmt = () => "12 May";
  assert.equal(dueWords("2026-05-08", today, fmt), "2 days late");
  assert.equal(dueWords("2026-05-09", today, fmt), "1 day late");
  assert.equal(dueWords("2026-05-10", today, fmt), "Due today");
  assert.equal(dueWords("2026-05-12", today, fmt), "Due 12 May");
  assert.equal(dueWords("", today, fmt), "No due date");
  assert.deepEqual([card({ dueDate: "" }), card({ dueDate: "2026-05-02" })].sort(byDue).map((c) => c.dueDate), ["2026-05-02", ""]);
});
