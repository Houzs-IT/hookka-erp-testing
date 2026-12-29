// BUG-2026-12-25-895: Postgres guesses about one finished order and joins with a nested loop, so
// any list joined to the orders is re-read once per order. 25.8 s when forced on a local copy;
// prod was 6-57 s, and that it uses this join is inferred, not read from prod.
import test from "node:test";
import assert from "node:assert/strict";

const { PRODUCTION_ORDER_PRICE_JOINS_SQL } = await import("../src/api/lib/production-revenue.ts");
const { loadDeptRevenue, DEPT_DONE_CTES } = await import("../src/api/lib/dept-revenue.ts");
const { ensureInvoicePoLinkColumn } = await import("../src/api/lib/invoice-po-link.ts");

function recordingDb(seen) {
  return {
    prepare: (text) => {
      seen.push(text);
      const stmt = { bind: () => stmt, all: async () => ({ results: [] }), run: async () => ({}), first: async () => null };
      return stmt;
    },
    batch: async () => [],
    exec: async () => {},
  };
}

test("both invoice prices are looked up per order, not joined as a list", () => {
  assert.equal(PRODUCTION_ORDER_PRICE_JOINS_SQL.match(/LEFT JOIN LATERAL \(SELECT/g)?.length, 2);
  assert.doesNotMatch(PRODUCTION_ORDER_PRICE_JOINS_SQL, /DISTINCT ON|MATERIALIZED/);
});

test("the per-order invoice lookup has its index", async () => {
  const seen = [];
  await ensureInvoicePoLinkColumn(recordingDb(seen));
  assert.ok(seen.some((s) => /CREATE INDEX IF NOT EXISTS \w+ ON invoice_items \(production_order_id\)/.test(s)));
});

test("department revenue looks up piece flags per order, and no all-done test hides the row count", async () => {
  const seen = [];
  await loadDeptRevenue(recordingDb(seen), "hookka", "2026-12-01", "2026-12-31");
  const sql = seen.find((s) => s.includes("per_po_dept"));
  assert.match(sql, /LEFT JOIN LATERAL \(\s*SELECT MAX\(CASE WHEN UPPER\(wj\.wipType\)/);
  // Priced per department row, an order of seven departments had its invoice looked up seven times.
  assert.match(sql, /priced AS MATERIALIZED[\s\S]*po\.id IN \(SELECT po_id FROM days\)[\s\S]*FROM days d\s+JOIN priced p/);
  // "= COUNT(*)" makes Postgres expect one group; MIN(..) > 0 means the same thing.
  assert.doesNotMatch(DEPT_DONE_CTES, /= COUNT\(\*\)/);
});
