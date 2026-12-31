// HK-0230: a service order is a sales_orders row, so QA (service-orders:*, no
// sales-orders) saw the menu but every request was refused. Its own permission
// now opens service orders, and still opens no normal sales order.
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { explainScreen } from "../src/api/lib/mcp-screens.ts";

import salesOrders from "../src/api/routes/sales-orders.ts";
import consignmentOrders from "../src/api/routes/consignment-orders.ts";
import stockAllocations from "../src/api/routes/stock-allocations.ts";
import { readFileSync } from "node:fs";
import * as access from "../src/pages/m/lib/service-order-access.ts";
import { hasPermissionIn } from "../src/lib/use-permission.ts";
import { permissionsForRole } from "../src/api/lib/role-policy.ts";
import { canUseServiceOrders } from "../src/pages/m/lib/service-order-access.ts";

const ROWS = {
  "so-sv": { id: "so-sv", company_so_id: "SV-2612-001", is_service_order: true, status: "DRAFT" },
  "so-cancelled-draft": { id: "so-cancelled-draft", company_so_id: "SV-2612-002", is_service_order: true, status: "CANCELLED", pre_cancel_status: "DRAFT" },
  "so-cancelled-confirmed": { id: "so-cancelled-confirmed", company_so_id: "SV-2612-003", is_service_order: true, status: "CANCELLED", pre_cancel_status: "IN_PRODUCTION" },
  "so-normal": { id: "so-normal", company_so_id: "SO-2612-001", is_service_order: false, status: "DRAFT" },
};

function makeDb(ownList) {
  const seen = [];
  const find = (args) => Object.values(ROWS).filter((r) => args.includes(r.id) || args.includes(r.company_so_id));
  return {
    seen,
    prepare(sql) {
      seen.push(sql);
      let args = [];
      const rows = () => {
        if (/FROM user_permissions\b/i.test(sql)) return ownList ? [{ permissions: JSON.stringify(ownList) }] : [];
        if (/FROM invoices i\b/i.test(sql)) return [{ id: "inv1", invoiceNo: "INV-1", status: "PAID", totalSen: 500, paidAmount: 500 }];
        if (/FROM payment_records/i.test(sql)) return [{ id: "p1", receiptNumber: "OR-1", amount: 500, status: "CLEARED" }];
        return /FROM sales_orders\b/i.test(sql) ? find(args) : [];
      };
      const stmt = {
        bind: (...a) => ((args = a), stmt),
        all: async () => ({ results: rows(), success: true }),
        first: async () => rows()[0] ?? null,
        run: async () => ({ success: true, meta: { changes: 0 } }),
        raw: async () => [],
      };
      return stmt;
    },
    batch: (stmts) => Promise.all(stmts.map((s) => s.all())),
  };
}

async function call(role, method, path, body, base = "/api/sales-orders", ownList = null) {
  const db = makeDb(ownList);
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("orgId", "hookka");
    c.set("DB", db);
    c.set("userRole", role);
    if (ownList) c.set("userId", `own-${ownList.join()}`);
    await next();
  });
  app.route("/api/sales-orders", salesOrders);
  app.route("/api/stock-allocations", stockAllocations);
  app.route("/api/consignment-orders", consignmentOrders);
  const res = await app.request(
    `${base}${path}`,
    { method, ...(body ? { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } } : {}) },
    {},
  );
  return { status: res.status, body: await res.json().catch(() => ({})), db };
}

