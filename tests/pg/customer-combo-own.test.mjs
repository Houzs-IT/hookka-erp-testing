// A company-wide sofa combo price is only a reference (owner 2026-12-31): whichever
// way it is changed, no existing customer pays another price for the set. On real
// Postgres, through the whole app: price list, sales order, consignment order and
// quotation. Made-up data.
import test from "node:test";
import assert from "node:assert/strict";
import { wholeApp } from "./_app.mjs";

const { db, call } = wholeApp();
const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
const good = (r) => {
  assert.ok([200, 201].includes(r.status), `${r.status} ${JSON.stringify(r.body).slice(0, 500)}\n${r.errors.join("\n").slice(0, 1500)}`);
  return r.body?.data ?? r.body;
};
const run = (sql, ...a) => db.raw.prepare(sql).run(...a);
// As the database is before the first company combo change after a release.
db.raw.exec(`ALTER TABLE customers DROP COLUMN IF EXISTS own_combo_prices; ALTER TABLE sofa_combo_rules DROP COLUMN IF EXISTS from_company;
  INSERT INTO raw_materials (id, item_code, description, base_uom, item_group, is_active, balance_qty) VALUES ('r2', 'FAB-2', 'Fabric 2', 'M', 'S.M-FABR', 1, 0);
  INSERT INTO fabric_trackings (id, fabric_code, price_tier) VALUES ('f2', 'FAB-2', 'PRICE_2');
  INSERT INTO kv_config (key, value) VALUES ('variants-config', '{"sofaSizes":["28"]}') ON CONFLICT (key) DO UPDATE SET value = excluded.value;`);

// Every set costs 170,000 sen piece by piece. Each test has a model and a customer of its own.
const SHAPE = [["1A"], ["2A"]];
let n = 0;
function model(m = `M${++n}`) {
  for (const [piece, sen] of [["1A", 60000], ["2A", 110000]]) {
    run("INSERT INTO products (id, code, name, category, base_model, size_code, size_label, status, seat_height_prices) VALUES (?, ?, ?, 'SOFA', ?, ?, ?, 'ACTIVE', ?)",
      `${m}-${piece}`, `${m}-${piece}`, `Sofa ${piece}`, m, piece, piece, JSON.stringify([{ height: "28", priceSen: sen, tier: "PRICE_2" }]));
  }
  return m;
}
function customer() {
  const c = `c${++n}`;
  run("INSERT INTO customers (id, code, name, is_active, credit_limit_sen, customer_stage, phone, contact_name) VALUES (?, ?, ?, 1, 1000000000, 'ACTIVE', '000', 'Desk')", c, c, `Shop ${c}`);
  run("INSERT INTO delivery_hubs (id, customer_id, code, short_name, state, address, is_default) VALUES (?, ?, 'H1', 'Main', 'Johor', 'Test Road 1', 1)", `h${c}`, c);
  return c;
}
const rule = (m, sen, more = {}) => ({ baseModel: m, componentSizes: SHAPE, fabricTier: "PRICE_2", pricesByHeight: { 28: sen }, effectiveFrom: "2026-01-01", customerId: null, ...more });
/** Written straight to the table, as rules saved before this change are. */
function stored(m, sen, { day = "2026-01-01", tier = "PRICE_2", who = null } = {}) {
  const id = `old${++n}`;
  run("INSERT INTO sofa_combo_rules (id, base_model, component_sizes, fabric_tier, prices_by_height, customer_id, effective_from) VALUES (?, ?, ?, ?, ?, ?, ?)", id, m, JSON.stringify(SHAPE), tier, JSON.stringify({ 28: sen }), who, day);
  return id;
}
async function order(kind, c, m, day = today) {
  const made = good(await call("POST", `/api/${kind}`, {
    customerId: c, customerState: "Johor", customerDeliveryDate: "2030-02-01", hookkaExpectedDD: "2030-01-20", companySODate: day, companyCODate: day,
    items: ["1A", "2A"].map((p) => ({ productId: `${m}-${p}`, productCode: `${m}-${p}`, productName: p, itemCategory: "SOFA", fabricCode: "FAB-2", seatHeight: "28", sizeCode: "28", sizeLabel: "28", quantity: 1 })),
  }));
  return good(await call("GET", `/api/${kind}/${made.id ?? made.salesOrder?.id}`)).totalSen;
}
/** The set's price on a new sales order, a new consignment order and in what the order screen reads. */
async function pays(c, m, day = today) {
  const screen = good(await call("GET", `/api/sofa-combos?customerId=${c}&forOrder=true&baseModel=${m}`)).filter((r) => r.effectiveFrom <= day)
    .sort((a, b) => Number(!!b.customerId && !b.fromCompany) - Number(!!a.customerId && !a.fromCompany) || b.effectiveFrom.localeCompare(a.effectiveFrom))[0];
  return [await order("sales-orders", c, m, day), await order("consignment-orders", c, m, day), screen?.pricesByHeight["28"] ?? 170000];
}
const all3 = (sen) => [sen, sen, sen];
const add = async (body) => good(await call("POST", "/api/sofa-combos", body));

