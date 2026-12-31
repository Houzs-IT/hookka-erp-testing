// HK-0234: one line of an order can take another special order option while other lines
// are in production, as long as nobody has started on that line. Real Postgres, whole
// app, made-up products and prices.
import test from "node:test";
import assert from "node:assert/strict";
import { wholeApp } from "./_app.mjs";

const { db, call } = wholeApp();
const one = (sql, ...a) => db.raw.prepare(sql).get(...a);
const run = (sql, ...a) => db.raw.prepare(sql).run(...a);

const step = (deptCode) => ({ deptCode, minutes: 10, category: "CAT 1" });
const wip = (code, depts) => JSON.stringify([{ wipCode: code, wipType: "SOFA_BASE", quantity: 1, processes: depts.map(step), children: [] }]);
const packing = '[{"deptCode":"PACKING","category":"","minutes":0}]';
db.raw.exec(`
  INSERT INTO customers (id, code, name, is_active, credit_limit_sen, customer_stage, phone, contact_name) VALUES ('c1', 'C-1', 'Shop One', 1, 2000000000, 'ACTIVE', '000', 'Desk');
  INSERT INTO delivery_hubs (id, customer_id, code, short_name, state, address, is_default) VALUES ('h1', 'c1', 'H1', 'Main', 'Johor', 'Test Road 1', 1);
  INSERT INTO departments (id, code, name, short_name, sequence, is_production) VALUES ('d0', 'FAB_CUT', 'Fabric Cutting', 'CUT', 1, 1), ('d1', 'WOOD_CUT', 'Wood Cutting', 'WOOD', 2, 1), ('d3', 'PACKING', 'Packing', 'PACK', 9, 1);
  INSERT INTO products (id, code, name, category, base_model, size_code, size_label, status, base_price_sen) VALUES
    ('pk', 'KLX-1A', 'Module K', 'SOFA', '9902', '1A', '1A', 'ACTIVE', 90000), ('pl', 'KLX-CSL', 'Console L', 'SOFA', '9902', 'CSL', 'CSL', 'ACTIVE', 30000),
    ('pa', '9901-1A', 'Module 1A', 'SOFA', '9901', '1A', '1A', 'ACTIVE', 90000), ('pb', '9901-CSL', 'Console', 'SOFA', '9901', 'CSL', 'CSL', 'ACTIVE', 30000),
    ('pd', 'BED-D', 'Bed D', 'BEDFRAME', 'BED-D', '', '', 'ACTIVE', 50000), ('pe', 'BED-E', 'Bed E', 'BEDFRAME', 'BED-E', '', '', 'ACTIVE', 90000);
  INSERT INTO bom_templates (id, product_code, base_model, l1_processes, wip_components, version_status, effective_from) VALUES
    ('b5', 'KLX-1A', '9902', '${packing}', '${wip("BASE-K", ["FAB_CUT", "WOOD_CUT"])}', 'ACTIVE', '2026-01-01'), ('b6', 'KLX-CSL', '9902', '${packing}', '${wip("BASE-L", ["FAB_CUT", "WOOD_CUT"])}', 'ACTIVE', '2026-01-01'),
    ('b1', '9901-1A', '9901', '${packing}', '${wip("BASE-A", ["FAB_CUT", "WOOD_CUT"])}', 'ACTIVE', '2026-01-01'),
    ('b2', '9901-CSL', '9901', '${packing}', '${wip("BASE-C", ["FAB_CUT", "WOOD_CUT"])}', 'ACTIVE', '2026-01-01'),
    ('b3', 'BED-D', 'BED-D', '${packing}', '${wip("BED", ["WOOD_CUT"])}', 'ACTIVE', '2026-01-01'), ('b4', 'BED-E', 'BED-E', '${packing}', '${wip("BED", ["WOOD_CUT"])}', 'ACTIVE', '2026-01-01');
  INSERT INTO raw_materials (id, item_code, description, base_uom, item_group, is_active, balance_qty) VALUES ('r1', 'FAB-1', 'Fabric 1', 'M', 'B.M-FABR', 1, 0), ('r2', 'FAB-2', 'Fabric 2', 'M', 'B.M-FABR', 1, 0);
  INSERT INTO fabric_trackings (id, fabric_code, price_tier) VALUES ('f1', 'FAB-1', 'PRICE_2'), ('f2', 'FAB-2', 'PRICE_2');
  INSERT INTO kv_config (key, value) VALUES ('variants-config', '{"sofaSpecials":[{"value":"Soft Cloth","priceSen":0},{"value":"Wood Top","priceSen":12000}],"specials":[{"value":"Headboard Only","priceSen":0},{"value":"Tall Legs","priceSen":3000}]}')
    ON CONFLICT (key) DO UPDATE SET value = excluded.value;`);