const service = [
  ["GET", "?isServiceOrder=true"],
  ["GET", "/stats?isServiceOrder=true"],
  ["GET", "/repair-components?productCode=X"],
  ["GET", "/empty-wip?productCodes=X"],
  ["GET", "/so-sv"],
  ["GET", "/SV-2612-001"],
  ["GET", "/so-sv/edit-eligibility"],
  ["POST", "", { isServiceOrder: true }],
  ["POST", "/copy-for-service-order", { sourceType: "SO", sourceId: "so-normal" }],
  ["POST", "/copy-for-service-order", { sourceType: "CO", sourceId: "co-normal" }],
  ["POST", "/so-sv/confirm", {}],
  ["PUT", "/so-sv", { notes: "x" }],
  ["PATCH", "/so-sv/hub", { hubId: "h" }],
  ["PATCH", "/so-sv/customer", { customerId: "x" }],
  ["PATCH", "/so-sv/dates", { hookkaExpectedDD: "2026-12-30" }],
  ["PATCH", "/so-sv/fabric", { fromFabricCode: "a", toFabricCode: "b" }],
  ["PATCH", "/so-sv/prices", {}],
  ["PATCH", "/so-sv/specials", {}],
  ["DELETE", "/so-sv"],
];
for (const [method, path, body] of service) {
  test(`QA may ${method} ${path || "/"} for a service order`, async () => {
    const res = await call("QA", method, path, body);
    assert.notEqual(res.status, 403, JSON.stringify(res.body));
    assert.notEqual(res.status, 401);
  });
}

const normal = [
  ["GET", ""],
  ["GET", "?isServiceOrder=false"],
  ["GET", "?isServiceOrder=all"],
  ["GET", "/stats?isServiceOrder=all"],
  ["GET", "/status-changes"],
  ["GET", "/so-normal"],
  ["GET", "/SO-2612-001"],
  ["GET", "/so-normal/edit-eligibility"],
  ["GET", "/so-missing"],
  ["GET", "/so-normal/footprint"],
  ["POST", "", {}],
  ["POST", "", { isServiceOrder: "true" }],
  ["POST", "/so-normal/confirm", {}],
  ["POST", "/batch-company", { ids: ["so-normal"], salesOrgCode: "X" }],
  ["PUT", "/so-normal", { isServiceOrder: true }],
  ["PATCH", "/so-normal/hub", { hubId: "h" }],
  ["PATCH", "/%25/hub", { hubId: "h" }],
  ["PATCH", "/so-normal/customer", { customerId: "x" }],
  ["PATCH", "/so-normal/dates", { hookkaExpectedDD: "2026-12-30" }],
  ["PATCH", "/so-normal/fabric", { fromFabricCode: "a", toFabricCode: "b" }],
  ["PATCH", "/so-normal/prices", {}],
  ["PATCH", "/so-normal/specials", {}],
  ["DELETE", "/so-normal"],
];
for (const [method, path, body] of normal) {
  test(`QA is still refused ${method} ${path || "/"} ${JSON.stringify(body ?? "")} for a normal order`, async () => {
    const res = await call("QA", method, path, body);
    assert.equal(res.status, 403);
  });
}

test("QA opens a service order without its invoices and payments, which QA may not read", async () => {
  const qa = await call("QA", "GET", "/so-sv");
  assert.equal(qa.status, 200);
  assert.deepEqual([qa.body.linkedInvoices, qa.body.linkedPayments], [[], []]);
  const office = await call("OFFICE", "GET", "/so-sv");
  assert.deepEqual([office.body.linkedInvoices.length, office.body.linkedPayments.length], [1, 1]);
});

test("QA confirming a service order is asked about matching stock; a normal order's stays closed", async () => {
  const matches = async (role, id) =>
    (await call(role, "GET", `/matches?salesOrderId=${id}`, undefined, "/api/stock-allocations")).status;
  assert.equal(await matches("QA", "so-sv"), 200);
  assert.equal(await matches("QA", "so-normal"), 403);
  assert.equal(await matches("QA", ""), 403);
  assert.equal(await matches("R_AND_D", "so-sv"), 403);
});

