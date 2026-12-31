// HK-0225: ticking five notes or orders and pressing one button took 10 to 13 seconds, because
// each save asked the database line by line. A save now costs the same trips for 1 line as for 20,
// and is saved whole or not at all. Real Postgres, whole app, made-up names and prices.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { app, wholeApp } from "./_app.mjs";
import { pgTestUrl } from "./_url.mjs";

const { db, call } = wholeApp();
const all = (sql, ...a) => db.raw.prepare(sql).all(...a);
const one = (sql, ...a) => db.raw.prepare(sql).get(...a);

// The app talks to Postgres through this door: it counts the trips, and can change a row just
// before a given statement arrives, as another person's save would.
let trips = 0;
let beforeStatement = null;
const direct = new URL(pgTestUrl(db.database));
const door = net.createServer((client) => {
  const server = net.connect(Number(direct.port), direct.hostname);
  let waiting = false;
  client.on("data", (d) => {
    // A long statement comes in two packets; the second starts with B (its values) and asks nothing new.
    if (!waiting && d[0] !== 0x42) trips++;
    waiting = true;
    if (beforeStatement && d.includes(beforeStatement.text)) {
      const { sql } = beforeStatement;
      beforeStatement = null;
      db.raw.exec(sql);
    }
    server.write(d);
  });
  server.on("data", (d) => { waiting = false; client.write(d); });
  for (const [a, b] of [[client, server], [server, client]]) { a.on("close", () => b.destroy()); a.on("error", () => b.destroy()); }
});
await new Promise((ready) => door.listen(0, "127.0.0.1", ready));
after(() => door.close());
const url = new URL(direct);
url.port = String(door.address().port);
const env = { HYPERDRIVE: { connectionString: url.href }, ENVIRONMENT: "test", API_CORS_ORIGIN: "", APP_URL: "http://localhost", RESEND_FROM_EMAIL: "" };

/** Sends one save and says how many trips its answer took. */
async function save(method, path, body, headers = {}) {
  const later = [];
  trips = 0;
  const res = await app.request(`http://localhost${path}`, {
    method, body: JSON.stringify(body), headers: { "Content-Type": "application/json", authorization: "Bearer office-test-session", ...headers },
  }, env, { waitUntil(p) { later.push(p); }, passThroughOnException() {} });
  const json = await res.json();
  const cost = trips;
  await Promise.allSettled(later);
  return { status: res.status, body: json, data: json.data ?? json, trips: cost };
}
const ok = (r) => { assert.ok(r.status < 300, `${r.status} ${JSON.stringify(r.body).slice(0, 600)} ${(r.errors ?? []).join("\n").slice(0, 900)}`); return r.body.data ?? r.body; };

const wip = (dept) => JSON.stringify([{ wipCode: "CORE", wipType: "SOFA_CUSHION", quantity: 1, processes: [{ deptCode: dept, minutes: 10, category: "CAT 1" }], children: [] }]);
const packing = '[{"deptCode":"PACKING","category":"","minutes":0}]';
db.raw.exec(`
  INSERT INTO customers (id, code, name, is_active, credit_limit_sen, customer_stage, phone, contact_name) VALUES ('c1', 'C-1', 'Shop One', 1, 2000000000, 'ACTIVE', '000', 'Desk');
  INSERT INTO delivery_hubs (id, customer_id, code, short_name, state, address, is_default) VALUES ('h1', 'c1', 'H1', 'Main', 'Johor', 'Test Road 1', 1);
  INSERT INTO products (id, code, name, category, base_model, size_code, size_label, status, base_price_sen) VALUES
    ('p1', 'PILLOW-X', 'Pillow X', 'ACCESSORY', 'PILLOW-X', '', '', 'ACTIVE', 5000), ('p2', 'PILLOW-Y', 'Pillow Y', 'ACCESSORY', 'PILLOW-Y', '', '', 'ACTIVE', 5000);
  INSERT INTO bom_templates (id, product_code, base_model, l1_processes, wip_components, version_status, effective_from) VALUES
    ('b1', 'PILLOW-X', 'PILLOW-X', '${packing}', '${wip("FOAM")}', 'ACTIVE', '2025-01-01'),
    ('b2', 'PILLOW-X', 'PILLOW-X', '${packing}', '${wip("WEBBING")}', 'ACTIVE', '2026-01-01'),
    ('b3', 'PILLOW-X', 'PILLOW-X', '${packing}', '${wip("FOAM")}', 'DRAFT', '2026-06-01'),
    ('b4', 'PILLOW-Y', 'PILLOW-Y', '${packing}', '${wip("FOAM")}', 'ACTIVE', '2026-01-01');
  INSERT INTO suppliers (id, code, name, status, is_active) VALUES ('s1', 'S-1', 'Supplier One', 'ACTIVE', 1);
  INSERT INTO raw_materials (id, item_code, description, item_group, base_uom, balance_qty, status, is_active) VALUES
    ('rm1', 'WEB', 'Webbing', 'S.WEBB', 'MTR', 2, 'ACTIVE', 1), ('rm2', 'TAPE', 'Tape', 'S.WEBB', 'MTR', 0, 'ACTIVE', 1);
  INSERT INTO departments (id, code, name, short_name, sequence, is_production) VALUES ('d1', 'WEBBING', 'Webbing', 'WEB', 1, 1), ('d2', 'FOAM', 'Foam', 'FOAM', 2, 1), ('d3', 'PACKING', 'Packing', 'PACK', 3, 1);
  INSERT INTO products (id, code, name, category, base_model, size_code, size_label, status, base_price_sen)
    SELECT 'p' || i, 'PILLOW-' || i, 'Pillow ' || i, 'ACCESSORY', 'PILLOW-' || i, '', '', 'ACTIVE', 5000 FROM generate_series(101, 120) i;
  INSERT INTO bom_templates (id, product_code, base_model, l1_processes, wip_components, version_status, effective_from)
    SELECT 'b' || i, 'PILLOW-' || i, 'PILLOW-' || i, '${packing}', '${wip("FOAM")}', 'ACTIVE', '2026-01-01' FROM generate_series(101, 120) i;`);

