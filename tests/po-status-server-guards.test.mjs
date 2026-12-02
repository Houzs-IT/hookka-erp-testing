// ---------------------------------------------------------------------------
// po-status-server-guards.test.mjs — BUG-2026-12-01-662. The PO page locks
// delete, line/supplier edits and the start status; the server must too, or
// any direct API call (or an old client) gets past the page's rule.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const { Hono } = await import("hono");
const { default: poApp } = await import(
  pathToFileURL(resolve(process.cwd(), "src/api/routes/purchase-orders.ts")).href
);

function harness(status) {
  const existing = {
    id: "po-1", poNo: "PO-2612-001", supplierId: "s-1", supplierName: "SUPPLIER A",
    status, subtotalSen: 1000, totalSen: 1000, orderDate: "2026-12-01", expectedDate: "2026-12-08",
    receivedDate: null, notes: "", purchase_org_code: "HOOKKA",
  };
  const writes = [];
  const stmt = (sql, args = []) => ({
    sql, args,
    bind: (...a) => stmt(sql, a),
    async first() {
      if (/FROM purchase_orders WHERE id = \?/.test(sql)) return existing;
      return null;
    },
    async all() { return { results: [] }; },
    async run() {
      if (/^(DELETE FROM purchase_orders WHERE|INSERT INTO purchase_orders \(|UPDATE purchase_orders SET (?!purchase_org_code = .HOOKKA. WHERE purchase_org_code IS NULL))/.test(sql)) writes.push(sql);
      return { success: true, meta: { changes: 1 } };
    },
  });
  const DB = {
    prepare: (sql) => stmt(sql.replace(/\s+/g, " ").trim()),
    async exec() { return { count: 0 }; },
    async batch(stmts) {
      for (const s of stmts) if (/^(DELETE FROM purchase_orders WHERE|INSERT INTO purchase_orders \(|UPDATE purchase_orders SET (?!purchase_org_code = .HOOKKA. WHERE purchase_org_code IS NULL))/.test(s.sql)) writes.push(s.sql);
      return stmts.map(() => ({ success: true, meta: { changes: 1 } }));
    },
  };
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", DB); c.set("orgId", "org-1"); c.set("userId", "u-1"); c.set("userRole", "SUPER_ADMIN");
    await next();
  });
  app.route("/", poApp);
  const req = (path, method, body) =>
    app.request(path, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }, { SESSION_CACHE: undefined });
  return { req, writes };
}

for (const status of ["SUBMITTED", "CONFIRMED", "PARTIAL_RECEIVED", "RECEIVED", "CLOSED", "CANCELLED"]) {
  test(`DELETE a ${status} PO is a 409 that deletes nothing`, async () => {
    const { req, writes } = harness(status);
    const res = await req("/po-1", "DELETE");
    assert.equal(res.status, 409);
    assert.match((await res.json()).error, /Only a DRAFT/);
    assert.equal(writes.length, 0);
  });
}

test("DELETE a DRAFT PO still works, and only deletes while it is DRAFT", async () => {
  const { req, writes } = harness("DRAFT");
  const res = await req("/po-1", "DELETE");
  assert.equal(res.status, 200, await res.clone().text());
  assert.ok(writes.some((s) => /DELETE FROM purchase_orders WHERE id = \? AND status = 'DRAFT'/.test(s)));
});

for (const status of ["RECEIVED", "CLOSED", "CANCELLED"]) {
  for (const [what, body] of [
    ["line items", { items: [{ materialCode: "RM-1", materialName: "Foam", quantity: 1, unitPriceSen: 100 }] }],
    ["supplier", { supplierId: "s-2", supplierName: "SUPPLIER B" }],
  ]) {
    test(`PUT ${what} on a ${status} PO is a 409 that writes nothing`, async () => {
      const { req, writes } = harness(status);
      const res = await req("/po-1", "PUT", body);
      assert.equal(res.status, 409);
      assert.match((await res.json()).error, /cannot be changed/);
      assert.equal(writes.length, 0);
    });
  }
}

test("PUT notes on a CLOSED PO still goes through", async () => {
  const { req } = harness("CLOSED");
  const res = await req("/po-1", "PUT", { notes: "follow-up" });
  assert.equal(res.status, 200, await res.clone().text());
});

for (const status of ["RECEIVED", "PARTIAL_RECEIVED", "CLOSED", "CANCELLED", "SENT"]) {
  test(`POST a PO that starts as ${status} is refused`, async () => {
    const { req, writes } = harness("DRAFT");
    const res = await req("/", "POST", {
      supplierId: "s-1", supplierName: "SUPPLIER A", status,
      items: [{ materialCode: "RM-1", materialName: "Foam", quantity: 1, unitPriceSen: 100 }],
    });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /cannot start as/);
    assert.equal(writes.length, 0);
  });
}
