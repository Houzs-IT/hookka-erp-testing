// Rack stock-in from the rack QR page: the piece's name and order come from its own record,
// only that piece is moved, and one request is bounded. Real route over SQLite.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Hono } from "hono";
import { sqliteD1, needsSqlite } from "./_sqlite-d1.mjs";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* Node 22.6+ strips types natively */
}
const route = (await import(pathToFileURL(resolve(process.cwd(), "src/api/routes/public-rack-qr.ts")).href)).default;

const DDL = `
CREATE TABLE rack_locations (id TEXT, rack TEXT, status TEXT);
CREATE TABLE production_orders (id TEXT, poNo TEXT, productName TEXT, productCode TEXT, sizeLabel TEXT, salesOrderNo TEXT);
CREATE TABLE job_cards (id TEXT, productionOrderId TEXT, wipLabel TEXT, rackingNumber TEXT, updated_at TEXT);
CREATE TABLE rack_items (id INTEGER PRIMARY KEY AUTOINCREMENT, rackLocationId TEXT, productionOrderId TEXT, productCode TEXT, productName TEXT, sizeLabel TEXT, customerName TEXT, qty INTEGER, stockedInDate TEXT, notes TEXT);
CREATE TABLE users (id TEXT, email TEXT, displayName TEXT);
CREATE TABLE stock_movements (id TEXT, type TEXT, rackLocationId TEXT, rackLabel TEXT, productionOrderId TEXT, productCode TEXT, productName TEXT, quantity INTEGER, reason TEXT, performedBy TEXT, created_at TEXT);
`;
const seed = () =>
  sqliteD1(DDL, {
    rack_locations: [{ id: "r1", rack: "A1" }, { id: "r2", rack: "A2" }],
    production_orders: [{ id: "po1", poNo: "PO-1", productName: "Frame", salesOrderNo: "SO-1" }],
    job_cards: [{ id: "jc1", productionOrderId: "po1", wipLabel: "Divan" }],
    rack_items: [
      { rackLocationId: "r1", productionOrderId: "po1", productName: "Divan", notes: "SO SO-1" },
      { rackLocationId: "r1", productionOrderId: "po9", productName: "Other piece", notes: "SO SO-9" },
    ],
  });

async function stockIn(d, items) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", d.DB);
    c.set("userId", "u1");
    c.set("userRole", "SUPER_ADMIN");
    await next();
  });
  app.route("/", route);
  return app.request("/r2/stock-in", { method: "POST", body: JSON.stringify({ items }), headers: { "content-type": "application/json" } });
}
const rows = (d) => d.all("SELECT rackLocationId AS r, productName AS n, notes FROM rack_items ORDER BY id");

test("the record names the piece; only that piece moves", needsSqlite, async () => {
  const d = seed();
  const res = await stockIn(d, [{ productionOrderId: "po1", jobCardId: "jc1", description: "Other piece", salesOrderNo: "SO-9" }]);
  assert.equal(res.status, 200);
  assert.deepEqual(rows(d).map((x) => `${x.r}|${x.n}|${x.notes}`), ["r1|Other piece|SO SO-9", "r2|Divan|SO SO-1"]);
});

test("an unknown order, a card from another order, or too many items writes nothing", needsSqlite, async () => {
  for (const items of [
    [{ productionOrderId: "nope", description: "Divan" }],
    [{ productionOrderId: "po1", jobCardId: "zz" }],
    Array.from({ length: 201 }, () => ({ description: "loose" })),
  ]) {
    const d = seed();
    const res = await stockIn(d, items);
    assert.equal(res.status, 400);
    assert.equal(rows(d).length, 2);
  }
});
