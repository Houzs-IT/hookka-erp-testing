// BUG-2026-12-24-906: a HAVING here makes Postgres guess 1 row and compare
// every production order with every combined card (58 s on staging, every page).
import test from "node:test";
import assert from "node:assert/strict";
import { DEPT_DONE_CTES, DEPT_DONE_SINCE_CTES } from "../src/api/lib/dept-revenue.ts";
import { FINISHED_PRODUCTION_ORDERS_CTE } from "../src/api/lib/production-revenue.ts";

for (const [name, sql] of [["DEPT_DONE_CTES", DEPT_DONE_CTES], ["DEPT_DONE_SINCE_CTES", DEPT_DONE_SINCE_CTES], ["FINISHED_PRODUCTION_ORDERS_CTE", FINISHED_PRODUCTION_ORDERS_CTE]]) {
  test(`${name}: "not all done" is a NULL date, not a HAVING`, () => {
    const code = sql.replace(/--.*$/gm, "");
    assert.doesNotMatch(code, /\bHAVING\b/i);
    // Both branches (own cards, combined card) still drop what is not all done.
    assert.equal((code.match(/(?:= COUNT\(\*\)|MIN\(CASE [\s\S]*?\) > 0)\s+THEN MAX\((cj\.)?completedDate\) END/g) ?? []).length, 2);
    assert.match(code, /od\.done_at IS NOT NULL/);
    assert.match(code, /(per_po_dept WHERE done_at|own\.unit_completed_at) IS NOT NULL/);
  });
}