const good = (r) => {
  assert.ok([200, 201].includes(r.status), `${r.status} ${JSON.stringify(r.body).slice(0, 500)}\n${r.errors.join("\n").slice(0, 1500)}`);
  return r.body?.data ?? r.body;
};
const moduleA = { productId: "pa", productCode: "9901-1A", productName: "Module 1A", itemCategory: "SOFA", fabricCode: "FAB-1", sizeCode: "1A", sizeLabel: "1A", quantity: 1, basePriceSen: 90000 };
const consoleB = { productId: "pb", productCode: "9901-CSL", productName: "Console", itemCategory: "SOFA", fabricCode: "FAB-2", sizeCode: "CSL", sizeLabel: "CSL", quantity: 1, basePriceSen: 30000, specialOrder: "Soft Cloth" };
const bed = { productId: "pd", productCode: "BED-D", productName: "Bed D", itemCategory: "BEDFRAME", fabricCode: "FAB-1", quantity: 2, basePriceSen: 50000 };

let n = 0;
/** A confirmed order; module A's wood is cut unless told otherwise. */
async function order(items = [moduleA, consoleB], { started = true } = {}) {
  const made = good(await call("POST", "/api/sales-orders", { customerId: "c1", customerPOId: `PO-${++n}`, customerState: "Johor", customerDeliveryDate: "2030-02-01", hubId: "h1", items }));
  const id = made.id ?? made.salesOrder?.id;
  good(await call("POST", `/api/sales-orders/${id}/confirm`, {}));
  if (started) start(id, items[0].productCode, "WOOD_CUT");
  return id;
}
const poOf = (id, code) => one("SELECT * FROM production_orders WHERE sales_order_id = ? AND product_code = ?", id, code);
const start = (id, code, dept, status = "COMPLETED") =>
  run("UPDATE job_cards SET status = ?, completed_date = '2026-12-20' WHERE department_code = ? AND production_order_id = ?", status, dept, poOf(id, code).id);
const lineOf = (id, code) => one("SELECT * FROM sales_order_items WHERE sales_order_id = ? AND product_code = ?", id, code);
const change = (id, code, specials, unitPriceSen) => call("PATCH", `/api/sales-orders/${id}/specials`, { itemId: lineOf(id, code).id, specials, unitPriceSen });
const saved = (id, code) => {
  const l = lineOf(id, code);
  return { text: l.special_order, extra: Number(l.special_order_price_sen), unit: Number(l.unit_price_sen), line: Number(l.line_total_sen), order: Number(one("SELECT total_sen FROM sales_orders WHERE id = ?", id).total_sen), production: poOf(id, code).special_order };
};
const untouched = { text: "Soft Cloth", extra: 0, unit: 30000, line: 30000, order: 120000, production: "Soft Cloth" };
async function refused(id, reply, words, before = untouched, code = "9901-CSL") {
  assert.ok([400, 409].includes(reply.status), `${reply.status} ${JSON.stringify(reply.body)}`);
  assert.match(reply.body.error, words);
  assert.deepEqual(saved(id, code), before);
}