let n = 0;
const orderBody = (codes) => ({
  customerId: "c1", customerPOId: `PO-${++n}`, customerState: "Johor", customerDeliveryDate: "2030-02-01", hubId: "h1",
  items: codes.map((x) => ({ productId: { X: "p1", Y: "p2" }[x] ?? `p${x}`, productCode: `PILLOW-${x}`, productName: `Pillow ${x}`, itemCategory: "ACCESSORY", quantity: 1, unitPriceSen: 5000, basePriceSen: 5000 })),
});
const twenty = Array(20).fill("X");
/** Every line another product: an order asks for prices and spare stock product by product. */
const twentyProducts = twenty.map((_, i) => String(101 + i));
const newOrder = async (kind, codes) => ok(await call("POST", `/api/${kind}`, orderBody(codes))).id;

/** The whole order sent back as the edit page does, each line changed by `change`. */
async function editConfirmed(kind, codes, change) {
  const id = await newOrder(kind, codes);
  ok(await call("POST", `/api/${kind}/${id}/confirm`, {}));
  const { items } = ok(await call("GET", `/api/${kind}/${id}`));
  return ["PUT", `/api/${kind}/${id}`, { items: items.map((it, i) => ({ ...it, ...change(it, i) })) }];
}

/** A confirmed order of `lines` products, with `costRows` labour cost rows on each of its job cards. */
async function confirmed(kind, lines, costRows = 0) {
  db.raw.exec("UPDATE production_orders SET is_stock = FALSE WHERE is_stock"); // no stock from an earlier test for this order to take
  const id = await newOrder(kind, twentyProducts.slice(0, lines));
  ok(await call("POST", `/api/${kind}/${id}/confirm`, {}));
  db.raw.exec(`INSERT INTO cost_ledger (id, date, type, item_type, item_id, qty, direction, unit_cost_sen, total_cost_sen, ref_type, ref_id)
    SELECT 'cl-' || i || '-' || j.id, '2026-12-01', 'LABOR_POSTED', 'WIP', j.id, i, 'OUT', 20, 20 * i, 'JOB_CARD', j.id
      FROM job_cards j JOIN production_orders p ON p.id = j.production_order_id CROSS JOIN generate_series(1, ${costRows}) i WHERE p.sales_order_id = '${id}'`);
  return id;
}
const status = (kind, id, to) => ["PUT", `/api/${kind}/${id}`, { status: to, holdReason: "Test" }];

/** A confirmed order whose lines, production orders and first card of each are in FAB-A. */
async function dressed(lines) {
  const id = await confirmed("sales-orders", lines);
  db.raw.exec(`
    INSERT INTO raw_materials (id, item_code, description, base_uom, item_group, is_active, balance_qty) VALUES ('rfa', 'FAB-A', 'Fabric A', 'M', 'S.M-FABR', 1, 0), ('rfb', 'FAB-B', 'Fabric B', 'M', 'S.M-FABR', 1, 0) ON CONFLICT DO NOTHING;
    INSERT INTO fabric_trackings (id, fabric_code, price_tier) VALUES ('fa', 'FAB-A', 'PRICE_2'), ('fb', 'FAB-B', 'PRICE_2') ON CONFLICT DO NOTHING;
    UPDATE sales_order_items SET fabric_code = 'FAB-A' WHERE sales_order_id = '${id}';
    UPDATE production_orders SET fabric_code = 'FAB-A' WHERE sales_order_id = '${id}';
    UPDATE job_cards SET wip_code = 'CORE FAB-A', wip_label = NULL, wip_key = 'k|' || id || '|FAB-A' WHERE department_code = 'FOAM' AND production_order_id IN (SELECT id FROM production_orders WHERE sales_order_id = '${id}')`);
  return id;
}

/** A confirmed order whose every piece is finished stock, each from a stock order of its own. */
async function holdingStock(lines) {
  const id = await confirmed("sales-orders", lines);
  db.raw.exec(`
    INSERT INTO sales_orders SELECT (jsonb_populate_record(s, jsonb_build_object('id', 'stock-' || p.id, 'company_so_id', 'SOH-' || p.id, 'company_so', 'SOH-' || p.id, 'customer_name', 'STOCK'))).*
      FROM production_orders p JOIN sales_orders s ON s.id = p.sales_order_id WHERE s.id = '${id}';
    UPDATE production_orders SET is_stock = TRUE, stock_origin_so_id = 'stock-' || id, stock_line_no = line_no, status = 'COMPLETED', stocked_in = 1 WHERE sales_order_id = '${id}';
    UPDATE job_cards SET status = 'COMPLETED' WHERE production_order_id IN (SELECT id FROM production_orders WHERE sales_order_id = '${id}');
    INSERT INTO dead_stock_orders (po_id, org_id, product_code, in_adjustment_id, in_use, created_at) SELECT id, 'hookka', product_code, 'adj', 1, '2026-12-01' FROM production_orders WHERE sales_order_id = '${id}'`);
  return id;
}

/** A confirmed order whose foam cards were filled from spare pieces; the first two share one spare. */
async function filledFromSpares(lines) {
  const id = await confirmed("sales-orders", lines);
  db.raw.exec(`
    CREATE TEMP TABLE IF NOT EXISTS filled (card text, po text, line int, spare text);
    DELETE FROM filled;
    INSERT INTO filled SELECT j.id, p.id, p.line_no, 'spare-${id}-' || GREATEST(p.line_no, 2) FROM job_cards j JOIN production_orders p ON p.id = j.production_order_id WHERE p.sales_order_id = '${id}' AND j.department_code = 'FOAM';
    UPDATE job_cards SET status = 'COMPLETED', completed_date = '2026-12-05' WHERE id IN (SELECT card FROM filled);
    INSERT INTO spare_wip (id, org_id, spare_key, wip_code, qty, created_at, updated_at) SELECT DISTINCT spare, 'hookka', spare, spare, 0, '2026-12-01', '2026-12-01' FROM filled;
    INSERT INTO spare_wip_uses (id, org_id, spare_id, wip_code, dept_code, qty, sales_order_id, po_id, target_card_id, target_label, active, created_at)
      SELECT 'use-' || card, 'hookka', spare, spare, 'FOAM', 1, '${id}', po, card, 'made-${id}', 1, '2026-12-05' FROM filled;
    INSERT INTO spare_wip_use_cards (use_id, job_card_id, active, prior_status) SELECT 'use-' || card, card, 1, 'WAITING' FROM filled;
    INSERT INTO rm_consume_marks (id, job_card_id, po_id, dept_code, created_at) SELECT 'mark-' || card, card, po, 'FOAM', '2026-12-05' FROM filled;
    INSERT INTO labor_post_marks (job_card_id, created_at) SELECT card, '2026-12-05' FROM filled`);
  return id;
}

