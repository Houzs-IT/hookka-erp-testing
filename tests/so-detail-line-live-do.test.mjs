// so-detail-line-live-do.test.mjs — HK-0220. A line moved off a cancelled DO
// onto a new one still showed "DO-2612-044 · CANCELLED" on the Overdue card,
// because GET /api/sales-orders/:id kept whichever DO row came back first.
// Rows copy the shape of SO-2612-015 (prod read, 14 Dec); ids made up.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Hono } from "hono";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // Native type-stripping handles it on newer Node.
}
register("./tests/_alias-loader.mjs", pathToFileURL("./"));

const { default: salesOrdersApp } = await import(
  pathToFileURL(resolve(process.cwd(), "src/api/routes/sales-orders.ts")).href
);

const SO = { id: "so-1", companySOId: "SO-2612-015", status: "CONFIRMED" };
const POS = [
  { id: "po-1", poNo: "SO-2612-015-01", status: "COMPLETED" },
  { id: "po-2", poNo: "SO-2612-015-02", status: "COMPLETED" },
];
const DOS = [
  { id: "do-44", doNo: "DO-2612-044", status: "CANCELLED" },
  { id: "do-48", doNo: "DO-2612-048", status: "INVOICED" },
  { id: "do-57", doNo: "DO-2612-057", status: "LOADED" },
  { id: "do-999", doNo: "DO-2612-999", status: "INVOICED" },
  { id: "do-1000", doNo: "DO-2612-1000", status: "DRAFT" },
];

function db(doItems) {
  const rows = (sql) =>
    /FROM production_orders\s+WHERE salesOrderId/i.test(sql) ? POS
    : /FROM delivery_orders d\b/i.test(sql) ? DOS
    : /SELECT productionOrderId, deliveryOrderId\s+FROM delivery_order_items/i.test(sql) ? doItems
    : [];
  return {
    prepare(sql) {
      const stmt = {
        bind() { return stmt; },
        async first() { return /FROM sales_orders WHERE id/i.test(sql) ? SO : null; },
        async all() { return { results: rows(sql) }; },
        async run() { return { success: true }; },
      };
      return stmt;
    },
  };
}

async function linkedPOs(doItems) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("userRole", "SUPER_ADMIN");
    c.set("DB", db(doItems));
    await next();
  });
  app.route("/", salesOrdersApp);
  const res = await app.request("/so-1");
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return Object.fromEntries(body.linkedPOs.map((p) => [p.poNo, `${p.deliveryDoNo} ${p.deliveryStatus}`]));
}

test("a line moved off a cancelled DO shows its live DO, whichever row comes first", async () => {
  const cancelledFirst = [
    { productionOrderId: "po-1", deliveryOrderId: "do-44" },
    { productionOrderId: "po-2", deliveryOrderId: "do-48" },
    { productionOrderId: "po-1", deliveryOrderId: "do-57" },
  ];
  for (const items of [cancelledFirst, [...cancelledFirst].reverse()]) {
    assert.deepEqual(await linkedPOs(items), {
      "SO-2612-015-01": "DO-2612-057 LOADED",
      "SO-2612-015-02": "DO-2612-048 INVOICED",
    });
  }
});

test("a line whose only DO was cancelled still shows that DO", async () => {
  const out = await linkedPOs([{ productionOrderId: "po-1", deliveryOrderId: "do-44" }]);
  assert.equal(out["SO-2612-015-01"], "DO-2612-044 CANCELLED");
  assert.equal(out["SO-2612-015-02"], " ");
});

test("between two live DOs the newer number wins, past 999 too", async () => {
  const out = await linkedPOs([
    { productionOrderId: "po-1", deliveryOrderId: "do-1000" },
    { productionOrderId: "po-1", deliveryOrderId: "do-999" },
  ]);
  assert.equal(out["SO-2612-015-01"], "DO-2612-1000 DRAFT");
});