test("the console takes a wood top while the other module is in production; the Edit page stays closed", async () => {
  const id = await order();
  const edit = await call("PUT", `/api/sales-orders/${id}`, { items: [moduleA, { ...consoleB, specialOrder: "Soft Cloth; Wood Top" }] });
  assert.ok(edit.status >= 400, "the whole-order edit is still refused");
  good(await change(id, "9901-CSL", ["Soft Cloth", "Wood Top"], 42000));
  assert.deepEqual(saved(id, "9901-CSL"), { text: "Soft Cloth; Wood Top", extra: 12000, unit: 42000, line: 42000, order: 132000, production: "Soft Cloth; Wood Top" });
  assert.equal(one("SELECT status FROM job_cards WHERE department_code = 'WOOD_CUT' AND production_order_id = ?", poOf(id, "9901-1A").id).status, "COMPLETED");
  assert.equal(Number(lineOf(id, "9901-1A").unit_price_sen), 90000);
  const history = one("SELECT original_price, override_price, approved_by FROM price_overrides WHERE so_id = ?", id);
  assert.deepEqual([Number(history.original_price), Number(history.override_price), history.approved_by], [30000, 42000, "Office"]);
  good(await change(id, "9901-CSL", ["Soft Cloth"], 30000));
  assert.deepEqual(saved(id, "9901-CSL"), untouched);
});

test("the line somebody has started on is refused, by the name of the department", async () => {
  const id = await order();
  await refused(id, await change(id, "9901-1A", ["Wood Top"], 102000), /Wood Cutting has already started/, { text: "", extra: 0, unit: 90000, line: 90000, order: 120000, production: "" }, "9901-1A");
});

test("cutting shared with another module of the same fabric counts as this line's work", async () => {
  const id = await order([moduleA, { ...consoleB, fabricCode: "FAB-1" }], { started: false });
  assert.equal(Number(one("SELECT COUNT(*) AS n FROM job_cards WHERE department_code = 'FAB_CUT' AND production_order_id = ?", poOf(id, "9901-CSL").id).n), 0, "the one cutting card is on module A");
  start(id, "9901-1A", "FAB_CUT", "IN_PROGRESS");
  await refused(id, await change(id, "9901-CSL", ["Soft Cloth", "Wood Top"], 42000), /Fabric Cutting has already started/);
});

test("the shared cutting card is found by the model of the BOM, not by the product code", async () => {
  const id = await order([{ ...moduleA, productId: "pk", productCode: "KLX-1A" }, { ...consoleB, productId: "pl", productCode: "KLX-CSL", fabricCode: "FAB-1" }], { started: false });
  start(id, "KLX-1A", "FAB_CUT", "IN_PROGRESS");
  await refused(id, await change(id, "KLX-CSL", ["Soft Cloth", "Wood Top"], 42000), /Fabric Cutting has already started/, untouched, "KLX-CSL");
});

test("a line with a cutting card of its own does not wait for the card of the rest of the set", async () => {
  const id = await order([moduleA, { ...consoleB, fabricCode: "FAB-1" }], { started: false });
  const po = poOf(id, "9901-CSL").id;
  start(id, "9901-1A", "FAB_CUT", "IN_PROGRESS");
  run("INSERT INTO job_cards (id, production_order_id, department_id, department_code, department_name, sequence, status, wip_key) VALUES (?, ?, 'd0', 'FAB_CUT', 'Fabric Cutting', 1, 'WAITING', ?)", `own-${po}`, po, `${po}::9901::FAB-1::FAB_CUT`);
  good(await change(id, "9901-CSL", ["Soft Cloth", "Wood Top"], 42000));
});

const printed = (no) => run("INSERT INTO work_orders (id, org_id, order_no, barcode_token, dept_code, source, request_id, request_json, result_json, created_at) VALUES (?, 'hookka', ?, ?, 'WOOD_CUT', 'TEST', ?, '{}', '{}', '2026-12-20')", no, no, no, no);
const CARD_COLUMNS = "work_order_id, job_card_id, line_no, production_order_id, qty, added_status";

/** Runs `sql` inside the save, right after it took its locks. */
async function duringSave(id, sql) {
  db.raw.exec(`CREATE RULE meanwhile AS ON UPDATE TO sales_orders WHERE NEW.id = '${id}' DO ALSO ${sql}`);
  const reply = await change(id, "9901-CSL", ["Soft Cloth", "Wood Top"], 42000);
  db.raw.exec("DROP RULE meanwhile ON sales_orders");
  await refused(id, reply, /changed a moment ago/);
}

