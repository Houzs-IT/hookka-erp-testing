// A company-wide option price (heights, specials) is only a reference (owner
// 2026-12-31): whichever way it is changed, no existing customer pays another
// surcharge. On real Postgres, through the whole app: sales order, consignment order
// and quotation. Made-up data.
import test from "node:test";
import assert from "node:assert/strict";
import { wholeApp } from "./_app.mjs";
import { mergeVariantsConfig } from "../../src/lib/variants-config-merge.ts";

const { db, call } = wholeApp();
const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
const good = (r) => {
  assert.ok([200, 201].includes(r.status), `${r.status} ${JSON.stringify(r.body).slice(0, 500)}\n${r.errors.join("\n").slice(0, 1500)}`);
  return r.body?.data ?? r.body;
};
const run = (sql, ...a) => db.raw.prepare(sql).run(...a);
db.raw.exec(`
  INSERT INTO raw_materials (id, item_code, description, base_uom, item_group, is_active, balance_qty) VALUES
    ('r1', 'BED-F', 'Fabric 1', 'M', 'B.M-FABR', 1, 0), ('r2', 'SOFA-F', 'Fabric 2', 'M', 'S.M-FABR', 1, 0);
  INSERT INTO fabric_trackings (id, fabric_code, price_tier) VALUES ('f1', 'BED-F', 'PRICE_2'), ('f2', 'SOFA-F', 'PRICE_2');
  INSERT INTO products (id, code, name, category, base_model, size_code, size_label, status, base_price_sen, seat_height_prices) VALUES
    ('bed', 'BED-K', 'Bed', 'BEDFRAME', 'BED', 'K', 'K', 'ACTIVE', 100000, NULL),
    ('sofa', 'SF-1A', 'Sofa', 'SOFA', 'SF', '1A', '1A', 'ACTIVE', NULL, '[{"height":"28","priceSen":100000,"tier":"PRICE_2"}]');`);

