// ---------------------------------------------------------------------------
// po-list-kv-scoped-user.test.mjs (BUG-2026-10-16-296, docs/BUG-CLASSES.md C22 row 4)
//
// The KV keys for GET /api/production-orders are org + query string only. A
// customer-scoped user (SALES) gets a list narrowed to their customers, so on a
// MISS, a stale refresh or a paginated MISS that narrowed body landed in the
// shared org entry and every other user on the same URL was served it. The
// snapshot layer already kept scoped payloads out; the KV layer in front of it
// did not. Source-level guard, same pattern as production-fresh-po-direct-db.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const src = readFileSync(resolve(process.cwd(), "src/api/routes/production-orders.ts"), "utf8");

function listHandler() {
  const start = src.indexOf('app.get("/", async (c)');
  assert.ok(start > 0, 'app.get("/") handler not found in production-orders.ts');
  const after = src.slice(start);
  const next = after.slice(1).search(/\napp\.(get|post|put|patch|delete)\(/);
  return next < 0 ? after : after.slice(0, next + 1);
}

test("the stored lists are skipped entirely for customer-scoped users", () => {
  // What they are handed and what is stored is tested in tests/kept-list.test.mjs
  // ("a salesperson's own list never meets the stored one").
  const h = listHandler();
  const stored = h.search(/if \(c\.env\.SESSION_CACHE && !isCustomerScoped\(c\) && [^)]*\) \{/);
  assert.ok(stored > 0, "the stored list must be behind `!isCustomerScoped(c)`: its key carries no user");
  assert.equal(h.split("keptPoList(").length, 2);
  assert.ok(h.indexOf("keptPoList(") > stored);
  const page = h.search(/if \(kvCache && !isCustomerScoped\(c\)\) \{/);
  assert.ok(page > 0, "the stored page must be behind the same question");
  for (const marker of ["kvCache.get(cacheKey)", "cacheKeyForWrite = cacheKey"]) {
    assert.ok(h.indexOf(marker) > page, `\`${marker}\` must come after the scoped-user guard`);
  }
});
