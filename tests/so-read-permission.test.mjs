// ---------------------------------------------------------------------------
// so-read-permission.test.mjs — ERP R&D 2026-12-11 #6.
//
// Five sales-order GETs (list, /status-changes, /stats, /:id/edit-eligibility,
// /:id) had no permission check: any signed-in role (QA, warehouse) could read
// every SO with prices. /delivery-progress already gated on sales-orders:read.
// A refusal is 403 + the missing permission + no order read.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";

import salesOrders from "../src/api/routes/sales-orders.ts";

function makeDb() {
  const seen = [];
  return {
    seen,
    prepare(sql) {
      seen.push(sql);
      const stmt = {
        bind: () => stmt,
        all: async () => ({ results: [], success: true }),
        first: async () => null,
        run: async () => ({ success: true, meta: { changes: 0 } }),
        raw: async () => [],
      };
      return stmt;
    },
    batch: async () => [],
  };
}

async function call(db, path, role) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("orgId", "hookka");
    c.set("DB", db);
    c.set("userRole", role);
    await next();
  });
  app.route("/api/sales-orders", salesOrders);
  return app.request(`/api/sales-orders${path}`, undefined, {});
}

const PATHS = ["", "/status-changes", "/stats", "/so-1/edit-eligibility", "/so-1"];

for (const path of PATHS) {
  test(`GET /api/sales-orders${path} refuses QA with 403 and reads no order`, async () => {
    const db = makeDb();
    const res = await call(db, path, "QA");
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.missingPermission, "sales-orders:read");
    // QA holds service-orders, so one order's own kind is looked up first (HK-0230); nothing else is read.
    const kindLookup = path.startsWith("/so-1") ? ["SELECT is_service_order FROM sales_orders WHERE id = ? OR company_so_id = ?"] : [];
    assert.deepEqual(db.seen, kindLookup, "a refused request must not read an order");
  });

  test(`GET /api/sales-orders${path} still lets SALES through`, async () => {
    const res = await call(makeDb(), path, "SALES");
    assert.notEqual(res.status, 403);
  });
}

test("the Sales dashboard tab keeps /stats for a tab-limited role", async () => {
  const res = await call(makeDb(), "/stats", "PRODUCTION");
  assert.notEqual(res.status, 403);
});
