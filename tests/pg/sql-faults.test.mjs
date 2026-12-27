// Features that failed only on the live database, because only Postgres refuses
// (or answers differently to) their statement. The whole app on the real tables.
// Made-up names and prices.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { SQL_ERROR, wholeApp } from "./_app.mjs";
import { runTool } from "../../src/api/lib/assistant-tools.ts";
import { backfillAllJobCards } from "../../src/api/lib/sheets-sync.ts";

const { db, call } = wholeApp();
const one = (sql, ...a) => db.raw.prepare(sql).get(...a);
const all = (sql, ...a) => db.raw.prepare(sql).all(...a);
// The test's own queries: each request above ends the connections it finds idle.
const own = () => db.another();
const today = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);

// The live archive lacks two columns of job_cards; the template adds every one.
const LIVE = JSON.parse(readFileSync("tests/db-schema.json", "utf8"));
for (const c of LIVE.job_cards.filter((c) => !LIVE.job_cards_archive.includes(c))) {
  db.raw.exec(`ALTER TABLE job_cards_archive DROP COLUMN IF EXISTS ${c}`);
}

db.raw.exec(`
  INSERT INTO customers (id, code, name, is_active, credit_limit_sen, customer_stage, phone, contact_name) VALUES ('c1', 'C-1', 'Shop One', 1, 100000000, 'ACTIVE', '000', 'Desk');
  INSERT INTO delivery_hubs (id, customer_id, code, short_name, state, address, is_default) VALUES ('h1', 'c1', 'H1', 'Main', 'Johor', 'Test Road 1', 1);
  INSERT INTO products (id, code, name, category, base_model, size_code, size_label, status, base_price_sen) VALUES ('p1', 'PILLOW-X', 'Pillow X', 'ACCESSORY', 'PILLOW-X', '', '', 'ACTIVE', 5000);
  INSERT INTO bom_templates (id, product_code, base_model, l1_processes, wip_components, version_status, effective_from) VALUES ('b1', 'PILLOW-X', 'PILLOW-X', '[{"deptCode":"PACKING","category":"","minutes":0}]',
    '[{"wipCode":"PILLOW-X","wipType":"SOFA_CUSHION","quantity":2,"processes":[{"deptCode":"WEBBING","minutes":10,"category":"CAT 1"}],"materials":[{"code":"WEB","name":"Webbing","qty":1.5,"unit":"MTR"}],"children":[{"wipCode":"INNER","quantity":1,"materials":[{"code":"WEB","name":"Webbing","qty":0.5,"unit":"MTR","wastePct":10}]}]}]', 'ACTIVE', '2026-01-01');
  INSERT INTO suppliers (id, code, name, status, is_active) VALUES ('s1', 'S-1', 'Supplier One', 'ACTIVE', 1);
  INSERT INTO raw_materials (id, item_code, description, item_group, base_uom, balance_qty, status, is_active, org_id) VALUES ('rm1', 'WEB', 'Webbing', 'S.WEBB', 'MTR', 0, 'ACTIVE', 1, 'hookka');
  INSERT INTO departments (id, code, name, short_name, sequence, is_production) VALUES ('d1', 'WEBBING', 'Webbing', 'WEB', 1, 1), ('d2', 'PACKING', 'Packing', 'PACK', 2, 1);
  INSERT INTO rack_locations (id, rack) VALUES ('r1', 'A1');`);

const ok = (r) => {
  const said = `${r.status} ${JSON.stringify(r.body).slice(0, 700)}\n${r.errors.join("\n").slice(0, 2500)}`;
  assert.ok([200, 201].includes(r.status), said);
  assert.deepEqual(r.errors.filter((e) => SQL_ERROR.test(e)), [], said);
  return r.body?.data ?? r.body;
};
/** The assistant's tool, as the chat runs it. */
const tool = async (name, args) => {
  const c = { var: { DB: own() }, env: {}, get: (k) => (k === "orgId" ? "hookka" : undefined), req: { header: () => undefined, method: "POST", path: "/" } };
  const r = await runTool(c, name, args);
  assert.ok(r.ok, r.error);
  return r.result;
};

