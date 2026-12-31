// The product price is only a reference (owner 2026-12-31): whichever way it is
// changed, no customer's price moves. On real Postgres, through the whole app.
// Made-up data.
import test from "node:test";
import assert from "node:assert/strict";
import { wholeApp } from "./_app.mjs";

const { db, call } = wholeApp();
const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
const seats = (priceSen) => [{ height: "28", priceSen, tier: "PRICE_2" }];
const good = (r) => {
  assert.ok([200, 201].includes(r.status), `${r.status} ${JSON.stringify(r.body).slice(0, 500)}\n${r.errors.join("\n").slice(0, 1500)}`);
  return r.body?.data ?? r.body;
};
db.raw.exec(`
  INSERT INTO customers (id, code, name, is_active, credit_limit_sen, customer_stage, phone, contact_name) VALUES
    ('c1', 'C-1', 'Shop One', 1, 1000000000, 'ACTIVE', '000', 'Desk'), ('c2', 'C-2', 'Shop Two', 1, 1000000000, 'ACTIVE', '000', 'Desk');
  INSERT INTO delivery_hubs (id, customer_id, code, short_name, state, address, is_default) VALUES ('h1', 'c1', 'H1', 'Main', 'Johor', 'Test Road 1', 1);
  INSERT INTO raw_materials (id, item_code, description, base_uom, item_group, is_active, balance_qty) VALUES ('r2', 'FAB-2', 'Fabric 2', 'M', 'B.M-FABR', 1, 0);
  INSERT INTO fabric_trackings (id, fabric_code, price_tier) VALUES ('f2', 'FAB-2', 'PRICE_2');`);

let n = 0;
/** A bed, or a sofa with one size, assigned the old way: a row without any price. */
function product({ sofa = false, price = 50000, dated = [], assigned = true } = {}) {
  const id = `p${++n}`;
  db.raw.prepare(`INSERT INTO products (id, code, name, category, base_model, size_code, size_label, status, base_price_sen, price1_sen, seat_height_prices) VALUES (?, ?, ?, ?, ?, 'K', 'K', 'ACTIVE', ?, ?, ?)`)
    .run(id, `CODE-${id}`, `Name ${id}`, sofa ? "SOFA" : "BEDFRAME", `M-${id}`, sofa ? null : price, sofa || price === null ? null : price - 5000, sofa ? JSON.stringify(seats(price)) : null);
  dated.forEach(([day, sen, at], i) => db.raw.prepare(`INSERT INTO product_prices (id, product_id, base_price_sen, seat_height_prices, effective_from, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(`pp-${id}-${i}`, id, sofa ? null : sen, sofa ? JSON.stringify(seats(sen)) : null, day, at ?? `${day}T00:00:00Z`));
  if (assigned) db.raw.prepare("INSERT INTO customer_products (id, customer_id, product_id) VALUES (?, 'c1', ?)").run(`cp-${id}`, id);
  return id;
}
const shown = (r) => r.seatHeightPrices?.[0]?.priceSen ?? r.basePriceSen;
const customerPrice = async (id, asOf = today, customer = "c1") =>
  shown(good(await call("GET", `/api/customer-products?customerId=${customer}&asOf=${asOf}`)).find((r) => r.productId === id));
const change = async (id, sen, day = today) => good(await call("POST", `/api/products/${id}/prices`, { basePriceSen: sen, effectiveFrom: day }));
async function orderLine(id, day = today) {
  const made = good(await call("POST", "/api/sales-orders", {
    customerId: "c1", customerState: "Johor", customerDeliveryDate: "2030-02-01", companySODate: day,
    items: [{ productId: id, productCode: `CODE-${id}`, productName: "x", itemCategory: "BEDFRAME", fabricCode: "FAB-2", quantity: 1, basePriceSen: 0 }],
  }));
  return good(await call("GET", `/api/sales-orders/${made.id ?? made.salesOrder?.id}`)).items[0].basePriceSen;
}

const WAYS = {
  "Change price": (id) => change(id, 99000),
  "Change price, dated back": (id) => change(id, 99000, "2020-01-01"),
  "the product form": async (id) => good(await call("PUT", `/api/products/${id}`, { basePriceSen: 99000 })),
  // The sheet is in ringgit.
  "the Excel import": async (id) => good(await call("POST", "/api/products/bulk-import", { rows: [{ code: `CODE-${id}`, basePriceSen: 990 }] })),
};
for (const [way, go] of Object.entries(WAYS)) {
  test(`${way}: the customer's price and the next order stay, the product changes`, async () => {
    const id = product();
    await go(id);
    assert.equal(shown(good(await call("GET", `/api/products/${id}`))), 99000);
    assert.equal(await customerPrice(id), 50000);
    assert.equal(await orderLine(id), 50000);
  });
}