test("work, an invoice or a printed production order that comes in while the change is being saved stops it", async () => {
  const id = await order();
  const po = poOf(id, "9901-CSL").id;
  const card = one("SELECT id FROM job_cards WHERE production_order_id = ? AND department_code = 'WOOD_CUT'", po).id;
  await duringSave(id, `UPDATE job_cards SET status = 'IN_PROGRESS' WHERE id = '${card}'`);
  await duringSave(id, `INSERT INTO invoices (id, invoice_no, sales_order_id, status, customer_id, customer_name) VALUES ('i9', 'INV-9', '${id}', 'DRAFT', 'c1', 'Shop One') ON CONFLICT DO NOTHING`);
  run("DELETE FROM invoices WHERE id = 'i9'");
  printed("WO-9");
  await duringSave(id, `INSERT INTO work_order_cards (${CARD_COLUMNS}) VALUES ('WO-9', '${card}', 1, '${po}', 1, 'WAITING') ON CONFLICT DO NOTHING`);
});

test("a line on a printed production order is refused, by its number", async () => {
  const id = await order();
  const po = poOf(id, "9901-CSL").id;
  printed("WO-8");
  run(`INSERT INTO work_order_cards (${CARD_COLUMNS}) SELECT 'WO-8', id, 1, production_order_id, 1, 'WAITING' FROM job_cards WHERE production_order_id = ? AND department_code = 'WOOD_CUT'`, po);
  await refused(id, await change(id, "9901-CSL", ["Soft Cloth", "Wood Top"], 42000), /WO-8/);
});

test("the same console on two lines: only the production order of the changed line follows", async () => {
  const id = await order([moduleA, consoleB, { ...consoleB }]);
  const [first, second] = db.raw.prepare("SELECT id FROM sales_order_items WHERE sales_order_id = ? AND product_code = '9901-CSL' ORDER BY line_no").all(id);
  good(await call("PATCH", `/api/sales-orders/${id}/specials`, { itemId: second.id, specials: ["Wood Top"], unitPriceSen: 42000 }));
  assert.equal(one("SELECT special_order FROM sales_order_items WHERE id = ?", first.id).special_order, "Soft Cloth");
  const texts = db.raw.prepare("SELECT special_order FROM production_orders WHERE sales_order_id = ? AND product_code = '9901-CSL' ORDER BY line_no").all(id);
  assert.deepEqual(texts.map((t) => t.special_order), ["Soft Cloth", "Wood Top"]);
});

test("a set sold at one agreed price: a paid option is refused, a free one is not", async () => {
  run("INSERT INTO sofa_combo_rules (id, base_model, component_sizes, fabric_tier, prices_by_height, effective_from) VALUES ('sc', '9901', '[\"1A\",\"CSL\"]', 'ANY', '{\"30\":100000}', '2020-01-01')");
  const seat = { sizeCode: "30", sizeLabel: "30" };
  const id = await order([{ ...moduleA, ...seat }, { ...consoleB, ...seat }]);
  const before = saved(id, "9901-CSL");
  assert.equal(before.order, 100000, "the set is sold at its agreed price");
  await refused(id, await change(id, "9901-CSL", ["Soft Cloth", "Wood Top"], before.unit + 12000), /agreed price/, before);
  run("ALTER TABLE sofa_combo_rules RENAME TO combo_rules_away");
  const blind = await change(id, "9901-CSL", ["Soft Cloth", "Wood Top"], before.unit + 12000);
  run("ALTER TABLE combo_rules_away RENAME TO sofa_combo_rules");
  assert.equal(blind.status, 500, "the agreed prices can't be read, so nothing is saved");
  assert.deepEqual(saved(id, "9901-CSL"), before);
  run("UPDATE sofa_combo_rules SET prices_by_height = 'damaged' WHERE id = 'sc'");
  const damaged = await change(id, "9901-CSL", ["Soft Cloth", "Wood Top"], before.unit + 12000);
  run("UPDATE sofa_combo_rules SET prices_by_height = '{\"30\":100000}' WHERE id = 'sc'");
  assert.equal(damaged.status, 500, "one agreed price can't be read, so nothing is saved");
  assert.deepEqual(saved(id, "9901-CSL"), before);
  good(await change(id, "9901-CSL", [], before.unit));
  run("DELETE FROM sofa_combo_rules WHERE id = 'sc'");
});

