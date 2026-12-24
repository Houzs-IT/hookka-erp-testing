// BUG-2026-12-24-890: the fg-stock index round re-ran on every request because
// three statements named an updated_at column their tables do not have, so the
// round never counted as done. CREATE INDEX takes its table lock (job_cards,
// production_orders) before it finds the index already there.
import test from "node:test";
import assert from "node:assert/strict";

const { ensureInventoryPerfIndexes } = await import("../src/api/lib/ensure-inventory-perf-indexes.ts");

// Tables whose schema has no updated_at (migrations-postgres/0001_init.sql).
const NO_UPDATED_AT = ["delivery_order_items", "consignment_notes", "consignment_items"];

function fakeDb(existingIndexes) {
  const ran = [];
  return {
    ran,
    prepare(sql) {
      const run = async () => {
        ran.push(sql);
        const bad = NO_UPDATED_AT.find((t) => sql.includes(`ON ${t} (updated_at)`));
        if (bad) throw new Error('column "updated_at" does not exist');
      };
      const all = async () => ({
        results: /pg_indexes/.test(sql) ? existingIndexes.map((i) => ({ i })) : [],
      });
      return { run, all, bind: () => ({ run, all }) };
    },
  };
}

test("fg-stock index round: built indexes are not sent again, and the round is remembered", async () => {
  const cold = fakeDb([]);
  await ensureInventoryPerfIndexes(cold);
  assert.ok(cold.ran.length > 0, "a database with no indexes gets them built");
  assert.deepEqual(
    cold.ran.filter((s) => NO_UPDATED_AT.some((t) => s.includes(`ON ${t} (updated_at)`))),
    [],
    "no index on a column that does not exist",
  );
  const warm = fakeDb([]);
  await ensureInventoryPerfIndexes(warm);
  assert.deepEqual(warm.ran, [], "second request sends nothing");
});

test("fg-stock index round: a cold isolate on a warm database runs no DDL", async () => {
  const mod = await import("../src/api/lib/ensure-inventory-perf-indexes.ts?cold");
  const names = [];
  const probe = fakeDb([]);
  await (await import("../src/api/lib/ensure-inventory-perf-indexes.ts?names")).ensureInventoryPerfIndexes(probe);
  for (const s of probe.ran) names.push(s.match(/IF NOT EXISTS (\w+)/)[1]);
  const db = fakeDb(names);
  await mod.ensureInventoryPerfIndexes(db);
  assert.deepEqual(db.ran, []);
});