const WAYS = {
  "a new price from today": (m) => add(rule(m, 99000, { effectiveFrom: today })),
  "a new price dated back": (m) => add(rule(m, 99000, { effectiveFrom: "2020-01-01" })),
  "the price edited in place": async (m, id) => good(await call("PUT", `/api/sofa-combos/${id}`, rule(m, 99000))),
  "the rule turned into another customer's": async (m, id) => good(await call("PUT", `/api/sofa-combos/${id}`, rule(m, 99000, { customerId: customer() }))),
  "the rule deleted": async (_m, id) => good(await call("DELETE", `/api/sofa-combos/${id}`)),
};
for (const [way, change] of Object.entries(WAYS)) {
  test(`${way}: an existing customer still pays the old set price`, async () => {
    const [m, c] = [model(), customer()];
    const id = stored(m, 150000);
    assert.deepEqual(await pays(c, m), all3(150000));
    await change(m, id);
    assert.deepEqual(await pays(c, m), all3(150000));
    const list = good(await call("GET", `/api/sofa-combos?customerId=${c}&includeApplicableMaster=true&baseModel=${m}`));
    assert.deepEqual(list.map((r) => [r.customerId, r.fromCompany, r.pricesByHeight["28"]]), [[c, true, 150000]]);
  });
}

test("a combo added company-wide later does not reach an existing customer; a new customer gets it", async () => {
  const [m, c] = [model(), customer()];
  await add(rule(m, 99000));
  assert.deepEqual(await pays(c, m), all3(170000));
  assert.deepEqual(await pays(customer(), m), all3(99000));
});

test("a customer's rule turned into a company-wide one does not reach another customer", async () => {
  const [m, c, other] = [model(), customer(), customer()];
  const id = stored(m, 99000, { who: other });
  good(await call("PUT", `/api/sofa-combos/${id}`, rule(m, 99000)));
  assert.deepEqual(await pays(c, m), all3(170000));
});

test("a price agreed with the customer still comes first, also one for any fabric", async () => {
  const [m, c] = [model(), customer()];
  const id = stored(m, 150000);
  stored(m, 160000, { tier: "ANY", who: c });
  assert.deepEqual(await pays(c, m), all3(160000));
  good(await call("DELETE", `/api/sofa-combos/${id}`));
  assert.deepEqual(await pays(c, m), all3(160000));
});

test("past order dates keep the price of that date, a company price dated in the future never arrives", async () => {
  const [m, c] = [model(), customer()];
  stored(m, 150000);
  stored(m, 155000, { day: "2026-06-01" });
  stored(m, 90000, { day: "2098-01-01" });
  await add(rule(m, 99000, { effectiveFrom: today }));
  assert.deepEqual(await pays(c, m, "2026-04-01"), all3(150000));
  assert.deepEqual(await pays(c, m, "2026-07-01"), all3(155000));
  assert.deepEqual(await pays(c, m, "2098-02-01"), all3(155000));
});