/** A foam work order of `lines` extra pieces, no customer behind them. With `framed`, the step before foam is done on each. */
async function extraPieces(lines, framed) {
  const so = await confirmed("sales-orders", lines);
  const foam = all("SELECT j.id FROM job_cards j JOIN production_orders p ON p.id = j.production_order_id WHERE p.sales_order_id = ? AND j.department_code = 'FOAM' ORDER BY p.line_no", so);
  const { id } = ok(await call("POST", "/api/work-orders", { requestId: `r-${so}`, dept: "FOAM", source: "MANUAL", lines: foam.map((j) => ({ jobCardIds: [j.id] })) }));
  db.raw.exec(`
    UPDATE work_order_cards SET is_stock = '1' WHERE work_order_id = '${id}';
    UPDATE production_orders SET is_stock = '1' WHERE sales_order_id = '${so}';
    DELETE FROM job_cards j USING production_orders p WHERE p.id = j.production_order_id AND p.sales_order_id = '${so}' AND j.department_code = 'PACKING'`);
  if (framed) db.raw.exec(`INSERT INTO job_cards SELECT (jsonb_populate_record(j, jsonb_build_object('id', 'web-' || j.id, 'department_code', 'WEBBING', 'sequence', 0, 'status', 'COMPLETED', 'completed_date', '2026-12-05',
      'wip_label', 'Webbed ' || p.product_code))).* FROM job_cards j JOIN production_orders p ON p.id = j.production_order_id WHERE p.sales_order_id = '${so}' AND j.department_code = 'FOAM'`);
  return { so, cancel: ["POST", `/api/work-orders/${id}/cancel`, {}] };
}

/** `count` finished production orders in stock, copied from one real one. */
let template;
async function finished(count) {
  if (!template) {
    ok(await call("POST", `/api/sales-orders/${await newOrder("sales-orders", ["X"])}/confirm`, {}));
    template = one("SELECT id FROM production_orders LIMIT 1").id;
  }
  const so = `so-t${++n}`;
  db.raw.exec(`INSERT INTO sales_orders SELECT (jsonb_populate_record(s, jsonb_build_object('id','${so}','company_so_id','${so}','company_so','${so}'))).* FROM sales_orders s WHERE s.id = (SELECT sales_order_id FROM production_orders WHERE id = '${template}')`);
  return Array.from({ length: count }, () => {
    const id = `po-t${++n}`;
    db.raw.exec(`INSERT INTO production_orders SELECT (jsonb_populate_record(p, jsonb_build_object('id','${id}','po_no','T-${id}','sales_order_id','${so}','company_so_id','${so}','status','COMPLETED','stocked_in',1))).* FROM production_orders p WHERE p.id = '${template}';
      INSERT INTO fg_units (id, po_id, status, unit_serial, short_code) VALUES ('u${id}', '${id}', 'PENDING', 'S-${id}', 'C-${id}');`);
    return id;
  });
}
async function newNote(count) {
  const productionOrderIds = await finished(count);
  const id = ok(await call("POST", "/api/consignment-notes", { customerId: "c1", customerName: "Shop One", productionOrderIds })).id;
  return { id, productionOrderIds };
}
const stockOf = (note) => ({
  status: one("SELECT status FROM consignment_notes WHERE id = ?", note.id)?.status,
  units: all(`SELECT DISTINCT status, cn_id FROM fg_units WHERE po_id IN (${note.productionOrderIds.map(() => "?")})`, ...note.productionOrderIds).map((u) => [u.status, u.cn_id]),
  events: Number(one("SELECT COUNT(*) AS n FROM fg_stock_events WHERE doc_id = ?", note.id).n),
  moves: all(`SELECT type, production_order_id FROM stock_movements WHERE production_order_id IN (${note.productionOrderIds.map(() => "?")})`, ...note.productionOrderIds).map((m) => `${m.type} ${m.production_order_id}`).sort(),
});

/** The first save of a kind also checks columns; the second is what a list of five repeats. */
async function costs(prepare) {
  await save(...(await prepare(1)));
  const small = await save(...(await prepare(1)));
  const large = await save(...(await prepare(20)));
  ok(small);
  ok(large);
  return { small: small.trips, large: large.trips };
}

