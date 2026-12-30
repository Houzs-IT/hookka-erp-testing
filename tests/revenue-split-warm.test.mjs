// The first viewer of a month waited for the department-revenue query inline
// (prod 24 Dec: 20 to 30 s, two requests timed out). The 5-minute warm-up job
// now computes this month and last month, and the stored answer lasts the day.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

function fakeContext() {
  const seen = { queries: 0, ttls: [], pending: [] };
  const statement = { bind: () => statement, all: async () => ({ results: [] }), run: async () => ({}), first: async () => null };
  const store = new Map();
  const c = {
    var: { DB: { prepare: (sql) => (/per_po_dept/.test(sql) && seen.queries++, statement), batch: async () => [], exec: async () => {} } },
    env: {
      SESSION_CACHE: {
        get: async (k) => (store.has(k) ? JSON.parse(store.get(k)) : null),
        put: async (k, v, o) => void (store.set(k, v), k.startsWith("dashboard:revenue-split") && seen.ttls.push(o.expirationTtl)),
        delete: async () => {},
      },
    },
    executionCtx: { waitUntil: (p) => void seen.pending.push(p) },
  };
  const expire = () => { for (const [k, raw] of store) store.set(k, JSON.stringify({ ...JSON.parse(raw), soft: 0 })); };
  return { c, seen, expire };
}

test("after a warm-up, this month and last month are read from the stored answer", async () => {
  const { warmRevenueSplit, revenueSplitWarmPeriods } = await import("../src/api/routes/dashboard-overview.ts");
  assert.deepEqual(revenueSplitWarmPeriods("2026-01-05"), ["2026-01", "2025-12"]);
  const { c, seen } = fakeContext();
  const [, last] = revenueSplitWarmPeriods(new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10));
  await warmRevenueSplit(c, "hookka", last);
  await Promise.all(seen.pending);
  const first = seen.queries;
  assert.ok(first > 0);
  await warmRevenueSplit(c, "hookka", last);
  assert.equal(seen.queries, first);
  assert.deepEqual(seen.ttls, [86_400]);
});

test("a warm-up recomputes stale set counts before it stores the card", async () => {
  const { warmRevenueSplit, revenueSplitWarmPeriods } = await import("../src/api/routes/dashboard-overview.ts");
  const { c, seen, expire } = fakeContext();
  const [now] = revenueSplitWarmPeriods(new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10));
  await warmRevenueSplit(c, "hookka", now);
  await Promise.all(seen.pending);
  expire();
  seen.pending.length = 0;
  await warmRevenueSplit(c, "hookka", now, { awaitStale: true });
  assert.equal(seen.pending.length, 0);
});

test("a closed period is kept for a day; the running year and 'all' keep the short cache", async () => {
  const { warmRevenueSplit } = await import("../src/api/routes/dashboard-overview.ts");
  const year = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 4);
  for (const [period, day] of [["2020-03", true], ["2020-Q1", true], ["2020", true], [year, false], ["all", false]]) {
    const { c, seen } = fakeContext();
    await warmRevenueSplit(c, "hookka", period);
    await Promise.all(seen.pending);
    assert.equal(seen.ttls[0] === 86_400, day, period);
  }
});

test("the warm-lists job warms both months and waits for them", () => {
  const worker = readFileSync(new URL("../src/api/worker.ts", import.meta.url), "utf8");
  const job = worker.slice(worker.indexOf('"/api/internal/warm-lists"'), worker.indexOf('"/api/internal/process-email-outbox"'));
  assert.match(job, /await warmRevenueSplit\(c, DEFAULT_ORG_ID, period, \{ awaitStale: true, onBuild \}\)/);
});