test("the customer's price is changed on the customer side, also from the date the kept price has", async () => {
  const [m, c] = [model(), customer()];
  const id = stored(m, 150000);
  await add(rule(m, 99000, { effectiveFrom: today }));
  const own = await add(rule(m, 140000, { customerId: c }));
  assert.deepEqual(await pays(c, m), all3(140000));
  good(await call("DELETE", `/api/sofa-combos/${own.id}`));
  assert.deepEqual(await pays(c, m), all3(150000));
  // The kept price edited in place is the customer's own from then on.
  const kept = good(await call("GET", `/api/sofa-combos?customerId=${c}&baseModel=${m}`))[0];
  good(await call("PUT", `/api/sofa-combos/${kept.id}`, rule(m, 145000, { customerId: c })));
  assert.deepEqual(await pays(c, m), all3(145000));
  assert.equal(good(await call("GET", "/api/sofa-combos?customerId=null")).find((r) => r.id === id).pricesByHeight["28"], 150000);
});

test("Copy from Master adds a combo the customer has no price for and moves none it has", async () => {
  const [had, added, c] = [model(), model(), customer()];
  stored(had, 150000);
  await add(rule(had, 99000, { effectiveFrom: today }));
  await add(rule(added, 120000));
  assert.deepEqual(await pays(c, added), all3(170000));
  good(await call("POST", "/api/sofa-combos/copy-from-master", { customerId: c }));
  assert.deepEqual(await pays(c, had), all3(150000));
  assert.deepEqual(await pays(c, added), all3(120000));
  good(await call("POST", "/api/sofa-combos/copy-from-master", { customerId: c }));
  assert.equal(good(await call("GET", `/api/sofa-combos?customerId=${c}&baseModel=${added}`)).length, 1);
});

test("the quotation shows the customer's kept price, not the company's new one", async () => {
  const [m, c] = [model(), customer()];
  stored(m, 150000);
  run("INSERT INTO customer_products (id, customer_id, product_id) VALUES (?, ?, ?)", `cp${c}`, c, `${m}-1A`);
  await add(rule(m, 99000, { effectiveFrom: today }));
  const quote = good(await call("GET", `/api/customer-quotation?customerId=${c}`));
  assert.deepEqual(quote.sofaCombos.filter((r) => r.baseModel === m).map((r) => r.pricesByHeight["28"]), [150000]);
});

test("the two repricing tools bring a changed order back to the customer's kept set price", async () => {
  // The tools take these models only, and only prices with a date.
  const [m, c] = [model("5536"), customer()];
  for (const [piece, sen] of [["1A", 60000], ["2A", 110000]]) {
    run("INSERT INTO product_prices (id, product_id, base_price_sen, seat_height_prices, effective_from) VALUES (?, ?, ?, ?, '2026-01-01')",
      `pp-${piece}`, `${m}-${piece}`, sen, JSON.stringify([{ height: "28", priceSen: sen, tier: "PRICE_2" }]));
  }
  stored(m, 150000);
  for (const kind of ["sales-orders", "consignment-orders"]) await order(kind, c, m);
  await add(rule(m, 99000, { effectiveFrom: today }));
  for (const [kind, table, link] of [["so", "sales_orders", "sales_order"], ["co", "consignment_orders", "consignment_order"]]) {
    const { id } = db.raw.prepare(`SELECT id FROM ${table} WHERE customer_id = ?`).get(c);
    run(`UPDATE ${link}_items SET line_total_sen = line_total_sen + 5000 WHERE ${link}_id = ?`, id);
    const done = await call("POST", `/api/import/recompute-${kind}-sofa-prices?statuses=DRAFT`);
    good(done);
    const lines = db.raw.prepare(`SELECT line_total_sen AS sen FROM ${link}_items WHERE ${link}_id = ?`).all(id);
    assert.equal(lines.reduce((t, l) => t + Number(l.sen), 0), 150000, `${kind} ${JSON.stringify(done.body).slice(0, 600)}`);
  }
});