test("Copy from SO/CO offers only the orders the account may open; QA gets consignment orders", async () => {
  const may = (...resources) => access.copySourceTypes((r, a) => a === "read" && resources.includes(r));
  assert.deepEqual(may("sales-orders", "consignments"), ["SO", "CO"]);
  assert.deepEqual(may("consignments"), ["CO"]);
  assert.deepEqual(may("products"), []);
  assert.deepEqual(may("sales-orders"), ["SO", "CO"]);
  const qa = new Set(permissionsForRole("QA"));
  assert.deepEqual(access.copySourceTypes((r, a) => hasPermissionIn(qa, r, a)), ["CO"]);
  assert.equal((await call("QA", "GET", "", undefined, "/api/consignment-orders")).status, 200);

  const desktop = readFileSync("src/pages/sales/create.tsx", "utf8");
  assert.match(desktop, /isServiceOrderMode && copySources\.length > 0 && \(\s*<Button/);
  assert.match(desktop, /sources\.map\(/);
  const phone = readFileSync("src/pages/m/screens/orders/ServiceOrdersScreen.tsx", "utf8");
  assert.match(phone, /copySources\.includes\("SO"\)/);
  assert.match(phone, /copySources\.includes\("CO"\)/);
});

test("QA cannot turn a service order into a sales order", async () => {
  for (const isServiceOrder of [false, 0, "", "false"]) {
    const res = await call("QA", "PUT", "/so-sv", { isServiceOrder });
    assert.equal(res.status, 403, JSON.stringify(isServiceOrder));
  }
});

test("an account that may edit but not confirm service orders cannot confirm one by editing its status", async () => {
  const mayEdit = ["product-pricing:read", "service-orders:update"];
  const put = (body, list, id = "so-sv") => call("QA", "PUT", `/${id}`, body, "/api/sales-orders", list);
  for (const status of ["CONFIRMED", "IN_PRODUCTION"]) {
    const refused = await put({ status }, mayEdit);
    assert.equal(refused.status, 403, status);
    assert.equal(refused.db.seen.some((q) => /^\s*(INSERT INTO|UPDATE|DELETE FROM)/i.test(q)), false, status);
    assert.notEqual((await put({ status }, [...mayEdit, "service-orders:confirm"])).status, 403, status);
  }
  // Cancelling the draft first is no way round it; undoing the cancel of a confirmed one stays open.
  for (const status of ["CONFIRMED", "IN_PRODUCTION", "READY_TO_SHIP", "DRAFT"]) {
    assert.equal((await put({ status }, mayEdit, "so-cancelled-draft")).status, 403, `cancelled draft to ${status}`);
  }
  assert.notEqual((await put({ status: "IN_PRODUCTION" }, mayEdit, "so-cancelled-confirmed")).status, 403);
  assert.notEqual((await put({ notes: "x" }, mayEdit)).status, 403);
  assert.notEqual((await put({ status: "CANCELLED" }, mayEdit)).status, 403);
});

test("the help tool says who can use the service order pages", async () => {
  const canDo = async (...held) => {
    const answer = await explainScreen({ path: "/service-order/create" }, "https://erp.test", async (r, a) => held.includes(`${r}:${a}`));
    return answer.value.screen.actions.find((x) => x.label === "Save as Draft").canDo;
  };
  const so = ["service-orders:read", "service-orders:create"];
  assert.equal(await canDo(...so, "product-pricing:read"), true);
  assert.equal(await canDo(...so), false);
});

test("a role with neither permission is refused before the database", async () => {
  for (const [method, path, body] of service) {
    const res = await call("HR", method, path, body);
    assert.equal(res.status, 403, `${method} ${path}`);
    assert.equal(res.db.seen.length, 0, `${method} ${path}`);
  }
});

test("R&D holds service-orders but not selling prices, so it stays refused", async () => {
  for (const [method, path, body] of service) {
    assert.equal((await call("R_AND_D", method, path, body)).status, 403, `${method} ${path}`);
  }
});

test("the phone shows the same buttons the server allows", () => {
  const as = (...held) => (action) => canUseServiceOrders((r, a) => held.includes(r) || held.includes(`${r}:${a}`), action);
  assert.equal(as("sales-orders")("create"), true);
  assert.equal(as("service-orders", "product-pricing")("create"), true);
  assert.equal(as("service-orders")("create"), false);
  assert.equal(as("service-orders:read", "product-pricing")("create"), false);
});

test("OFFICE keeps both kinds", async () => {
  for (const [method, path, body] of [...service, ["GET", ""], ["GET", "/so-normal"], ["DELETE", "/so-normal"]]) {
    assert.notEqual((await call("OFFICE", method, path, body)).status, 403, `${method} ${path}`);
  }
});
