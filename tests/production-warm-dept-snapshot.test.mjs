// ---------------------------------------------------------------------------
// production-warm-dept-snapshot.test.mjs
//
// The warm-lists job used to rebuild the Planning list and all department
// lists every few minutes and store them without the "v4&" the route puts in
// front of its key, so no page ever read them (BUG-2026-12-25-940). The old
// test compared the two keys without that prefix and passed throughout.
//
// The job no longer builds them. If a list warmer comes back, it has to use
// the route's own key, not a second spelling of it.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const worker = read("src/api/worker.ts");
const job = worker.slice(
  worker.indexOf('app.post("/api/internal/warm-lists"'),
  worker.indexOf("Sprint 4 — email outbox drain"),
);

test("the warm-lists job builds no production list", () => {
  assert.ok(job.length > 500, "the job was not found in worker.ts");
  assert.doesNotMatch(job, /warmPoList|fetchFilteredPOs|production_orders_list_snapshot/);
});

test("it still warms the answers that pages do read", () => {
  for (const call of ["warmOverdueCounts(c, DEPT_ORDER,", "loadDoValueMapCached(", "warmComplianceReport(c,", "warmMissedTarget(c,"]) {
    assert.ok(job.includes(call), `${call} is gone from the job`);
  }
});

test("no production list is stored under a hand-written key", () => {
  const routes = read("src/api/routes/production-orders.ts") + read("src/api/routes/production-orders/_helpers.ts");
  assert.doesNotMatch(routes, /["'`]excludeCompleted=true&fields=minimal/);
  const kept = read("src/api/routes/production-orders/kept-list.ts");
  assert.equal((routes + kept + worker).match(/pos:kept:/g)?.length, 1, "somebody else spells the key of the stored list");
  assert.match(kept, /const key = buildPoListBodyKey\(orgId, keyUrl\);/);
});