test("a charge on a goods receipt can be previewed and spread over its stock", async () => {
  const po = ok(await call("POST", "/api/purchase-orders", {
    supplierId: "s1", supplierName: "Supplier One", status: "SUBMITTED",
    items: [{ materialCategory: "WEBBING", materialCode: "WEB", materialName: "Webbing", quantity: 10, unitPriceSen: 150, unit: "MTR" }],
  }));
  const grn = ok(await call("POST", "/api/grn", {
    poId: po.id, arrival_state: "ARRIVED", receivedBy: "Office", supplierDoNo: "D1",
    items: [{ poItemIndex: 0, poItemId: po.items[0].id, receivedQty: 10, acceptedQty: 10, rejectedQty: 0, rejectionReason: null }],
  }));
  const seen = ok(await call("GET", `/api/accounting/landed-cost/preview?grn=${grn.grnNumber}&amountSen=500`));
  assert.equal(seen.batches.length, 1);
  assert.equal(seen.batches[0].name, "Webbing");
  assert.equal(seen.batches[0].allocSen, 500);
  ok(await call("POST", "/api/accounting/landed-cost", { grn: grn.grnNumber, amountSen: 500 }));
  assert.equal(one("SELECT unit_cost_sen AS c FROM rm_batches").c, 200);
  ok(await call("POST", "/api/accounting/landed-cost", { grn: grn.grnNumber, amountSen: 100 }));
  assert.equal(one("SELECT unit_cost_sen AS c FROM rm_batches").c, 210, "a second charge adds to the first");
});

test("a raw material says which products use it, and how much each", async () => {
  // Two pieces of 1.5, plus one of 0.5 with 10% wastage.
  const want = [{ productCode: "PILLOW-X", productName: "Pillow X", category: "ACCESSORY", qtyPerUnit: 3.55, unit: "MTR" }];
  const got = ok(await call("GET", "/api/raw-materials/rm1/used-in"));
  assert.deepEqual(got, { itemCode: "WEB", products: want, count: 1 });
  assert.deepEqual(await tool("find_products_using_fabric", { fabricCode: "WEB" }), { fabricCode: "WEB", count: 1, products: want });
  assert.equal((await tool("find_products_using_fabric", { fabricCode: "NOT-USED" })).count, 0);
});

test("overdue invoices are listed, by the assistant and by the list", async () => {
  const add = (id, status, due, paid) => db.raw.exec(`INSERT INTO invoices (id, invoice_no, customer_id, customer_name, status, total_sen, paid_amount, invoice_date, due_date, org_id)
    VALUES ('${id}', '${id.toUpperCase()}', 'c1', 'Shop One', '${status}', 1000, ${paid}, '2026-01-01', '${due}', 'hookka')`);
  add("late", "SENT", "2026-01-31", 0);
  add("paid", "PAID", "2026-01-31", 1000);
  add("due-today", "SENT", today, 0);
  const said = await tool("list_invoices", { status: "OVERDUE" });
  assert.deepEqual(said.results.map((r) => r.id), ["late"]);
  const list = ok(await call("GET", "/api/invoices?status=OVERDUE"));
  assert.deepEqual(list.map((r) => r.id), ["late"]);
  db.raw.exec("DELETE FROM invoices");
});

test("the sheet backfill reads consignment orders too", async () => {
  db.raw.exec(`
    INSERT INTO consignment_orders (id, customer_id, customer_name, customer_co_id, reference, status, org_id) VALUES ('co1', 'c1', 'Shop One', 'THEIR-CO-7', 'Ref 7', 'CONFIRMED', 'hookka');
    INSERT INTO production_orders (id, po_no, consignment_order_id, status, quantity, org_id) VALUES ('po-co', 'CO-1-01', 'co1', 'PENDING', 1, 'hookka');
    INSERT INTO job_cards (id, production_order_id, department_id, department_code, status, org_id) VALUES ('jc-co', 'po-co', 'd1', 'WEBBING', 'WAITING', 'hookka');`);
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const env = { SHEETS_SPREADSHEET_ID: "sheet", GOOGLE_SHEETS_SA_KEY: JSON.stringify({ client_email: "test@example.test", private_key: privateKey }) };
  const sent = [];
  const refused = globalThis.fetch;
  // Google, played by the test: nothing leaves this machine.
  globalThis.fetch = async (url, init) => {
    if (init?.body && String(url).includes(":append")) sent.push(...JSON.parse(init.body).values);
    return new Response(JSON.stringify({ access_token: "t", expires_in: 3600, values: [] }), { status: 200 });
  };
  try {
    const result = await backfillAllJobCards(env, own(), { dryRun: false });
    assert.equal(result.pushed, 1);
  } finally {
    globalThis.fetch = refused;
  }
  assert.equal(sent[0][1], "THEIR-CO-7", "the customer's reference column");
  db.raw.exec("DELETE FROM job_cards; DELETE FROM production_orders; DELETE FROM consignment_orders");
});

const line = (quantity) => [{ productId: "p1", productCode: "PILLOW-X", productName: "Pillow X", itemCategory: "ACCESSORY", quantity, unitPriceSen: 5000, basePriceSen: 5000 }];
const newOrder = async (customerPOId) => {
  const so = ok(await call("POST", "/api/sales-orders", { customerId: "c1", customerPOId, customerState: "Johor", customerDeliveryDate: "2030-02-01", items: line(1) }));
  return so.id ?? so.salesOrder?.id;
};

