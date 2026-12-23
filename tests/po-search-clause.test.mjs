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

// HK-0225 review: a broad term ("SO", matched by every companySOId) must not load
// the whole org. The server returns the newest SEARCH_ROW_CAP matches and says so.
import { SEARCH_ROW_CAP, splitSearchPage } from "../src/api/routes/production-orders/po-search.ts";

test("search cap is a positive row count and the SQL uses it, for the orders and their job cards", () => {
  assert.ok(Number.isInteger(SEARCH_ROW_CAP) && SEARCH_ROW_CAP > 0);
  const helpers = read("src/api/routes/production-orders/_helpers.ts");
  assert.match(helpers, /const searchLimitSql = search \? ` LIMIT \$\{searchLimit \+ 1\}` : ""/);
  assert.match(helpers, /const poSql = `SELECT \* FROM \$\{poSource\} WHERE \$\{poWhereSql\} ORDER BY created_at DESC, id DESC\$\{searchLimitSql\}`/);
  assert.match(helpers, /IN \(SELECT id FROM \$\{poSource\} WHERE \$\{poWhereSql\} ORDER BY created_at DESC, id DESC\$\{searchLimitSql\}\)/);
});

test("splitSearchPage keeps the cap and flags a cut; exactly the cap is not a cut", () => {
  const rows = (n) => Array.from({ length: n }, (_, i) => ({ id: String(i) }));
  const over = splitSearchPage(rows(SEARCH_ROW_CAP + 1), SEARCH_ROW_CAP);
  assert.equal(over.rows.length, SEARCH_ROW_CAP);
  assert.equal(over.truncated, true);
  const exact = splitSearchPage(rows(SEARCH_ROW_CAP), SEARCH_ROW_CAP);
  assert.equal(exact.rows.length, SEARCH_ROW_CAP);
  assert.equal(exact.truncated, false);
  assert.deepEqual(splitSearchPage([], SEARCH_ROW_CAP), { rows: [], truncated: false });
});

test("the route returns the truncated flag and the cap, and the page shows the newest-N notice", () => {
  const api = read("src/api/routes/production-orders.ts");
  assert.match(api, /splitSearchPage<\(typeof data\)\[number\]>\(data, searchLimit\)/);
  assert.match(api, /return c\.json\(\{ success: true, data: page\.rows, total: page\.rows\.length, truncated: page\.truncated, limit: searchLimit, canLoadMore: page\.truncated && searchLimit < SEARCH_ROW_MAX \}\)/);
  const page = read("src/pages/production/index.tsx");
  assert.match(page, /ordersResp\?\.truncated === true/);
  assert.match(page, /Showing the newest \$\{ordersResp\?\.limit \?\? ""\} matches\. Type more to narrow the search\./);
});

test("Foam Packing: a typed search sends q, never falls back to the full list, and stops at the cap", () => {
  const page = read("src/pages/production/index.tsx");
  const foam = page.slice(page.indexOf("const searchFrag = q"), page.indexOf("const searchFrag = q") + 4000);
  assert.match(foam, /if \(q\) scopeTokens = \[\];|const searchFrag = q \? `&q=\$\{encodeURIComponent\(q\)\}` : ""/);
  assert.match(foam, /\$\{FETCH_BASE\}\$\{searchFrag\}/);
  assert.doesNotMatch(foam, /if \(all\.length === 0 && url !== FETCH_BASE\) \{\s*const r2 = await fetch\(FETCH_BASE/);
  assert.match(foam, /Nothing found for that search\./);
  assert.match(foam, /Too many matches\. Narrow the search so every packing sticker is included\./);
});

// Load more (HK-0225): the page asks for a bigger limit; the server clamps it.
import { resolveSearchLimit, SEARCH_ROW_MAX } from "../src/api/routes/production-orders/po-search.ts";

test("searchLimit falls back to the cap and never passes the maximum", () => {
  assert.equal(resolveSearchLimit(undefined), SEARCH_ROW_CAP);
  assert.equal(resolveSearchLimit("abc"), SEARCH_ROW_CAP);
  assert.equal(resolveSearchLimit("5"), SEARCH_ROW_CAP);
  assert.equal(resolveSearchLimit("400"), 400);
  assert.equal(resolveSearchLimit("999999"), SEARCH_ROW_MAX);
});

test("the page offers Load more only while the server says there is more", () => {
  const page = readFileSync(new URL("../src/pages/production/index.tsx", import.meta.url), "utf8");
  assert.match(page, /ordersResp\?\.canLoadMore === true && \(/);
  assert.match(page, /&searchLimit=\$\{searchRows\}/);
});

// HK-0225 prod, 2026-12-23: after a typed search the button stayed disabled for
// good. `ordersFetching()` reads a ref, so nothing re-renders when the fetch ends.
test("Load more is never disabled from the non-reactive ordersFetching() ref", () => {
  const page = read("src/pages/production/index.tsx");
  const button = page.slice(page.indexOf("ordersResp?.canLoadMore === true && ("), page.indexOf("Load more\n"));
  assert.ok(button.includes("setSearchMore("), "Load more button not found");
  assert.doesNotMatch(button, /disabled=/);
});
