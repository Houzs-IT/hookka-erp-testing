// BUG-2026-12-24-904: the copy and the freshness probe travelled in one
// transaction, so a stalled probe kept Inventory on "Loading" for 30 seconds.
import test from "node:test";
import assert from "node:assert/strict";
import { freshReads } from "../src/api/lib/db-reads.ts";
import { FG_STOCK_SNAPSHOT, withSnapshot } from "../src/api/lib/snapshot.ts";

const copy = { data: { counts: [], dyn: [] }, built_from: "2026-12-24T00:00:00Z", built_at: "2026-12-24T00:00:00Z", refresh_count: 1, source_rows: 1 };
/** A database that answers the copy and never answers the probe. */
const stalled = () => {
  const prepare = (sql) => { const s = { sql, bind: () => s, all: () => new Promise(() => {}), first: () => new Promise(() => {}), run: async () => ({}) }; return s; };
  return { prepare, batch: (stmts) => (stmts.every((s) => /^SELECT \* FROM inventory_fg_stock_snapshot/.test(s.sql)) ? Promise.resolve(stmts.map(() => ({ results: [copy] }))) : new Promise(() => {})) };
};
const ask = (opts) => {
  const raw = stalled();
  const c = { env: {}, executionCtx: { waitUntil() {} } };
  const answer = withSnapshot(freshReads(raw), FG_STOCK_SNAPSHOT, "hookka", async () => assert.fail("must not rebuild"), "", c, { staleWhileRevalidate: true, probeBudgetMs: 20, ...(opts ? { probeDb: freshReads(raw) } : {}) });
  return Promise.race([answer, new Promise((r) => setTimeout(() => r("stuck"), 300))]);
};

test("a stalled probe does not hold the stored copy", async () => {
  assert.deepEqual(await ask(true), copy.data);
  assert.equal(await ask(false), "stuck"); // what the screen met before
});
