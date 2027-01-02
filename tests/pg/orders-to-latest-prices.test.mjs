// Owner 2027-01-01: the December orders follow the customer's latest price, the
// invoiced ones too while no money has come in. On real Postgres, through the whole
// app, invoice edit and ledger included. Made-up data.
import test from "node:test";
import assert from "node:assert/strict";
import { wholeApp } from "./_app.mjs";

const { db, call } = wholeApp();
const run = (sql, ...a) => db.raw.prepare(sql).run(...a);
const one = (sql, ...a) => db.raw.prepare(sql).get(...a);
const good = (r) => {
  assert.ok([200, 201].includes(r.status), `${r.status} ${JSON.stringify(r.body).slice(0, 500)}\n${r.errors.join("\n").slice(0, 1500)}`);
  return r.body?.data ?? r.body;
};
const opt = (value, priceSen) => ({ value, priceSen });
run("INSERT INTO kv_config (key, value) VALUES ('variants-config', ?)", JSON.stringify({
  divanHeights: [opt('8"', 0), opt('10"', 5000)], legHeights: [opt('2"', 0), opt('6"', 9900)], totalHeights: [opt('12"', 0)],
  specials: [opt("Left Drawer", 15000)], sofaLegHeights: [opt('6"', 2000)], sofaSpecials: [opt("Cup Holder", 7000)],
}));
const seats = (sen) => JSON.stringify([{ height: "28", priceSen: sen, tier: "PRICE_2" }]);
db.raw.exec(`
  INSERT INTO customers (id, code, name, is_active, credit_limit_sen, customer_stage, outstanding_sen) VALUES ('c1', 'C-1', 'Shop One', 1, 1000000000, 'ACTIVE', 0);
  INSERT INTO raw_materials (id, item_code, description, base_uom, item_group, is_active, balance_qty) VALUES
    ('r1', 'BED-F', 'Fabric 1', 'M', 'B.M-FABR', 1, 0), ('r2', 'SOFA-F', 'Fabric 2', 'M', 'S.M-FABR', 1, 0);
  INSERT INTO fabric_trackings (id, fabric_code, price_tier) VALUES ('f1', 'BED-F', 'PRICE_2'), ('f2', 'SOFA-F', 'PRICE_2');
  INSERT INTO products (id, code, name, category, base_model, size_code, size_label, status, base_price_sen, seat_height_prices) VALUES
    ('bed', 'BED-K', 'Bed', 'BEDFRAME', 'BED', 'K', 'K', 'ACTIVE', 99900, NULL),
    ('sofa', 'SF-1A', 'Sofa', 'SOFA', 'SF', '1A', '1A', 'ACTIVE', NULL, '${seats(99900)}');
  INSERT INTO customer_products (id, customer_id, product_id, base_price_sen) VALUES ('cpb', 'c1', 'bed', 40000);
  INSERT INTO customer_products (id, customer_id, product_id, seat_height_prices) VALUES ('cps', 'c1', 'sofa', '${seats(40000)}');
  INSERT INTO customer_product_prices (id, customer_product_id, base_price_sen, effective_from, created_at) VALUES ('d1', 'cpb', 50000, '2026-12-30', '2026-12-30T00:00:00Z');
  INSERT INTO customer_product_prices (id, customer_product_id, seat_height_prices, effective_from, created_at) VALUES ('d2', 'cps', '${seats(60000)}', '2026-12-30', '2026-12-30T00:00:00Z');`);