test("a product price row removed: the customer keeps the price it had", async () => {
  const id = product({ dated: [["2026-01-01", 60000]] });
  good(await call("DELETE", `/api/products/price-row/pp-${id}-0`));
  assert.equal(shown(good(await call("GET", `/api/products/${id}`))), 50000);
  assert.equal(await customerPrice(id), 60000);
});

test("newly assigned, in each of the three ways: the price of that day is the customer's", async () => {
  const [a, b, d] = [product({ assigned: false }), product({ assigned: false }), product({ assigned: false, dated: [["2026-01-01", 61000]] })];
  good(await call("POST", "/api/customer-products", { customerId: "c2", productId: a }));
  good(await call("POST", "/api/customer-products/bulk-assign", { customerId: "c2", productIds: [b] }));
  good(await call("POST", "/api/customer-products/copy-from-master", { customerId: "c2", productIds: [d] }));
  // Written straight to the table: only what the assignment stored can hold the price.
  db.raw.prepare("UPDATE products SET base_price_sen = 99000").run();
  db.raw.prepare("INSERT INTO product_prices (id, product_id, base_price_sen, effective_from) VALUES ('late', ?, 99000, ?)").run(d, today);
  assert.deepEqual([await customerPrice(a, today, "c2"), await customerPrice(b, today, "c2"), await customerPrice(d, today, "c2")], [50000, 50000, 61000]);
});

test("a past order date still gives the price of that date, a future product price is not taken along", async () => {
  const id = product({ dated: [["2026-03-01", 60000], ["2026-06-01", 70000], ["2098-01-01", 95000]] });
  await change(id, 99000, "2020-01-01");
  await change(id, 99000);
  for (const [day, sen] of [["2026-02-01", 50000], ["2026-04-01", 60000], ["2026-07-01", 70000], [today, 70000], ["2098-02-01", 70000]]) {
    assert.equal(await customerPrice(id, day), sen, day);
  }
  assert.equal(await orderLine(id, "2026-04-01"), 60000);
});

test("two sofa prices of the same date: the later saved one is kept", async () => {
  const id = product({ sofa: true, price: 40000, dated: [["2026-12-01", 109000, "2026-12-31T07:00:00Z"], ["2026-12-01", 104000, "2026-12-31T06:00:00Z"]] });
  good(await call("POST", "/api/customer-products/copy-from-master", { customerId: "c2", productIds: [id] }));
  good(await call("POST", `/api/products/${id}/prices`, { seatHeightPrices: seats(200000), effectiveFrom: today }));
  assert.equal(await customerPrice(id), 109000);
  assert.equal(await customerPrice(id, today, "c2"), 109000);
});

test("a price of the customer's own is never overwritten; only its empty field is filled", async () => {
  const id = product();
  db.raw.prepare("UPDATE customer_products SET base_price_sen = 47000 WHERE id = ?").run(`cp-${id}`);
  good(await call("PUT", `/api/products/${id}`, { basePriceSen: 99000, price1Sen: 98000 }));
  const [r] = good(await call("GET", "/api/customer-products?customerId=c1")).filter((x) => x.productId === id);
  assert.deepEqual([r.basePriceSen, r.price1Sen], [47000, 45000]);
});

test("the customer's own price is changed on the customer side", async () => {
  const id = product();
  await change(id, 99000);
  good(await call("POST", `/api/customer-products/cp-${id}/prices`, { basePriceSen: 52000, effectiveFrom: today }));
  assert.equal(await customerPrice(id), 52000);
  assert.equal(await orderLine(id), 52000);
  assert.equal(shown(good(await call("GET", `/api/products/${id}`))), 99000);
});

test("a first customer price dated later: until then the old price, also when the product changes", async () => {
  const id = product();
  good(await call("POST", `/api/customer-products/cp-${id}/prices`, { basePriceSen: 52000, price1Sen: null, effectiveFrom: "2098-01-01" }));
  good(await call("PUT", `/api/products/${id}`, { basePriceSen: 99000, price1Sen: 98000 }));
  assert.equal(await customerPrice(id), 50000);
  assert.equal(await customerPrice(id, "2098-01-02"), 52000);
  const later = good(await call("GET", "/api/customer-products?customerId=c1&asOf=2098-01-02")).find((x) => x.productId === id);
  assert.equal(later.price1Sen, 45000);
});

test("a product without a price takes its first one; the change after that stays away", async () => {
  const id = product({ price: null });
  await change(id, 50000);
  assert.equal(await customerPrice(id), 50000);
  await change(id, 99000);
  assert.equal(await customerPrice(id), 50000);
});

test("saving something else on the product stores no customer price", async () => {
  const id = product();
  good(await call("PUT", `/api/products/${id}`, { name: "New name" }));
  assert.equal(db.raw.prepare("SELECT base_price_sen AS s FROM customer_products WHERE id = ?").get(`cp-${id}`).s, null);
});