test("a service order takes the option at no charge", async () => {
  const id = await order();
  run("UPDATE sales_orders SET is_service_order = TRUE WHERE id = ?", id);
  good(await change(id, "9901-CSL", ["Soft Cloth", "Wood Top"], 30000));
  assert.deepEqual(saved(id, "9901-CSL"), { ...untouched, text: "Soft Cloth; Wood Top", production: "Soft Cloth; Wood Top" });
});

test("a customer with a price list of its own pays that price", async () => {
  run("INSERT INTO kv_config (key, value) VALUES ('variants-config:c1', '{\"sofaSpecials\":[{\"value\":\"Soft Cloth\",\"priceSen\":0},{\"value\":\"Wood Top\",\"priceSen\":9000}]}')");
  const id = await order();
  await refused(id, await change(id, "9901-CSL", ["Soft Cloth", "Wood Top"], 42000), /price of this line changed/);
  good(await change(id, "9901-CSL", ["Soft Cloth", "Wood Top"], 39000));
  run("DELETE FROM kv_config WHERE key = 'variants-config:c1'");
});

test("an option that is not offered, a price that is not the one shown, no change, another order's line", async () => {
  const id = await order();
  await refused(id, await change(id, "9901-CSL", ["Gold Top"], 42000), /"Gold Top" is not a special order option/);
  await refused(id, await change(id, "9901-CSL", ["Soft Cloth", "Wood Top"], 30000), /price of this line changed/);
  await refused(id, await change(id, "9901-CSL", ["Soft Cloth"], 30000), /same as before/);
  const other = await order();
  await refused(id, await call("PATCH", `/api/sales-orders/${id}/specials`, { itemId: lineOf(other, "9901-CSL").id, specials: ["Wood Top"], unitPriceSen: 42000 }), /not on this order/);
  for (const body of [{}, { itemId: "x", specials: "Wood Top", unitPriceSen: 1 }, { itemId: "x", specials: [], unitPriceSen: 1.5 }]) {
    assert.equal((await call("PATCH", `/api/sales-orders/${id}/specials`, body)).status, 400);
  }
});

test("an invoiced order and a line on a delivery order are refused", async () => {
  const billed = await order();
  run("INSERT INTO invoices (id, invoice_no, sales_order_id, status, customer_id, customer_name) VALUES ('i1', 'INV-1', ?, 'DRAFT', 'c1', 'Shop One')", billed);
  await refused(billed, await change(billed, "9901-CSL", ["Wood Top"], 42000), /invoice/i);
  const leaving = await order();
  run("INSERT INTO delivery_orders (id, do_no, sales_order_id, status, customer_id, customer_name) VALUES ('do1', 'DO-1', ?, 'DRAFT', 'c1', 'Shop One')", leaving);
  run("INSERT INTO delivery_order_items (id, delivery_order_id, production_order_id, quantity) VALUES ('di1', 'do1', ?, 1)", poOf(leaving, "9901-CSL").id);
  await refused(leaving, await change(leaving, "9901-CSL", ["Wood Top"], 42000), /delivery order DO-1/);
});

test("a line of two beds: both production orders follow; Headboard Only needs new job cards and is refused", async () => {
  const id = await order([{ ...bed, productId: "pe", productCode: "BED-E", productName: "Bed E", quantity: 1, basePriceSen: 90000 }, bed]);
  await refused(id, await change(id, "BED-D", ["Headboard Only"], 50000), /changes which pieces are made/, { text: "", extra: 0, unit: 50000, line: 100000, order: 190000, production: "" }, "BED-D");
  good(await change(id, "BED-D", ["Tall Legs"], 53000));
  assert.deepEqual(saved(id, "BED-D"), { text: "Tall Legs", extra: 3000, unit: 53000, line: 106000, order: 196000, production: "Tall Legs" });
  assert.equal(Number(one("SELECT COUNT(*) AS n FROM production_orders WHERE sales_order_id = ? AND special_order = 'Tall Legs'", id).n), 2);
});
