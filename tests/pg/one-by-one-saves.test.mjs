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
