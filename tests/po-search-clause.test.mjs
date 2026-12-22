// po-search-clause.test.mjs — HK-0225. The Production search runs on the server
// (GET /api/production-orders?q=). These tests pin the SQL clause it builds: the
// same nine fields the desktop search matched, LIKE wildcards escaped, a minimum
// length, and no dependency on excludeCompleted, so a COMPLETED order is found by
// its customer name. The route/front-end wiring is pinned by reading the source.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildPoSearchClause, PO_SEARCH_MIN_LENGTH } from "../src/api/routes/production-orders/po-search.ts";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const placeholders = (sql) => (sql.match(/\?/g) ?? []).length;

test("refuses a term shorter than the minimum", () => {
  assert.equal(PO_SEARCH_MIN_LENGTH, 2);
  assert.throws(() => buildPoSearchClause(" a "), /at least 2/);
});

test("one bind per placeholder, and every bind is a wrapped lower-case pattern", () => {
  const { sql, binds } = buildPoSearchClause("Sunway");
  assert.equal(placeholders(sql), binds.length);
  for (const b of binds) assert.equal(b, "%sunway%");
});

test("LIKE wildcards in the term are escaped, not treated as wildcards", () => {
  const { binds } = buildPoSearchClause("50%_a\\b");
  assert.equal(binds[0], "%50\\%\\_a\\\\b%");
});

test("matches the nine desktop search fields, the linked SO and the linked CO", () => {
  const { sql } = buildPoSearchClause("acme");
  for (const col of ["poNo", "companySOId", "customerPOId", "customerReference", "customerName", "productCode", "productName", "fabricCode", "sizeLabel"]) {
    assert.match(sql, new RegExp(`LOWER\\(${col}\\) LIKE \\?`), col);
  }
  assert.match(sql, /salesOrderId IN \(SELECT id FROM sales_orders WHERE/);
  assert.match(sql, /consignmentOrderId IN \(SELECT id FROM consignment_orders WHERE/);
});

test("the clause has no status or excludeCompleted condition, so completed orders match", () => {
  const { sql } = buildPoSearchClause("acme");
  assert.doesNotMatch(sql, /status|completed/i);
});

test("the route runs a search outside the KV and snapshot caches, and rejects a one-letter term", () => {
  const api = read("src/api/routes/production-orders.ts");
  assert.match(api, /c\.req\.query\("q"\)/);
  assert.match(api, /searchTerm/);
  const searchBranch = api.indexOf("if (searchTerm)");
  const snapshotBranch = api.indexOf("const buildListPayload");
  assert.ok(searchBranch > 0 && snapshotBranch > searchBranch, "search branch must come before the cached list");
  assert.match(api, /at least 2 characters/);
});

test("the Production page sends the term as q and drops excludeCompleted while searching", () => {
  const page = read("src/pages/production/index.tsx");
  assert.match(page, /const serverSearch = fltSearch\.trim\(\)\.length >= 2;/);
  assert.match(page, /clearAllActive \|\| serverSearch \? "" : "&excludeCompleted=true"/);
  assert.match(page, /serverSearch \? `&q=\$\{encodeURIComponent\(fltSearch\.trim\(\)\)\}` : ""/);
});