for (const [what, prepare] of [
  ["dispatching a consignment note", async (lines) => ["PUT", `/api/consignment-notes/${(await newNote(lines)).id}`, { status: "PARTIALLY_SOLD" }]],
  ["confirming a sales order", async (lines) => ["POST", `/api/sales-orders/${await newOrder("sales-orders", twenty.slice(0, lines))}/confirm`, {}]],
  ["confirming a consignment order", async (lines) => ["POST", `/api/consignment-orders/${await newOrder("consignment-orders", twenty.slice(0, lines))}/confirm`, {}]],
  ["editing a confirmed sales order", (lines) => editConfirmed("sales-orders", twentyProducts.slice(0, lines), () => ({ quantity: 2 }))],
  ["editing a confirmed consignment order", (lines) => editConfirmed("consignment-orders", twentyProducts.slice(0, lines), () => ({ quantity: 2 }))],
  ["cancelling a sales order", async (lines) => status("sales-orders", await confirmed("sales-orders", lines, 2), "CANCELLED")],
  ["undoing a sales order's cancel", async (lines) => {
    const id = await confirmed("sales-orders", lines, 2);
    ok(await call(...status("sales-orders", id, "CANCELLED")));
    return status("sales-orders", id, "CONFIRMED");
  }],
  ["putting a sales order on hold", async (lines) => status("sales-orders", await confirmed("sales-orders", lines), "ON_HOLD")],
  ["resuming a sales order", async (lines) => {
    const id = await confirmed("sales-orders", lines);
    ok(await call(...status("sales-orders", id, "ON_HOLD")));
    return status("sales-orders", id, "CONFIRMED");
  }],
  ["cancelling a consignment order", async (lines) => status("consignment-orders", await confirmed("consignment-orders", lines), "CANCELLED")],
  ["putting a consignment order on hold", async (lines) => status("consignment-orders", await confirmed("consignment-orders", lines), "ON_HOLD")],
  ["resuming a consignment order", async (lines) => {
    const id = await confirmed("consignment-orders", lines);
    ok(await call(...status("consignment-orders", id, "ON_HOLD")));
    return status("consignment-orders", id, "CONFIRMED");
  }],
  ["cancelling a sales order that holds finished stock", async (lines) => status("sales-orders", await holdingStock(lines), "CANCELLED")],
  ["cancelling a sales order filled from spare pieces", async (lines) => status("sales-orders", await filledFromSpares(lines), "CANCELLED")],
  ["cancelling a work order of extra pieces", async (lines) => (await extraPieces(lines, false)).cancel],
  ["cancelling a work order of extra pieces with a finished step", async (lines) => (await extraPieces(lines, true)).cancel],
  ["changing a sales order's dates", async (lines) => ["PATCH", `/api/sales-orders/${await confirmed("sales-orders", lines)}/dates`, { customerDeliveryDate: "2030-03-01", hookkaExpectedDD: "2030-02-20" }]],
  ["changing a sales order's fabric", async (lines) => ["PATCH", `/api/sales-orders/${await dressed(lines)}/fabric`, { fromFabricCode: "FAB-A", toFabricCode: "FAB-B" }]],
  ["creating a purchase order", async (lines) => ["POST", "/api/purchase-orders", purchase(Array(lines).fill("WEB"))]],
  ["receiving goods", async (lines) => ["POST", "/api/grn", receipt(ok(await call("POST", "/api/purchase-orders", purchase(Array(lines).fill("WEB")))))]],
]) {
  test(`${what} takes as many trips with 20 lines as with 1`, async () => {
    const { small, large } = await costs(prepare);
    assert.ok(large <= small + 1, `1 line: ${small} trips, 20 lines: ${large} trips`);
  });
}

function purchase(materials) {
  return { supplierId: "s1", supplierName: "Supplier One", status: "SUBMITTED",
    items: materials.map((code, i) => ({ materialCategory: "WEBBING", materialCode: code, materialName: code === "WEB" ? "Webbing" : "Tape", quantity: 10, unitPriceSen: 100 + i, unit: "MTR" })) };
}
function receipt(po, lines = po.items.map((_, i) => [i, 10])) {
  return { poId: po.id, arrival_state: "ARRIVED", receivedBy: "Office", supplierDoNo: `D${++n}`,
    items: lines.map(([i, qty]) => ({ poItemIndex: i, poItemId: po.items[i].id, receivedQty: qty, acceptedQty: qty, rejectedQty: 0, rejectionReason: null })) };
}

test("a dispatched note moves each of its pieces once, and stepping it back returns them", async () => {
  const note = await newNote(3);
  ok(await save("PUT", `/api/consignment-notes/${note.id}`, { status: "PARTIALLY_SOLD" }));
  const out = note.productionOrderIds.map((id) => `STOCK_OUT ${id}`).sort();
  assert.deepEqual(stockOf(note), { status: "PARTIALLY_SOLD", units: [["LOADED", note.id]], events: 3, moves: out });

  ok(await save("PUT", `/api/consignment-notes/${note.id}`, { status: "ACTIVE" }));
  const back = note.productionOrderIds.map((id) => `STOCK_IN ${id}`);
  assert.deepEqual(stockOf(note), { status: "ACTIVE", units: [["PENDING", null]], events: 6, moves: [...out, ...back].sort() });
});

test("a note someone else closed a moment earlier is refused and nothing is saved", async () => {
  const note = await newNote(2);
  beforeStatement = { text: "CN_STATUS_MOVED", sql: `UPDATE consignment_notes SET status = 'CLOSED' WHERE id = '${note.id}'` };
  const r = await save("PUT", `/api/consignment-notes/${note.id}`, { status: "PARTIALLY_SOLD" });
  assert.equal(beforeStatement, null, "the other save must have landed in between");
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.deepEqual(stockOf(note), { status: "CLOSED", units: [["PENDING", null]], events: 0, moves: [] });
});

test("dispatching a note someone else deleted a moment earlier takes nothing out of stock", async () => {
  const note = await newNote(2);
  beforeStatement = { text: "CN_STATUS_MOVED", sql: `DELETE FROM consignment_notes WHERE id = '${note.id}'` };
  const r = await save("PUT", `/api/consignment-notes/${note.id}`, { status: "PARTIALLY_SOLD" });
  assert.equal(beforeStatement, null, "the delete must have landed in between");
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.deepEqual(stockOf(note), { status: undefined, units: [["PENDING", null]], events: 0, moves: [] });
});

test("a refused edit of a note's lines keeps the lines it had", async () => {
  const note = await newNote(2);
  const lines = () => all("SELECT id FROM consignment_items WHERE consignment_note_id = ? ORDER BY id", note.id).map((l) => l.id);
  const had = lines();
  assert.equal(had.length, 2);
  const twice = { id: "coni-same", productCode: "PILLOW-X", quantity: 1, unitPrice: 5000 };
  const r = await save("PUT", `/api/consignment-notes/${note.id}`, { items: [twice, twice] });
  assert.ok(r.status >= 400, JSON.stringify(r.body));
  assert.deepEqual(lines(), had);
});

for (const [kind, column] of [["sales-orders", "sales_order_id"], ["consignment-orders", "consignment_order_id"]]) {
  test(`${kind}: each line gets its own production order, built from its newest ACTIVE BOM`, async () => {
    const id = await newOrder(kind, ["X", "Y", "X"]);
    ok(await save("POST", `/api/${kind}/${id}/confirm`, {}));
    const made = all(`SELECT p.line_no, p.product_code, string_agg(j.department_code, ',' ORDER BY j.department_code) AS depts
      FROM production_orders p JOIN job_cards j ON j.production_order_id = p.id WHERE p.${column} = ? GROUP BY p.id, p.line_no, p.product_code ORDER BY p.line_no`, id);
    assert.deepEqual(made.map((m) => [Number(m.line_no), m.product_code, m.depts]), [
      [1, "PILLOW-X", "PACKING,WEBBING"], [2, "PILLOW-Y", "FOAM,PACKING"], [3, "PILLOW-X", "PACKING,WEBBING"],
    ]);
  });
}