const opt = (value, priceSen) => ({ value, priceSen });
const COMPANY = {
  divanHeights: [opt('8"', 0), opt('10"', 5000)],
  legHeights: [opt('2"', 0), { ...opt('7"', 16000), packSeparately: true }],
  totalHeights: [opt('12"', 0), opt('21"', 1100)],
  specials: [opt("Left Drawer", 15000), opt("HB Straight", 300)],
  sofaLegHeights: [opt('6"', 2000)],
  sofaSpecials: [opt("Cup Holder", 7000)],
  gaps: ['4"', '5"'], sofaSizes: ["28"], productionTimes: { a: 1 },
};
const PRICED = ["divanHeights", "legHeights", "totalHeights", "specials", "sofaLegHeights", "sofaSpecials"];
// bed 100000 + divan 5000 + leg 16000 + total 1100 + drawer 15000; sofa 100000 + leg 2000 + holder 7000
const TOTAL = 100000 + 5000 + 16000 + 1100 + 15000 + 100000 + 2000 + 7000;
const clone = (x) => JSON.parse(JSON.stringify(x));
const setKv = (key, v) => run("INSERT INTO kv_config (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, typeof v === "string" ? v : JSON.stringify(v));
const readKv = (key) => { const r = db.raw.prepare("SELECT value FROM kv_config WHERE key = ?").get(key); return r ? JSON.parse(r.value) : null; };
let n = 0;
function dated(scope, config, day = "2026-01-01") {
  run("INSERT INTO maintenance_config_history (id, scope, config, effective_from, created_at) VALUES (?, ?, ?, ?, '2026-01-01T00:00:00Z')", `h${++n}`, scope, JSON.stringify(config), day);
  return `h${n}`;
}
/** The company list as it is before the change under test, and two customers: one without a list, one with a partial one. */
function fresh() {
  db.raw.exec("DELETE FROM maintenance_config_history; DELETE FROM kv_config WHERE key LIKE 'variants-config%'; UPDATE customers SET is_active = 0;");
  setKv("variants-config", COMPANY);
  dated("master", COMPANY);
  const [plain, own] = [customer(), customer()];
  const partial = { ...clone(COMPANY), specials: [opt("Left Drawer", 9000)], sofaSpecials: [], legHeights: [opt('2"', 0)] };
  delete partial.productionTimes;
  setKv(`variants-config:${own}`, partial);
  dated(`customer:${own}`, partial, "2026-02-01");
  return { plain, own };
}
function customer() {
  const c = `c${++n}`;
  run("INSERT INTO customers (id, code, name, is_active, credit_limit_sen, customer_stage, phone, contact_name) VALUES (?, ?, ?, 1, 1000000000, 'ACTIVE', '000', 'Desk')", c, c, `Shop ${c}`);
  run("INSERT INTO delivery_hubs (id, customer_id, code, short_name, state, address, is_default) VALUES (?, ?, 'H1', 'Main', 'Johor', 'Test Road 1', 1)", `h${c}`, c);
  return c;
}
/** A bed and a sofa, each on an order of its own; both totals together. */
async function order(kind, c, special = ["Left Drawer", "Cup Holder"]) {
  const items = [
    { quantity: 1, productId: "bed", productCode: "BED-K", productName: "Bed", itemCategory: "BEDFRAME", fabricCode: "BED-F", sizeCode: "K", sizeLabel: "K", gapInches: 4, divanHeightInches: 10, legHeightInches: 7, specialOrder: special[0] },
    { quantity: 1, productId: "sofa", productCode: "SF-1A", productName: "Sofa", itemCategory: "SOFA", fabricCode: "SOFA-F", seatHeight: "28", sizeCode: "28", sizeLabel: "28", legHeightInches: 6, specialOrder: special[1] },
  ];
  let total = 0;
  for (const item of items) total += await orderOne(kind, c, item);
  return total;
}
async function orderOne(kind, c, item) {
  const made = good(await call("POST", `/api/${kind}`, {
    customerId: c, customerState: "Johor", customerDeliveryDate: "2030-02-01", hookkaExpectedDD: "2030-01-20", companySODate: today, companyCODate: today,
    // As a scanned order: options without a price.
    items: [item],
  }));
  return good(await call("GET", `/api/${kind}/${made.id ?? made.salesOrder?.id}`)).totalSen;
}
const pays = async (c, special) => [await order("sales-orders", c, special), await order("consignment-orders", c, special)];
const prices = (cfg) => Object.fromEntries(PRICED.map((k) => [k, Object.fromEntries((cfg?.[k] ?? []).map((o) => [o.value, o.priceSen]))]));
/** What the order screens offer: the two saved lists put together. */
async function screen(c) {
  const own = good(await call("GET", `/api/kv-config/variants-config:${c}`));
  return prices(mergeVariantsConfig(good(await call("GET", "/api/kv-config/variants-config")), own?.divanHeights ? own : null));
}
async function quote(c, asOf = today) {
  const m = good(await call("GET", `/api/customer-quotation?customerId=${c}&asOf=${asOf}`)).maintenanceConfig;
  return prices(m.customer ?? m.master);
}
const all = async (c) => ({ pays: await pays(c), screen: await screen(c), quote: await quote(c) });

const dearer = () => { const x = clone(COMPANY); for (const k of PRICED) for (const o of x[k]) o.priceSen += 90000; return x; };
const emptied = () => { const x = clone(COMPANY); for (const k of PRICED) x[k] = []; return x; };
const putKv = async (v) => good(await call("PUT", "/api/kv-config/variants-config", v));
const post = async (config, effectiveFrom = today) => good(await call("POST", "/api/maintenance-config/changes", { scope: "master", config, effectiveFrom }));

const WAYS = {
  "every price raised, as the Maintenance screen saves it": async () => { await post(dearer()); await putKv(dearer()); },
  "only the list the orders read is written (AI connector)": () => putKv(dearer()),
  "only the dated list is written": () => post(dearer()),
  "dated back": async () => { await post(dearer(), "2020-01-01"); await post(dearer(), "2026-03-01"); await putKv(dearer()); },
  "every option removed": async () => { await post(emptied()); await putKv(emptied()); },
  "a list left out altogether": async () => { const x = clone(COMPANY); delete x.specials; await post(x); await putKv(x); },
  "raised twice": async () => { await post(dearer()); await putKv(dearer()); const y = dearer(); y.specials[0].priceSen = 1; await post(y); await putKv(y); },
  "the tool that copies the saved list to the dated one": async () => { good(await call("POST", "/api/import/sync-maintenance-history-from-kv")); await putKv(dearer()); },
};
for (const [way, go] of Object.entries(WAYS)) {
  test(`${way}: no customer's surcharge moves`, async () => {
    const { plain, own } = fresh();
    const before = [await all(plain), await all(own)];
    assert.deepEqual(before[0].pays, [TOTAL, TOTAL]);
    assert.deepEqual(before[1].pays, [TOTAL - 6000, TOTAL - 6000]);
    assert.deepEqual(before[1].quote, before[1].screen, "the quotation says what the order charges");
    await go();
    assert.deepEqual([await all(plain), await all(own)], before);
  });
}

test("a dated company row removed: the quotation stays", async () => {
  const { plain, own } = fresh();
  const later = dated("master", dearer(), "2026-04-01");
  const before = [await quote(plain), await quote(own)];
  assert.equal(before[0].specials["Left Drawer"], 105000);
  good(await call("DELETE", `/api/maintenance-config/changes/${later}`));
  assert.deepEqual([await quote(plain), await quote(own)], before);
});

test("an option added later: offered at the company price of that day, and kept from then on", async () => {
  const { plain, own } = fresh();
  const more = clone(COMPANY); more.specials.push(opt("1 Piece Divan", 25000));
  await post(more); await putKv(more);
  for (const c of [plain, own]) {
    assert.equal((await screen(c)).specials["1 Piece Divan"], 25000);
    assert.equal((await quote(c)).specials["1 Piece Divan"], 25000);
    assert.equal((await pays(c, ["1 Piece Divan", "Cup Holder"]))[0], TOTAL + 10000);
  }
  const dear = clone(more); dear.specials[2].priceSen = 99000;
  await post(dear); await putKv(dear);
  for (const c of [plain, own]) {
    assert.deepEqual(await pays(c, ["1 Piece Divan", "Cup Holder"]), [TOTAL + 10000, TOTAL + 10000]);
    assert.equal((await quote(c)).specials["1 Piece Divan"], 25000);
  }
});

// The saving time used to be kept to the second. Of two lists of a customer saved within one,
// the quotation could take the older, and fill the option it lacks at the company's new price.
test("two changes within one second: the quotation still takes the customer's newest list", async () => {
  const { own } = fresh();
  const second = "2027-01-01T00:00:00Z";
  db.raw.exec(`ALTER TABLE maintenance_config_history ALTER COLUMN created_at SET DEFAULT '${second}'`);
  const more = clone(COMPANY); more.specials.push(opt("1 Piece Divan", 25000));
  await post(more); await putKv(more);
  const dear = clone(more); dear.specials[2].priceSen = 99000;
  const { id } = await post(dear);
  run("UPDATE maintenance_config_history SET created_at = '2027-01-01T00:00:01Z' WHERE id = ? AND created_at = ?", id, second);
  await putKv(dear);
  assert.equal((await quote(own)).specials["1 Piece Divan"], 25000);
  const times = db.raw.prepare("SELECT created_at FROM maintenance_config_history WHERE effective_from = ?").all(today).map((r) => r.created_at);
  assert.ok(times.length >= 4 && !times.includes(second), "every saved list carries its own time, to the millisecond");
});

test("the customer's own list is changed on the customer side, and only there", async () => {
  const { plain, own } = fresh();
  await putKv(dearer());
  const mine = readKv(`variants-config:${plain}`);
  mine.specials.find((o) => o.value === "Left Drawer").priceSen = 12000;
  good(await call("PUT", `/api/kv-config/variants-config:${plain}`, mine));
  assert.deepEqual(await pays(plain), [TOTAL - 3000, TOTAL - 3000]);
  assert.deepEqual(await pays(own), [TOTAL - 6000, TOTAL - 6000]);
  assert.equal(readKv("variants-config").specials[0].priceSen, 105000);
});

test("Copy from Master adds what is missing and replaces no price", async () => {
  const { plain, own } = fresh();
  await putKv(dearer());
  const before = await all(own);
  const extra = dearer(); extra.specials.push(opt("New", 4000)); await putKv(extra);
  for (const c of [plain, own]) good(await call("POST", `/api/customer-maintenance/${c}/copy-from-master`));
  assert.deepEqual(await pays(own), before.pays);
  assert.equal(readKv(`variants-config:${own}`).specials.find((o) => o.value === "New").priceSen, 4000);
  assert.equal(readKv(`variants-config:${own}`).specials.find((o) => o.value === "Left Drawer").priceSen, 9000);
  assert.equal((await call("POST", "/api/customer-maintenance/nobody/copy-from-master")).status, 404);
});

test("a change that touches no option price stores nothing for a customer", async () => {
  const { plain } = fresh();
  await putKv({ ...COMPANY, productionTimes: { a: 2 }, sofaSizes: ["28", "30"], specials: [...COMPANY.specials, opt("New", 1)] });
  assert.equal(readKv(`variants-config:${plain}`), null);
});

test("a customer's damaged list stops the company change, and nothing is written", async () => {
  const { own } = fresh();
  setKv(`variants-config:${own}`, "{");
  const r = await call("PUT", "/api/kv-config/variants-config", dearer());
  assert.ok(r.status >= 400, String(r.status));
  assert.equal(readKv("variants-config").specials[0].priceSen, 15000);
});

test("re-pricing orders from the lists uses the customer's own", async () => {
  const { own } = fresh();
  await putKv(dearer());
  await order("sales-orders", own);
  const r = good(await call("POST", `/api/import/refresh-so-surcharges?dryRun=true&customerIds=${own}`));
  assert.deepEqual((r.changes ?? []).map((x) => [x.field, x.oldRM, x.newRM]), []);
});