test("a printed packing sticker is still found after the order's production is rebuilt", async () => {
  const id = await newOrder("PO-REBUILD");
  ok(await call("POST", `/api/sales-orders/${id}/confirm`, {}));
  // What printing a packing sticker does: the card is given its code. Read from
  // the card itself: the reply of this route is another card's repair.
  const mint = async () => {
    const po = one("SELECT po_no AS n FROM production_orders WHERE sales_order_id = ? ORDER BY po_no", id);
    ok(await call("POST", "/api/production-orders/packing-rack-tokens", { items: [{ poNo: po.n, pieceName: "Pillow X" }] }));
    const token = one("SELECT qr_token AS t FROM job_cards WHERE department_code = 'PACKING' AND qr_token IS NOT NULL")?.t;
    assert.match(token ?? "", /^[0-9a-f]{64}$/, "a sticker was printed");
    return { token, poNo: po.n };
  };
  // The scan reads the sticker through this route, without a sign-in.
  const scan = async ({ token, poNo }, when) => {
    const r = await call("GET", `/api/public/rack-write/${token}`, undefined, {});
    assert.equal(r.status, 200, `${when}: ${JSON.stringify(r.body)}\n${r.errors.join("\n")}`);
    assert.equal(r.body.data.poNo, poNo, when);
    const item = ok(await call("GET", `/api/public/rack-qr/r1/item?code=${encodeURIComponent(`http://localhost/p/${token}`)}`, undefined, {}));
    assert.equal(item.found, true, when);
  };
  const edit = async (quantity) => ok(await call("PUT", `/api/sales-orders/${id}`, { items: line(quantity) }));

  const first = await mint();
  await scan(first, "before any edit");
  await edit(2);
  await scan(first, "after one rebuild");
  // Printed again, rebuilt again: the archive now has its columns added at the end.
  const second = await mint();
  assert.notEqual(second.token, first.token);
  await edit(3);
  await scan(second, "the second sticker after a second rebuild");
  await scan(first, "the first sticker after a second rebuild");
  ok(await call("POST", `/api/public/rack-write/${first.token}/rack`, { rackingNumber: "A1" }, {}));
  const kept = all("SELECT qr_token AS t, status AS s, department_code AS d, archived_at AS a FROM job_cards_archive ORDER BY archived_at");
  assert.equal(kept.length, 2);
  assert.deepEqual(kept.map((k) => [k.t, k.d]), [[first.token, "PACKING"], [second.token, "PACKING"]]);
  for (const k of kept) assert.match(String(k.a), /^\d{4}-\d\d-\d\dT/);

  // The kept copies carry the ids of the cards that replaced them: they are for
  // finding a sticker only and must not count again.
  const card = one("SELECT jc.id AS id, jc.wip_qty AS q FROM job_cards jc JOIN production_orders po ON po.id = jc.production_order_id WHERE jc.department_code = 'PACKING' AND po.po_no = ?", first.poNo);
  assert.equal(one("SELECT COUNT(*) AS n FROM job_cards_archive WHERE id = ?", card.id).n, 2);
  const made = ok(await call("POST", "/api/work-orders", { dept: "PACKING", source: "SCHEDULE", requestId: "packing-after-rebuild", lines: [{ jobCardIds: [card.id] }] }));
  const wo = ok(await call("GET", `/api/work-orders/${made.id}?materials=0`));
  const oneCard = Number(one("SELECT SUM(qty) AS q FROM work_order_cards WHERE work_order_id = ?", made.id).q);
  assert.equal(wo.qty, oneCard, "the order's quantity");
  assert.equal(wo.lines[0].cards.length, 1, "the order's cards");
  const withOld = ok(await call("GET", "/api/production-orders?includeArchive=true"));
  const packing = withOld.find((p) => p.poNo === first.poNo).jobCards.filter((j) => j.departmentCode === "PACKING");
  assert.equal(packing.length, 1, "the production order's packing cards");
});

test("an order with no company number is not linked to every line without one", async () => {
  const id = await newOrder("PO-BLANK");
  db.raw.exec(`
    UPDATE sales_orders SET company_so_id = '' WHERE id = '${id}';
    INSERT INTO delivery_orders (id, do_no, customer_id, customer_name, status, org_id) VALUES ('do-other', 'DO-OTHER', 'c1', 'Shop One', 'DELIVERED', 'hookka');
    INSERT INTO delivery_order_items (id, delivery_order_id, sales_order_no, product_code, quantity, org_id) VALUES ('doi-1', 'do-other', '', 'PILLOW-X', 1, 'hookka');
    INSERT INTO invoices (id, invoice_no, customer_id, customer_name, status, total_sen, company_so_id, org_id) VALUES ('inv-other', 'INV-OTHER', 'c1', 'Shop One', 'SENT', 1000, '', 'hookka');`);
  const r = await call("GET", `/api/sales-orders/${id}`);
  ok(r);
  assert.deepEqual(r.body.linkedDOs, []);
  assert.deepEqual(r.body.linkedInvoices, []);
});