for (const [kind, items, parent] of [["sales-orders", "sales_order_items", "sales_order_id"], ["consignment-orders", "consignment_order_items", "consignment_order_id"]]) {
  test(`${kind}: an edited order keeps each line's own values and rebuilds its production`, async () => {
    const edit = await editConfirmed(kind, ["X", "101", "Y"], (_, i) => ({
      quantity: i + 2, notes: `note ${i}`, divanPriceSen: i * 100, discountSen: i * 100,
      customSpecials: i === 1 ? [{ description: "Piping", surchargeSen: 0 }] : [],
    }));
    const id = edit[1].split("/").at(-1);
    ok(await save(...edit));
    assert.deepEqual(
      all(`SELECT line_no, product_code, quantity, notes, unit_price_sen, discount_sen, line_total_sen, custom_specials FROM ${items} WHERE ${parent} = ? ORDER BY line_no`, id)
        .map((l) => [Number(l.line_no), l.product_code, Number(l.quantity), l.notes, Number(l.unit_price_sen), Number(l.discount_sen), Number(l.line_total_sen), /Piping/.test(JSON.stringify(l.custom_specials ?? ""))]),
      [[1, "PILLOW-X", 2, "note 0", 5000, 0, 10000, false], [2, "PILLOW-101", 3, "note 1", 5100, 100, 15200, true], [3, "PILLOW-Y", 4, "note 2", 5200, 200, 20600, false]],
    );
    assert.deepEqual(all(`SELECT product_code, SUM(quantity) AS qty FROM production_orders WHERE ${parent} = ? GROUP BY product_code ORDER BY qty`, id)
      .map((p) => [p.product_code, Number(p.qty)]), [["PILLOW-X", 2], ["PILLOW-101", 3], ["PILLOW-Y", 4]]);
    if (kind === "sales-orders") {
      assert.deepEqual(all("SELECT line_index, original_price, override_price FROM price_overrides WHERE so_id = ? ORDER BY line_index", id)
        .map((o) => [Number(o.line_index), Number(o.original_price), Number(o.override_price)]), [[1, 5000, 5100], [2, 5000, 5200]]);
    }
  });
}

test("a receipt that repeats a material and an order line adds every line to stock", async () => {
  const po = ok(await save("POST", "/api/purchase-orders", purchase(["WEB", "TAPE", "WEB"])));
  assert.deepEqual(all("SELECT line_no, material_code, unit_price_sen FROM purchase_order_items WHERE purchase_order_id = ? ORDER BY line_no", po.id)
    .map((l) => [Number(l.line_no), l.material_code, Number(l.unit_price_sen)]), [[1, "WEB", 100], [2, "TAPE", 101], [3, "WEB", 102]]);
  const balance = (id) => Number(one("SELECT balance_qty FROM raw_materials WHERE id = ?", id).balance_qty);
  const had = { web: balance("rm1"), tape: balance("rm2") };

  const grn = ok(await save("POST", "/api/grn", receipt(po, [[2, 4], [0, 10], [1, 2.5], [2, 6]])));
  assert.deepEqual([balance("rm1") - had.web, balance("rm2") - had.tape], [20, 2.5]);
  assert.deepEqual(all("SELECT po_item_index, accepted_qty FROM grn_items WHERE grn_id = ? ORDER BY id", grn.id).map((l) => [Number(l.po_item_index), Number(l.accepted_qty)]), [[2, 4], [0, 10], [1, 2.5], [2, 6]]);
  assert.deepEqual(all("SELECT rm_id, original_qty, remaining_qty, unit_cost_sen FROM rm_batches WHERE source_ref_id = ? ORDER BY notes", grn.id)
    .map((b) => [b.rm_id, Number(b.original_qty), Number(b.remaining_qty), Number(b.unit_cost_sen)]), [["rm1", 4, 4, 102], ["rm1", 10, 10, 100], ["rm2", 2.5, 2.5, 101], ["rm1", 6, 6, 102]]);
  assert.equal(Number(one("SELECT COUNT(*) AS n FROM cost_ledger WHERE ref_id = ?", grn.id).n), 4);
  assert.deepEqual(all("SELECT received_qty FROM purchase_order_items WHERE purchase_order_id = ? ORDER BY line_no", po.id).map((l) => Number(l.received_qty)), [10, 2.5, 10]);
  assert.equal(one("SELECT status FROM purchase_orders WHERE id = ?", po.id).status, "PARTIAL_RECEIVED");
});

test("a receipt is refused whole when another one filled a line a moment earlier", async () => {
  const po = ok(await save("POST", "/api/purchase-orders", purchase(["WEB", "TAPE"])));
  const had = one("SELECT balance_qty FROM raw_materials WHERE id = 'rm1'").balance_qty;
  beforeStatement = { text: "po_line_over_receipt", sql: `UPDATE purchase_order_items SET received_qty = 10 WHERE purchase_order_id = '${po.id}' AND line_no = 2` };
  const r = await save("POST", "/api/grn", receipt(po));
  assert.equal(beforeStatement, null, "the other receipt must have landed in between");
  assert.ok(r.status >= 400 && r.status < 500, `${r.status} ${JSON.stringify(r.body)}`);
  assert.match(r.body.error, /just received by another GRN/);
  assert.equal(Number(one("SELECT COUNT(*) AS n FROM grns WHERE po_id = ?", po.id).n), 0);
  assert.equal(one("SELECT balance_qty FROM raw_materials WHERE id = 'rm1'").balance_qty, had);
  assert.deepEqual(all("SELECT received_qty FROM purchase_order_items WHERE purchase_order_id = ? ORDER BY line_no", po.id).map((l) => Number(l.received_qty)), [0, 10]);
});

