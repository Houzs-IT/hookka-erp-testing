// ---------------------------------------------------------------------------
// ERP R&D 2026-12-04 #17. A PI's received date moves its ledger purchase into
// another month on the "By goods received" P&L (#1693), so it is a finance
// decision, gated like void / unvoid / resync-gl (requireFinance), not by
// purchase-invoices:update, which OFFICE and QA hold to raise invoices.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";

import purchaseInvoices from "../src/api/routes/purchase-invoices.ts";

function makeDb() {
  const seen = [];
  const db = {
    seen,
    prepare(sql) {
      seen.push(sql);
      const stmt = {
        bind: () => stmt,
        all: async () => ({ results: [], success: true }),
        first: async () => null,
        run: async () => ({ success: true, meta: { changes: 0 } }),
      };
      return stmt;
    },
    batch: async () => [],
  };
  return db;
}

async function put(db, role) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("orgId", "hookka");
    c.set("DB", db);
    c.set("userRole", role);
    await next();
  });
  app.route("/api/purchase-invoices", purchaseInvoices);
  return app.request("/api/purchase-invoices/pi-1/received-date", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ receivedDate: "2026-10-31" }),
  }, {});
}

for (const role of ["OFFICE", "QA"]) {
  test(`${role} (holds purchase-invoices:update) cannot move a PI's received date`, async () => {
    const db = makeDb();
    const res = await put(db, role);
    assert.equal(res.status, 403);
    assert.match((await res.json()).error, /Only Finance or a Super Admin can change an invoice's received date/);
    assert.equal(db.seen.length, 0, "refused before any database call");
  });
}

for (const role of ["FINANCE", "SUPER_ADMIN"]) {
  test(`${role} passes the gate and reaches the invoice lookup`, async () => {
    const res = await put(makeDb(), role);
    assert.equal(res.status, 404, "the fake DB has no PI, so the lookup answers 404");
  });
}

test("no role at all is 401", async () => {
  const res = await put(makeDb(), undefined);
  assert.equal(res.status, 401);
});