/** An order as it was written in the month, a bed (drawer, 10" divan, RM 10 off) and a sofa, all at RM 400. */
function order(id, { day = "2026-12-05", status = "INVOICED", service = 0 } = {}) {
  run("INSERT INTO sales_orders (id, company_so, company_so_id, company_so_date, customer_id, customer_name, status, is_service_order, subtotal_sen, total_sen, org_id) VALUES (?, ?, ?, ?, 'c1', 'Shop One', ?, ?, 79000, 79000, 'hookka')", id, id, id, day, status, service);
  const line = (n, product, code, cat, fabric, size, leg, divan, special, discount) =>
    run(`INSERT INTO sales_order_items (id, sales_order_id, line_no, product_id, product_code, product_name, item_category, fabric_code, size_code, size_label, quantity, leg_height_inches, divan_height_inches, special_order, base_price_sen, unit_price_sen, line_total_sen, discount_sen)
         VALUES (?, ?, ?, ?, ?, 'x', ?, ?, ?, ?, 1, ?, ?, ?, 40000, 40000, ?, ?)`, `${id}-${n}`, id, n, product, code, cat, fabric, size, size, leg, divan, special, 40000 - discount, discount);
  line(1, "bed", "BED-K", "BEDFRAME", "BED-F", "K", 2, 10, "Left Drawer", 1000);
  line(2, "sofa", "SF-1A", "SOFA", "SOFA-F", "28", 6, null, "Cup Holder", 0);
}
function invoice(id, so, { status = "SENT", paid = 0 } = {}) {
  run("INSERT INTO invoices (id, invoice_no, sales_order_id, customer_id, customer_name, status, subtotal_sen, total_sen, paid_amount, invoice_date, org_id) VALUES (?, ?, ?, 'c1', 'Shop One', ?, 79000, 79000, ?, '2026-12-20', 'hookka')", id, id, so, status, paid);
  for (const [n, code, total, off] of [[1, "BED-K", 39000, 1000], [2, "SF-1A", 40000, 0]])
    run("INSERT INTO invoice_items (id, invoice_id, product_code, product_name, quantity, unit_price_sen, base_price_sen, discount_sen, total_sen, so_item_id) VALUES (?, ?, ?, 'x', 1, 40000, 40000, ?, ?, ?)", `${id}-${n}`, id, code, off, total, `${so}-${n}`);
}
const go = async (query = "") => {
  const r = await call("POST", `/api/import/orders-to-latest-prices?from=2026-12-01&to=2026-12-31${query}`);
  good(r);
  return r.body;
};
const total = (id) => one("SELECT total_sen AS s FROM sales_orders WHERE id = ?", id).s;
// bed 500 + divan 50 + drawer 150 - 10 off; sofa 600 + leg 20 + holder 70
const LATEST = 69000 + 69000;

order("SO-1"); invoice("INV-1", "SO-1");
order("SO-2", { status: "IN_PRODUCTION" });
order("SO-PAID"); invoice("INV-PAID", "SO-PAID", { status: "PARTIAL_PAID", paid: 100 });
order("SO-SERVICE", { service: 1, status: "CONFIRMED" });
order("SO-CANCELLED", { status: "CANCELLED" });
order("SO-NOV", { day: "2026-11-30", status: "IN_PRODUCTION" });
const LEFT_ALONE = ["SO-PAID", "SO-SERVICE", "SO-CANCELLED", "SO-NOV"];

test("a dry run tells what would change and writes nothing", async () => {
  const r = await go();
  assert.equal(r.dryRun, true);
  assert.deepEqual([...new Set(r.lines.map((l) => l.so))].sort(), ["SO-1", "SO-2"]);
  assert.deepEqual(r.lines.filter((l) => l.so === "SO-1").map((l) => l.now.lineTotalSen), [69000, 69000]);
  assert.deepEqual(r.paid, ["SO-PAID"]);
  assert.deepEqual(r.invoices.map((i) => [i.id, i.edits.map((e) => e.unitSen)]), [["INV-1", [70000, 69000]]]);
  assert.equal(total("SO-1"), 79000);
});

test("for real: the orders take the customer's latest price and options, nothing else moves", async () => {
  await go("&dryRun=false");
  assert.equal(total("SO-1"), LATEST);
  assert.equal(total("SO-2"), LATEST);
  for (const id of LEFT_ALONE) assert.equal(total(id), 79000, id);
  const bed = one("SELECT base_price_sen AS b, divan_price_sen AS d, leg_price_sen AS l, special_order_price_sen AS s, discount_sen AS o FROM sales_order_items WHERE id = 'SO-1-1'");
  assert.deepEqual({ ...bed }, { b: 50000, d: 5000, l: 0, s: 15000, o: 1000 });
  // The sofa's own leg list, not the bed's RM 99.
  assert.equal(one("SELECT leg_price_sen AS l FROM sales_order_items WHERE id = 'SO-1-2'").l, 2000);
  assert.equal(one("SELECT count(*) AS n FROM price_overrides WHERE so_id = 'SO-1'").n, 2);
});

test("then the invoices, through the ordinary invoice edit, come to the same total", async () => {
  const { lines, invoices } = await go();
  assert.equal(lines.length, 0, "the orders are done");
  for (const i of invoices) {
    const priceEdits = i.edits.map((e) => ({ id: e.id, baseSen: e.baseSen, divanSen: e.divanSen, legSen: e.legSen, totalHeightSen: e.totalHeightSen, specialSen: e.specialSen, discountSen: e.discountSen, allowZero: false }));
    good(await call("PUT", `/api/invoices/${i.id}`, { priceEdits }));
  }
  assert.equal(one("SELECT total_sen AS s FROM invoices WHERE id = 'INV-1'").s, LATEST);
  assert.equal(one("SELECT total_sen AS s FROM invoices WHERE id = 'INV-PAID'").s, 79000);
  assert.equal(total("SO-1"), LATEST);
  const again = await go("&dryRun=false");
  assert.deepEqual([again.lines, again.invoices], [[], []]);
});