test("editing a confirmed sofa order keeps the set at its combo price", async () => {
  const seats = (small, large) => JSON.stringify([{ height: "28", priceSen: small, tier: "PRICE_2" }, { height: "32", priceSen: large, tier: "PRICE_2" }]);
  db.raw.exec(`
    INSERT INTO products (id, code, name, category, base_model, size_code, size_label, status, seat_height_prices) VALUES
      ('sf1', 'SF-1A', 'Sofa 1A', 'SOFA', 'SF', '1A', '1A', 'ACTIVE', '${seats(60000, 70000)}'), ('sf2', 'SF-2A', 'Sofa 2A', 'SOFA', 'SF', '2A', '2A', 'ACTIVE', '${seats(110000, 130000)}');
    INSERT INTO bom_templates (id, product_code, base_model, l1_processes, wip_components, version_status, effective_from) VALUES
      ('bs1', 'SF-1A', 'SF', '${packing}', '${wip("FOAM")}', 'ACTIVE', '2026-01-01'), ('bs2', 'SF-2A', 'SF', '${packing}', '${wip("FOAM")}', 'ACTIVE', '2026-01-01');
    INSERT INTO raw_materials (id, item_code, description, base_uom, item_group, is_active, balance_qty) VALUES ('rf', 'FAB-2', 'Fabric 2', 'M', 'S.M-FABR', 1, 0);
    INSERT INTO fabric_trackings (id, fabric_code, price_tier) VALUES ('f2', 'FAB-2', 'PRICE_2');
    INSERT INTO kv_config (key, value) VALUES ('variants-config', '{"sofaSizes":["28","32"]}') ON CONFLICT (key) DO UPDATE SET value = excluded.value;
    INSERT INTO sofa_combo_rules (id, base_model, component_sizes, fabric_tier, prices_by_height, effective_from) VALUES ('cr1', 'SF', '["1A","2A"]', 'ANY', '{"28":150000,"32":171000}', '2026-01-01');`);
  for (const kind of ["sales-orders", "consignment-orders"]) {
    const saved = async (id) => {
      const order = ok(await call("GET", `/api/${kind}/${id}`));
      return { lines: order.items.map((l) => [l.productCode, l.basePriceSen, l.unitPriceSen, l.lineTotalSen]), total: order.totalSen };
    };
    const id = ok(await call("POST", `/api/${kind}`, {
      ...orderBody([]),
      items: ["1A", "2A"].map((piece, i) => ({ productId: `sf${i + 1}`, productCode: `SF-${piece}`, productName: `Sofa ${piece}`, itemCategory: "SOFA", fabricCode: "FAB-2", seatHeight: "28", sizeCode: "28", sizeLabel: "28", quantity: 1 })),
    })).id;
    ok(await call("POST", `/api/${kind}/${id}/confirm`, {}));
    assert.deepEqual(await saved(id), { lines: [["SF-1A", 52900, 52900, 52900], ["SF-2A", 97100, 97100, 97100]], total: 150000 }, kind);

    // The larger seat: each piece is priced again (700 + 1,300), then the set goes to its 1,710.
    const { items } = ok(await call("GET", `/api/${kind}/${id}`));
    ok(await save("PUT", `/api/${kind}/${id}`, { items: items.map((it) => ({ ...it, seatHeight: "32", sizeCode: "32", sizeLabel: "32" })) }));
    assert.deepEqual(await saved(id), { lines: [["SF-1A", 59900, 59900, 59900], ["SF-2A", 111100, 111100, 111100]], total: 171000 }, kind);
  }
});

const production = (id) => all("SELECT id, status, target_end_date FROM production_orders WHERE sales_order_id = ? ORDER BY line_no", id);
const cards = (id) => all(`SELECT j.id, j.status, j.due_date, j.department_code, j.wip_key, j.wip_code, j.wip_label
  FROM job_cards j JOIN production_orders p ON p.id = j.production_order_id WHERE p.sales_order_id = ? ORDER BY p.line_no, j.department_code`, id);

test("a cancelled sales order's undo gives every production order and job card its own status back, costs included", async () => {
  const id = await confirmed("sales-orders", 3, 2);
  const [first, second, third] = production(id).map((p) => p.id);
  const [started] = cards(id).map((j) => j.id);
  db.raw.exec(`UPDATE production_orders SET status = 'IN_PROGRESS' WHERE id = '${first}'; UPDATE production_orders SET status = 'COMPLETED' WHERE id = '${third}'; UPDATE job_cards SET status = 'IN_PROGRESS' WHERE id = '${started}'`);
  const had = { orders: production(id), cards: cards(id).map((j) => [j.id, j.status]) };
  const net = () => all(`SELECT l.ref_id, SUM(CASE l.direction WHEN 'OUT' THEN l.total_cost_sen ELSE -l.total_cost_sen END) AS sen
    FROM cost_ledger l JOIN job_cards j ON j.id = l.ref_id JOIN production_orders p ON p.id = j.production_order_id
    WHERE l.ref_type = 'JOB_CARD' AND p.id IN ('${first}', '${second}') GROUP BY l.ref_id`).map((l) => Number(l.sen));
  assert.deepEqual(net(), [60, 60, 60, 60]);

  ok(await save(...status("sales-orders", id, "CANCELLED")));
  assert.deepEqual(production(id).map((p) => p.status), ["CANCELLED", "CANCELLED", "COMPLETED"]);
  assert.deepEqual(net(), [0, 0, 0, 0]);

  ok(await save(...status("sales-orders", id, "CONFIRMED")));
  assert.deepEqual({ orders: production(id), cards: cards(id).map((j) => [j.id, j.status]) }, had);
  assert.deepEqual(net(), [60, 60, 60, 60]);
});

