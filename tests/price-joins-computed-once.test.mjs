// BUG-2026-12-25-895: Postgres guesses one finished order, joins with a nested loop, and ran the
// newest-invoice-price subquery again for every order (25 s on prod). MATERIALIZED runs it once.
import test from "node:test";
import assert from "node:assert/strict";

const { PRODUCTION_ORDER_PRICE_JOINS_SQL } = await import("../src/api/lib/production-revenue.ts");

test("both invoice-price subqueries are computed once per query", () => {
  const joins = PRODUCTION_ORDER_PRICE_JOINS_SQL.replace(/\s+/g, " ");
  assert.equal(joins.match(/AS MATERIALIZED \( SELECT DISTINCT ON/g)?.length, 2);
});

test("department revenue's piece flags are computed once, and its all-done test keeps a usable row estimate", async () => {
  const { loadDeptRevenue, DEPT_DONE_CTES } = await import("../src/api/lib/dept-revenue.ts");
  let sql = "";
  const db = {
    prepare: (text) => ({
      bind() { if (text.includes("per_po_dept")) sql = text; return this; },
      all: async () => ({ results: [] }),
      run: async () => ({}),
      first: async () => null,
    }),
    batch: async () => [],
    exec: async () => {},
  };
  await loadDeptRevenue(db, "hookka", "2026-12-01", "2026-12-31");
  assert.match(sql, /po_wip AS MATERIALIZED \(/);
  // No HAVING at all here (BUG-2026-12-24-906, dept-done-no-having.test.mjs): an unfinished
  // group gets a NULL date, which keeps the row estimate usable too.
  assert.doesNotMatch(DEPT_DONE_CTES, /HAVING/);
});
