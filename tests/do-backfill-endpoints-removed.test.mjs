// ---------------------------------------------------------------------------
// do-backfill-endpoints-removed.test.mjs — BUG-2026-11-30-622.
//
// Seven one-off "Temporary migration endpoint; delete once…" handlers lived in
// src/api/routes/delivery-orders.ts. They voided SENT invoices, reissued them,
// moved A/R and posted GL, gated only by delivery-orders:update (which SALES
// holds). Nothing called them, so they were deleted. This pins that every one
// of them now 404s on the delivery-orders router and that none comes back.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const REMOVED = [
  "/backfill-customer-po",
  "/backfill-customer-so",
  "/backfill-delivered-cascade",
  "/backfill-fix-underbilled-invoices",
  "/backfill-void-reissue-underbilled",
  "/backfill-normalize-invoiced-to-delivered",
  "/backfill-dedupe-delivered",
];

const ROUTE_PATH = "src/api/routes/delivery-orders.ts";
const { default: app } = await import(pathToFileURL(resolve(process.cwd(), ROUTE_PATH)).href);

for (const path of REMOVED) {
  test(`POST /api/delivery-orders${path} is gone (404)`, async () => {
    const res = await app.request(path, { method: "POST" });
    assert.equal(res.status, 404);
  });
}

test("no backfill handler is registered on the delivery-orders router", () => {
  const src = readFileSync(resolve(process.cwd(), ROUTE_PATH), "utf8");
  assert.doesNotMatch(src, /app\.(post|put|patch|delete|get)\(\s*["']\/backfill-/);
});