test("a cancelled sales order sends each stock piece back to the stock order it came from", async () => {
  const id = await holdingStock(3);
  const pieces = all("SELECT id, product_code FROM production_orders WHERE sales_order_id = ? ORDER BY id", id);
  const marks = pieces.map(() => "?");
  db.raw.exec(`UPDATE dead_stock_orders SET out_adjustment_id = 'gone' WHERE po_id = '${pieces[2].id}'`);
  ok(await save(...status("sales-orders", id, "CANCELLED")));
  assert.deepEqual(
    all(`SELECT id, sales_order_id, sales_order_no, company_so_id, customer_name, customer_state, stock_line_no, status FROM production_orders WHERE id IN (${marks}) ORDER BY id`, ...pieces.map((p) => p.id)).map((p) => Object.values(p)),
    pieces.map((p) => [p.id, `stock-${p.id}`, `SOH-${p.id}`, `SOH-${p.id}`, "Factory Stock", "", null, "COMPLETED"]),
  );
  assert.deepEqual(all(`SELECT in_use FROM dead_stock_orders WHERE po_id IN (${marks}) ORDER BY po_id`, ...pieces.map((p) => p.id)).map((d) => Number(d.in_use)), [0, 0, 1], "a piece taken out of dead stock keeps its mark");
  const ledger = all("SELECT source_po_id, action, direction, quantity, product_code, occurred_at FROM stock_allocations WHERE sales_order_id = ? ORDER BY source_po_id", id);
  assert.deepEqual(ledger.map((a) => [a.source_po_id, a.action, Number(a.direction), Number(a.quantity), a.product_code]), pieces.map((p) => [p.id, "RELEASE", -1, 1, p.product_code]));
  assert.equal(new Set(ledger.map((a) => a.occurred_at)).size, 1);
});

test("a cancelled sales order puts unused spare pieces back once and leaves used ones", async () => {
  const id = await filledFromSpares(4);
  const uses = () => all("SELECT u.id, u.spare_id, u.po_id, u.target_card_id, u.active FROM spare_wip_uses u JOIN production_orders p ON p.id = u.po_id WHERE u.sales_order_id = ? ORDER BY p.line_no", id);
  const [first, second, third, used] = uses();
  assert.equal(first.spare_id, second.spare_id);
  db.raw.exec(`INSERT INTO job_cards SELECT (jsonb_populate_record(j, jsonb_build_object('id', j.id || '-next', 'department_code', 'UPHOLSTERY', 'sequence', 5, 'status', 'IN_PROGRESS', 'completed_date', NULL))).* FROM job_cards j WHERE j.id = '${used.target_card_id}';
    INSERT INTO wip_items (id, org_id, code, type, related_product, dept_status, stock_qty, status) VALUES ('w-${id}', 'hookka', 'made-${id}', 'SOFA_CUSHION', '', 'FOAM', 4, 'COMPLETED')`);
  ok(await save(...status("sales-orders", id, "CANCELLED")));

  const spare = (u) => Number(one("SELECT qty FROM spare_wip WHERE id = ?", u.spare_id).qty);
  const wipOf = (code) => Number(one("SELECT stock_qty FROM wip_items WHERE org_id = 'hookka' AND code = ?", code)?.stock_qty ?? 0);
  assert.deepEqual([first, third, used].map(spare), [2, 1, 0]);
  assert.deepEqual([first, third, used].map((u) => wipOf(u.spare_id)), [2, 1, 0]);
  assert.equal(wipOf(`made-${id}`), 1);
  const card = (u) => { const c = one("SELECT status, completed_date FROM job_cards WHERE id = ?", u.target_card_id); return [c.status, c.completed_date]; };
  assert.deepEqual([first, second, third, used].map(card), [["CANCELLED", null], ["CANCELLED", null], ["CANCELLED", null], ["COMPLETED", "2026-12-05"]]);
  assert.deepEqual([first, second, third, used].map((u) => one("SELECT kind FROM spare_wip_moves WHERE id = ?", `spr-${u.id}`).kind), ["RETURN", "RETURN", "RETURN", "NOT_RETURNED"]);
  assert.deepEqual(uses().map((u) => Number(u.active)), [0, 0, 0, 0]);
  assert.equal(Number(one("SELECT COUNT(*) AS n FROM spare_wip_use_cards WHERE active = 1 AND use_id IN (?, ?, ?, ?)", first.id, second.id, third.id, used.id).n), 0);
  for (const u of [first, second, third]) {
    assert.equal(one("SELECT po_id FROM rm_consume_marks WHERE job_card_id = ?", u.target_card_id).po_id, `returned:${u.id}:${u.po_id}`);
    assert.ok(one("SELECT 1 AS yes FROM labor_post_marks WHERE job_card_id = ?", `returned:${u.id}:${u.target_card_id}`));
  }
  assert.equal(one("SELECT po_id FROM rm_consume_marks WHERE job_card_id = ?", used.target_card_id).po_id, used.po_id);
  assert.ok(one("SELECT 1 AS yes FROM labor_post_marks WHERE job_card_id = ?", used.target_card_id));
});

test("new dates move every production order and every card that was not sent to the floor", async () => {
  const id = await confirmed("sales-orders", 2);
  const [sent] = cards(id);
  db.raw.exec(`UPDATE job_cards SET distributed_at = '2026-12-01' WHERE id = '${sent.id}'`);
  const before = cards(id);
  const moved = await save("PATCH", `/api/sales-orders/${id}/dates`, { customerDeliveryDate: "2030-03-01", hookkaExpectedDD: "2030-02-20" });
  assert.deepEqual(moved.body.cascade, { productionOrders: 2, jobCards: 3 }, JSON.stringify(moved.body));
  assert.deepEqual(production(id).map((p) => p.target_end_date), ["2030-02-20", "2030-02-20"]);
  const after = cards(id);
  assert.equal(after[0].due_date, sent.due_date, "a sent card keeps its date");
  for (const i of [1, 2, 3]) assert.ok(after[i].due_date > before[i].due_date && after[i].due_date <= "2030-02-20", JSON.stringify(after[i]));
});

test("a new fabric renames each card's own piece and leaves empty names empty", async () => {
  const id = await dressed(2);
  const other = cards(id).filter((j) => j.department_code !== "FOAM");
  ok(await save("PATCH", `/api/sales-orders/${id}/fabric`, { fromFabricCode: "FAB-A", toFabricCode: "FAB-B" }));
  const foam = cards(id).filter((j) => j.department_code === "FOAM");
  assert.deepEqual(foam.map((j) => [j.wip_key, j.wip_code, j.wip_label]), foam.map((j) => [`k|${j.id}|FAB-B`, "CORE FAB-B", null]));
  assert.deepEqual(cards(id).filter((j) => j.department_code !== "FOAM"), other);
  assert.deepEqual(all("SELECT DISTINCT fabric_code FROM production_orders WHERE sales_order_id = ?", id).map((p) => p.fabric_code), ["FAB-B"]);
});

