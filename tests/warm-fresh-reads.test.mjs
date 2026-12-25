// The warm-up job stores what it reads under the newest source signature.
// Hyperdrive answers a plain SELECT from a 60 s cache that a write does not
// clear (C29), so every read a rebuild is made of has to go through a batch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// `plain` = data reads that left outside a batch. The stored copy and the
// freshness probe may be plain: an old signature only causes one more rebuild.
function makeContext() {
  const seen = { plain: [], inBatch: 0 };
  const own = /_snapshot|closed_month_reports|information_schema| AS t\b/;
  const DB = {
    prepare(sql) {
      const rows = () => (sql.includes("information_schema") ? [{ tableName: "job_cards", columnName: "updated_at" }] : []);
      const read = () => {
        if (!own.test(sql)) seen.plain.push(sql);
        return rows();
      };
      const stmt = {
        bind: () => stmt,
        all: async () => ({ results: read() }),
        first: async () => read()[0] ?? null,
        run: async () => ({}),
        batched: () => {
          seen.inBatch++;
          return { results: rows() };
        },
      };
      return stmt;
    },
    batch: async (stmts) => stmts.map((s) => s.batched()),
    exec: async () => {},
  };
  const c = { var: { DB }, env: {}, get: () => undefined };
  return { c, seen };
}

const month = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 7);
const callees = {
  overdueCounts: async (c, onBuild) => {
    const { computeOverdueCounts } = await import("../src/api/routes/production-orders.ts");
    await computeOverdueCounts(c, null, "org1", onBuild);
  },
  doValueMap: async (c, onBuild) => {
    const { loadDoValueMapCached } = await import("../src/api/lib/do-value.ts");
    await loadDoValueMapCached(c.var.DB, "org1", c, onBuild);
  },
  compliance: async (c, onBuild) => {
    const { warmComplianceReport } = await import("../src/api/routes/reports.ts");
    const r = await warmComplianceReport(c, "org1");
    assert.equal(r.ok, true);
    if (r.rebuilt) onBuild();
  },
  missedTarget: async (c, onBuild) => {
    const { warmMissedTarget } = await import("../src/api/routes/dashboard-overview.ts");
    await warmMissedTarget(c, "org1", { awaitStale: true, onBuild });
  },
  revenueSplit: async (c, onBuild) => {
    const { warmRevenueSplit } = await import("../src/api/routes/dashboard-overview.ts");
    await warmRevenueSplit(c, "org1", month, { awaitStale: true, onBuild });
  },
};

for (const [name, warm] of Object.entries(callees)) {
  test(`${name}: a rebuild reads nothing from Hyperdrive's cache`, async () => {
    const { c, seen } = makeContext();
    let built = 0;
    await warm(c, () => built++);
    assert.equal(built, 1);
    assert.ok(seen.inBatch > 0);
    assert.deepEqual(seen.plain.map((s) => s.replace(/\s+/g, " ").slice(0, 100)), []);
  });
}

test("a spent budget defers the remaining counts, starting where the tick says", async () => {
  const { warmOverdueCounts } = await import("../src/api/routes/production-orders.ts");
  const { c } = makeContext();
  let left = 2;
  const r = await warmOverdueCounts(c, ["FAB_CUT", "FAB_SEW", "PACKING"], "org1", { from: 2, hasTime: () => left-- > 0 });
  assert.equal(r.warmed + r.skipped, 2);
  assert.equal(r.deferred, 2);
  assert.deepEqual(r.failed, []);
});

// With a context a probe over 3 s serves the old copy and the step would say "skipped".
test("the job waits for the delivery value map to be rebuilt", () => {
  const worker = readFileSync(new URL("../src/api/worker.ts", import.meta.url), "utf8");
  assert.match(worker, /loadDoValueMapCached\(c\.var\.DB, DEFAULT_ORG_ID, undefined, /);
});
