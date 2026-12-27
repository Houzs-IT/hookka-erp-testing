// The production figures of the order lists come from a short list of their own.
// The real handler and the real helpers. Made-up data.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { sqliteD1, needsSqlite } from "./_sqlite-d1.mjs";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* Node 22.6+ strips types natively */
}
const imp = async (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const { orderProgressUrl, progressByOrder } = await imp("src/lib/order-list-progress.ts");

const DDL = `
CREATE TABLE sales_orders (id TEXT, status TEXT, isServiceOrder BOOLEAN, customer_id TEXT);
CREATE TABLE consignment_orders (id TEXT, status TEXT, customer_id TEXT);
CREATE TABLE production_orders (id TEXT, orgId TEXT, salesOrderId TEXT, consignmentOrderId TEXT, status TEXT,
  currentDepartment TEXT, progress INTEGER, quantity INTEGER, created_at TEXT);
`;
const po = (id, over) => ({ id, orgId: "hookka", salesOrderId: null, consignmentOrderId: null, status: "PENDING", currentDepartment: "FAB_CUT", progress: 10, quantity: 1, created_at: "2026-12-01", ...over });
const ROWS = {
  sales_orders: [
    { id: "so-1", status: "IN_PRODUCTION", isServiceOrder: 0, customer_id: "c1" },
    { id: "so-2", status: "READY_TO_SHIP", isServiceOrder: null, customer_id: "c1" },
    { id: "so-3", status: "INVOICED", isServiceOrder: 0, customer_id: "c1" },
    { id: "sv-1", status: "CLOSED", isServiceOrder: 1, customer_id: "c1" },
  ],
  consignment_orders: [{ id: "co-1", status: "CONFIRMED", customer_id: "c1" }, { id: "co-2", status: "DELIVERED", customer_id: "c1" }],
  production_orders: [
    po("p1", { salesOrderId: "so-1", status: "COMPLETED", progress: 100 }),
    po("p2", { salesOrderId: "so-1", currentDepartment: "PACKING", progress: 40, quantity: 2 }),
    po("p3", { salesOrderId: "so-2", status: "COMPLETED", progress: 100 }),
    po("p4", { salesOrderId: "so-3", status: "COMPLETED", progress: 100 }),
    po("p5", { salesOrderId: "sv-1", status: "COMPLETED", progress: 100 }),
    po("p6", { consignmentOrderId: "co-1", status: "COMPLETED", progress: 100 }),
    po("p7", { consignmentOrderId: "co-1" }),
    po("p8", { consignmentOrderId: "co-2", status: "COMPLETED" }),
    po("p9", { salesOrderId: "so-1", orgId: "another" }),
  ],
};

async function ask(path, role = "SUPER_ADMIN") {
  const d = sqliteD1(DDL, ROWS);
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", d.DB);
    c.set("userRole", role);
    c.set("userId", "u");
    c.set("orgId", "hookka");
    await next();
  });
  app.route("/api/production-orders", (await imp("src/api/routes/production-orders.ts")).default);
  const res = await app.request(path, {}, {}, { waitUntil() {}, passThroughOnException() {} });
  return { status: res.status, body: await res.json() };
}

test("sales: the orders still being made, with only what the list shows", needsSqlite, async () => {
  const { status, body } = await ask(orderProgressUrl("sales"));
  assert.equal(status, 200);
  assert.deepEqual(body.data.map((r) => r.orderId).sort(), ["so-1", "so-1", "so-2"]);
  assert.deepEqual(body.data.find((r) => r.progress === 40), { orderId: "so-1", status: "PENDING", currentDepartment: "PACKING", progress: 40, quantity: 2 });
});

test("service: every service order, finished ones too, and no sales order", needsSqlite, async () => {
  const { body } = await ask(orderProgressUrl("service"));
  assert.deepEqual(body.data.map((r) => r.orderId), ["sv-1"]);
});

test("consignment: found by the consignment order, so the column can show 1/2", needsSqlite, async () => {
  const { body } = await ask(orderProgressUrl("consignment"));
  const of = progressByOrder(body)["co-1"];
  assert.equal(of.length, 2);
  assert.equal(of.filter((p) => p.status === "COMPLETED").length, 1);
});

test("anything else is refused in plain words", needsSqlite, async () => {
  const { status, body } = await ask("/api/production-orders/progress");
  assert.equal(status, 400);
  assert.match(body.error, /sales, service or consignment/);
});

test("figures that are not here yet are not read as an order without production", () => {
  assert.equal(progressByOrder(null), null);
  assert.equal(progressByOrder({ success: false }), null);
  assert.deepEqual(progressByOrder({ success: true, data: [] }), {});
});

test("the two lists no longer download every production order", () => {
  for (const f of ["src/pages/sales/index.tsx", "src/pages/consignment/index.tsx"]) {
    const src = readFileSync(f, "utf8");
    assert.doesNotMatch(src, /production-orders\?fields=minimal/, f);
    assert.match(src, /if \(!linkedPOMap\) return/, f);
  }
});