test("a cancelled consignment order takes down its open production only", async () => {
  const id = await confirmed("consignment-orders", 3);
  const made = () => all("SELECT id, status FROM production_orders WHERE consignment_order_id = ? ORDER BY line_no", id);
  db.raw.exec(`UPDATE production_orders SET status = 'COMPLETED' WHERE id = '${made()[2].id}'`);
  ok(await save(...status("consignment-orders", id, "CANCELLED")));
  assert.deepEqual(made().map((p) => p.status), ["CANCELLED", "CANCELLED", "COMPLETED"]);
  assert.equal(Number(one("SELECT COUNT(*) AS n FROM job_cards WHERE status <> 'CANCELLED' AND production_order_id IN (?, ?)", made()[0].id, made()[1].id).n), 0);
});

for (const [kind, column] of [["sales-orders", "sales_order_id"], ["consignment-orders", "consignment_order_id"]]) {
  test(`${kind}: a hold stops open production only, and a resume starts what the hold stopped`, async () => {
    const id = await confirmed(kind, 3);
    const made = () => all(`SELECT id, status FROM production_orders WHERE ${column} = ? ORDER BY line_no`, id);
    db.raw.exec(`UPDATE production_orders SET status = 'COMPLETED' WHERE id = '${made()[2].id}'`);
    ok(await save(...status(kind, id, "ON_HOLD")));
    assert.deepEqual(made().map((p) => p.status), ["ON_HOLD", "ON_HOLD", "COMPLETED"]);
    ok(await save(...status(kind, id, "CONFIRMED")));
    assert.deepEqual(made().map((p) => p.status), ["PENDING", "PENDING", "COMPLETED"]);
  });
}

/** What a cancelled work order of extra pieces leaves behind. */
const leftOf = (so) => ({
  pieces: all("SELECT id, status, pre_cancel_status FROM production_orders WHERE sales_order_id = ? ORDER BY line_no", so).map((p) => [p.status, p.pre_cancel_status]),
  cards: all("SELECT j.department_code AS d, j.status AS s, COUNT(*) AS n FROM job_cards j JOIN production_orders p ON p.id = j.production_order_id WHERE p.sales_order_id = ? GROUP BY 1, 2 ORDER BY 1, 2", so).map((j) => `${j.d} ${j.s} ${j.n}`),
  spares: all("SELECT m.kind, m.qty, w.wip_code FROM spare_wip_moves m JOIN spare_wip w ON w.id = m.spare_id JOIN production_orders p ON p.sales_order_id = ? WHERE w.wip_code = 'Webbed ' || p.product_code AND m.created_at >= ? ORDER BY p.line_no", so, started).map((m) => `${m.kind} ${m.qty} ${m.wip_code}`),
  history: all("SELECT after_json FROM audit_events WHERE action = 'cancel' AND resource_id IN (SELECT id FROM production_orders WHERE sales_order_id = ?) ORDER BY (SELECT line_no FROM production_orders WHERE id = resource_id)", so).map((e) => (typeof e.after_json === "string" ? JSON.parse(e.after_json) : e.after_json).spareNotes ?? []),
});
let started = "";

test("cancelled extra pieces put each finished step into spare once, each under its own product", async () => {
  const { so, cancel } = await extraPieces(3, true);
  started = new Date().toISOString();
  ok(await save(...cancel));
  assert.deepEqual(leftOf(so), {
    pieces: Array(3).fill(["CANCELLED", "PENDING"]),
    cards: ["FOAM CANCELLED 3", "WEBBING COMPLETED 3"],
    spares: [101, 102, 103].map((i) => `IN 1 Webbed PILLOW-${i}`),
    history: [101, 102, 103].map((i) => [`Put into spare: Webbed PILLOW-${i} x1.`]),
  });
  ok(await save(...cancel));
  assert.equal(leftOf(so).spares.length, 3, "cancelling again adds nothing");
});

test("two cancels at the same moment put each finished step into spare once", async () => {
  const { so, cancel } = await extraPieces(3, true);
  started = new Date().toISOString();
  await Promise.all([call(...cancel), call(...cancel), call(...cancel)]);
  const left = leftOf(so);
  assert.deepEqual([left.pieces.map((p) => p[0]), left.spares], [Array(3).fill("CANCELLED"), [101, 102, 103].map((i) => `IN 1 Webbed PILLOW-${i}`)]);
});

test("cancelling one extra piece that was finished a moment earlier is refused", async () => {
  const { so } = await extraPieces(1, false);
  const { id } = one("SELECT id FROM production_orders WHERE sales_order_id = ?", so);
  beforeStatement = { text: "AND status NOT IN ('COMPLETED', 'CANCELLED')", sql: `UPDATE production_orders SET status = 'COMPLETED' WHERE id = '${id}'` };
  const r = await save("POST", `/api/production-orders/${id}/cancel`, {});
  assert.equal(beforeStatement, null, "the piece must have been finished in between");
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(one("SELECT status FROM production_orders WHERE id = ?", id).status, "COMPLETED");
});

test("extra pieces are kept whole when somebody else cancels one a moment earlier", async () => {
  const { so, cancel } = await extraPieces(3, true);
  started = new Date().toISOString();
  beforeStatement = { text: "SELECT 'guard'", sql: `UPDATE production_orders SET status = 'CANCELLED' WHERE sales_order_id = '${so}' AND line_no = 2` };
  const r = await save(...cancel);
  assert.equal(beforeStatement, null, "the other save must have landed in between");
  assert.equal(r.status, 409, JSON.stringify(r.body));
  const left = leftOf(so);
  assert.deepEqual([left.pieces.map((p) => p[0]), left.spares], [["PENDING", "CANCELLED", "PENDING"], []]);
  ok(await save(...cancel));
  assert.deepEqual(leftOf(so).spares, ["IN 1 Webbed PILLOW-101", "IN 1 Webbed PILLOW-103"], "trying again cancels the other two");
});
