// Owner 2026-12-27: an item nobody set a price for takes it from the supplier's
// confirmed purchase invoice, and the next purchase order proposes it. A price a
// person typed is never touched. Real routes; `npm run test:pg` runs this file on
// Postgres too.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Hono } from "hono";
import { UNIT_PRICE_COLUMNS } from "../src/lib/unit-price.ts";
import { sqliteD1, needsSqlite } from "./_sqlite-d1.mjs";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* Node 22.6+ strips types natively */
}
globalThis.fetch = async () => {
  throw new Error("network disabled");
};
const imp = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const { default: piRoute } = await imp("src/api/routes/purchase-invoices.ts");
const { default: grnRoute } = await imp("src/api/routes/grn.ts");
const { default: bindingRoute } = await imp("src/api/routes/supplier-materials.ts");
const { default: poRoute } = await imp("src/api/routes/purchase-orders.ts");
const { default: accountingRoute } = await imp("src/api/routes/accounting.ts");
const { takePricesFromInvoice } = await imp("src/api/lib/supplier-invoice-price.ts");
const { learnSupplierBindings } = await imp("src/api/lib/supplier-binding-learn.ts");

// Columns as the routes spell them.
const DDL = `
CREATE TABLE suppliers (id TEXT PRIMARY KEY, code TEXT, name TEXT, status TEXT DEFAULT 'ACTIVE', purchaseOrgCode TEXT, orgId TEXT DEFAULT 'hookka');
CREATE TABLE raw_materials (id TEXT PRIMARY KEY, itemCode TEXT, description TEXT, baseUOM TEXT, itemGroup TEXT, isActive INTEGER DEFAULT 1, balanceQty REAL DEFAULT 0, status TEXT, created_at TEXT, orgId TEXT DEFAULT 'hookka');
CREATE TABLE supplier_material_bindings (id TEXT PRIMARY KEY, supplierId TEXT NOT NULL, materialCode TEXT NOT NULL, materialName TEXT NOT NULL, supplierSku TEXT NOT NULL,
  unitPrice REAL NOT NULL DEFAULT 0, currency TEXT, leadTimeDays INTEGER NOT NULL DEFAULT 0, paymentTerms TEXT, moq INTEGER NOT NULL DEFAULT 0, priceValidFrom TEXT, priceValidTo TEXT,
  isMainSupplier INTEGER NOT NULL DEFAULT 0, orgId TEXT DEFAULT 'hookka', supplierDescription TEXT, effectiveFrom TEXT, price_source TEXT, made_from TEXT);
CREATE TABLE price_histories (id TEXT PRIMARY KEY, bindingId TEXT, supplierId TEXT, materialCode TEXT, oldPrice REAL, newPrice REAL, currency TEXT, changedDate TEXT, changedBy TEXT, reason TEXT, approvalStatus TEXT, effectiveFrom TEXT, orgId TEXT DEFAULT 'hookka');
CREATE TABLE purchase_invoices (id TEXT PRIMARY KEY, piNo TEXT, purchaseOrderId TEXT, poRef TEXT, grn_id TEXT, supplierId TEXT, supplierName TEXT, invoiceDate TEXT, dueDate TEXT,
  amountSen INTEGER, subtotal_sen INTEGER DEFAULT 0, tax_sen INTEGER DEFAULT 0, paid_amount_sen INTEGER DEFAULT 0, status TEXT, remarks TEXT, supplier_invoice_no TEXT, supplier_do_no TEXT, currency TEXT, fxRate REAL, foreignAmountSen INTEGER,
  purchase_org_code TEXT, source_document_file_id TEXT, pre_void_status TEXT, payFxRate REAL, received_date TEXT, orgId TEXT DEFAULT 'hookka', created_at TEXT, updated_at TEXT);
CREATE TABLE purchase_invoice_items (id TEXT PRIMARY KEY, pi_id TEXT, material_code TEXT, material_name TEXT, supplier_sku TEXT, qty REAL, unit_price_sen REAL, line_total_sen INTEGER, discount_sen INTEGER DEFAULT 0,
  tax_sen INTEGER DEFAULT 0, line_type TEXT, notes TEXT, grn_item_id TEXT, po_id TEXT, po_item_id TEXT, uom TEXT, po_qty REAL, price_doubt TEXT, created_at TEXT, updated_at TEXT,
  piId TEXT AS (pi_id), materialCode TEXT AS (material_code));
CREATE TABLE purchase_orders (id TEXT PRIMARY KEY, poNo TEXT, supplierId TEXT, supplierName TEXT, subtotalSen INTEGER, totalSen INTEGER, status TEXT, orderDate TEXT, expectedDate TEXT, receivedDate TEXT, notes TEXT, purchase_org_code TEXT, orgId TEXT DEFAULT 'hookka', created_at TEXT, updated_at TEXT);
CREATE TABLE purchase_order_items (id TEXT PRIMARY KEY, purchaseOrderId TEXT, materialCategory TEXT, materialName TEXT, supplierSKU TEXT, material_code TEXT, quantity REAL, unitPriceSen REAL, totalSen INTEGER, receivedQty REAL DEFAULT 0, unit TEXT, line_no INTEGER, orgId TEXT DEFAULT 'hookka');
CREATE TABLE grns (id TEXT PRIMARY KEY, grnNumber TEXT, poId TEXT, poNumber TEXT, supplierId TEXT, supplierName TEXT, receiveDate TEXT, receivedBy TEXT, totalAmount INTEGER, qcStatus TEXT, status TEXT, notes TEXT, arrival_state TEXT, shipping_method TEXT, carrier_name TEXT,
  tracking_number TEXT, container_number TEXT, expected_arrival TEXT, shipped_date TEXT, actual_arrival TEXT, customs_status TEXT, customs_clearance_date TEXT, shipping_cost_sen INTEGER, customs_duty_sen INTEGER, exchange_rate REAL, currency TEXT, landed_cost_sen INTEGER,
  supplier_do_no TEXT, posted_at TEXT, purchase_org_code TEXT, orgId TEXT DEFAULT 'hookka', created_at TEXT, updated_at TEXT);
CREATE TABLE grn_items (id INTEGER PRIMARY KEY AUTOINCREMENT, grnId TEXT, poItemIndex INTEGER, po_id TEXT, po_item_id TEXT, materialCode TEXT, materialName TEXT, orderedQty REAL, receivedQty REAL, acceptedQty REAL, rejectedQty REAL, rejectionReason TEXT, unitPrice REAL, invoiced_qty REAL DEFAULT 0);
CREATE TABLE rm_batches (id TEXT PRIMARY KEY, rmId TEXT, source TEXT, sourceRefId TEXT, receivedDate TEXT, originalQty REAL, remainingQty REAL, unitCostSen REAL, created_at TEXT, notes TEXT, orgId TEXT DEFAULT 'hookka');
CREATE TABLE cost_ledger (id TEXT PRIMARY KEY, date TEXT, type TEXT, itemType TEXT, itemId TEXT, batchId TEXT, qty REAL, direction TEXT, unitCostSen REAL, totalCostSen INTEGER, refType TEXT, refId TEXT, notes TEXT, orgId TEXT DEFAULT 'hookka');
CREATE TABLE ledger_journal_entries (id TEXT PRIMARY KEY, sourceType TEXT, sourceId TEXT, legNo INTEGER, accountCode TEXT, debitSen INTEGER, creditSen INTEGER, currency TEXT, postedAt TEXT, postedDate TEXT, actorUserId TEXT, description TEXT, prevHash TEXT, rowHash TEXT, orgId TEXT, created_at TEXT);
CREATE TABLE purchase_returns (id TEXT PRIMARY KEY, return_no TEXT, purchase_invoice_id TEXT, status TEXT);
CREATE TABLE users (id TEXT PRIMARY KEY, displayName TEXT, email TEXT, role TEXT);
CREATE TABLE audit_events (id TEXT PRIMARY KEY, actorUserId TEXT, actorUserName TEXT, actorRole TEXT, resource TEXT, resourceId TEXT, action TEXT, beforeJson TEXT, afterJson TEXT, source TEXT, ipAddress TEXT, userAgent TEXT, ts TEXT, orgId TEXT);
CREATE TABLE kv_config (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
`;

// These two go through statements SQLite cannot read (arrays, information_schema joins).
const needsPostgres = process.env.PG_TEST_URL ? {} : { skip: "on Postgres only: npm run test:pg" };

const material = (itemCode, over = {}) => ({ id: `rm-${itemCode}`, itemCode, description: `${itemCode} board`, baseUOM: "PCS", itemGroup: "PLYWOOD", isActive: 1, balanceQty: 0, status: "ACTIVE", ...over });
const bound = (id, supplierId, materialCode, unitPrice, over = {}) => ({
  id, supplierId, materialCode, materialName: materialCode, supplierSku: `SKU-${id}`, unitPrice, currency: "MYR", leadTimeDays: 0, moq: 0, isMainSupplier: 0, orgId: "hookka", ...over,
});
function world(rows = {}) {
  const db = sqliteD1(DDL, {
    users: [{ id: "u1", displayName: "Office Person", email: "office@example.test", role: "SUPER_ADMIN" }],
    suppliers: [{ id: "sup-a", code: "A01", name: "Alpha Supplies" }, { id: "sup-b", code: "B01", name: "Beta Trading" }],
    raw_materials: [material("PLY-9"), material("PLY-12"), material("FOAM-1", { baseUOM: "MTR" })],
    ...rows,
  });
  // Widened once per process, and every test here has a database of its own.
  if (db.postgres) for (const { table, column } of UNIT_PRICE_COLUMNS) db.sqlite.exec(`ALTER TABLE ${table} ALTER COLUMN ${column} TYPE NUMERIC(14,4)`);
  else {
    const { prepare } = db.DB;
    db.DB.prepare = (sql) => prepare(sql.replace(/ FOR UPDATE$/, "")); // SQLite has no row locks
  }
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db.DB);
    c.set("userId", "u1");
    c.set("userRole", out.role);
    c.set("orgId", "hookka");
    await next();
  });
  app.route("/pi", piRoute);
  app.route("/grn", grnRoute);
  app.route("/b", bindingRoute);
  app.route("/po", poRoute);
  app.route("/acc", accountingRoute);
  const call = async (method, path, body) => {
    const res = await app.request(path, { method, headers: { "Content-Type": "application/json" }, body: body && JSON.stringify(body) }, {});
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json };
  };
  const ok = async (method, path, body) => {
    const r = await call(method, path, body);
    assert.ok(r.status < 300, `${method} ${path}: ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  };
  const out = {
    role: "SUPER_ADMIN",
    db, call, ok,
    bindings: () => db.all("SELECT *, supplierSku AS sku FROM supplier_material_bindings ORDER BY supplierId, materialCode"),
    history: () => db.all("SELECT * FROM price_histories ORDER BY newPrice"),
    invoice: async (over = {}) => (await ok("POST", "/pi", { supplierId: "sup-a", supplierName: "Alpha Supplies", invoiceDate: "2026-05-10", status: "CONFIRMED", items: [line()], ...over })).data,
  };
  return out;
}
const line = (over = {}) => ({ materialCode: "PLY-9", materialName: "PLY-9 board", qty: 10, unitPriceSen: 2850, lineType: "STOCKED", ...over });
const price = (b) => Number(b?.unitPrice);

test("no price set: a confirmed invoice fills it and the supplier's list proposes it", needsSqlite, async () => {
  const w = world();
  const pi = await w.invoice();
  const [b, ...more] = w.bindings();
  assert.equal(more.length, 0);
  assert.equal(b.supplierId, "sup-a");
  assert.equal(b.materialCode, "PLY-9");
  assert.equal(price(b), 2850);
  assert.equal(b.price_source, pi.piNo);
  assert.equal(b.effectiveFrom, "2026-05-10");
  assert.equal(b.isMainSupplier, 0, "never the main supplier by itself");
  assert.equal(b.moq, 0);
  assert.equal(b.leadTimeDays, 0, "no invented terms");
  const [h] = w.history();
  assert.equal(h.reason, `Price taken from purchase invoice ${pi.piNo}`);
  assert.equal(Number(h.newPrice), 2850);
  // What the purchase order screens read.
  const list = (await w.ok("GET", "/b?supplierId=sup-a")).data;
  assert.equal(Number(list[0].unitPrice), 2850);
  assert.equal(list[0].priceSource, pi.piNo);
});

test("the price of a sub-cent item keeps its digits", needsSqlite, async () => {
  const w = world();
  await w.invoice({ items: [line({ qty: 600, unitPriceSen: 5.5 })] });
  assert.equal(price(w.bindings()[0]), 5.5);
});

test("a price a person set is never changed by an invoice", needsSqlite, async () => {
  const w = world({ supplier_material_bindings: [bound("b1", "sup-a", "PLY-9", 2500)] });
  await w.invoice();
  assert.equal(price(w.bindings()[0]), 2500);
  assert.equal(w.history().length, 0);
});

test("a row without a price is filled, and keeps what a person wrote on it", needsSqlite, async () => {
  const w = world({ supplier_material_bindings: [bound("b1", "sup-a", "PLY-9", 0, { moq: 40, leadTimeDays: 9, isMainSupplier: 1 })] });
  await w.invoice();
  const [b] = w.bindings();
  assert.equal(b.id, "b1");
  assert.equal(price(b), 2850);
  assert.deepEqual([b.sku, b.moq, b.leadTimeDays, b.isMainSupplier], ["SKU-b1", 40, 9, 1]);
});

test("a draft teaches no price; confirming it later does", needsSqlite, async () => {
  const w = world();
  const pi = await w.invoice({ status: "DRAFT", items: [line({ supplierSku: "AL-9" })] });
  assert.equal(price(w.bindings()[0]), 0, "the supplier's code is remembered, without a price");
  assert.equal(w.history().length, 0);
  await w.ok("PUT", `/pi/${pi.id}`, { status: "CONFIRMED" });
  const [b, ...more] = w.bindings();
  assert.equal(more.length, 0);
  assert.equal(price(b), 2850);
  assert.equal(b.sku, "AL-9");
});

test("fee, tax, rebate and discount lines, free goods and guessed lines teach no price", needsSqlite, async () => {
  const w = world();
  await w.invoice({
    items: [
      ...["FEE", "TAX", "REBATE", "DISCOUNT", "OTHER"].map((lineType) => line({ lineType })),
      line({ materialCode: "PLY-12", unitPriceSen: 0 }),
      line({ materialCode: "FOAM-1", unverifiedMatch: true }),
    ],
  });
  assert.deepEqual(w.bindings(), []);
  const { data } = await w.ok("GET", "/b/price-gaps");
  assert.deepEqual(data.ready, []);
  assert.deepEqual(data.unsure.map((u) => [u.materialCode, u.reason]), [["FOAM-1", "The scanner guessed which item this line is."]]);
});

test("a guess stays a guess through an edit, until another item is picked", needsSqlite, async () => {
  const w = world();
  const pi = await w.invoice({ status: "DRAFT", items: [line({ unverifiedMatch: true })] });
  await w.ok("PUT", `/pi/${pi.id}`, { items: [line({ qty: 12 })] });
  await w.ok("PUT", `/pi/${pi.id}`, { status: "CONFIRMED" });
  assert.deepEqual(w.bindings(), []);
  await w.ok("PUT", `/pi/${pi.id}`, { items: [line({ materialCode: "PLY-12", materialName: "PLY-12 board" })] });
  assert.deepEqual(w.bindings().map((b) => [b.materialCode, price(b)]), [["PLY-12", 2850]]);
});

test("the price follows the newest invoice date, whatever order they are entered in", needsSqlite, async () => {
  const w = world();
  await w.invoice({ invoiceDate: "2026-05-10" });
  const june = await w.invoice({ invoiceDate: "2026-06-10", items: [line({ unitPriceSen: 3000 })] });
  assert.equal(price(w.bindings()[0]), 3000);
  await w.invoice({ invoiceDate: "2026-04-10", items: [line({ unitPriceSen: 2700 })] });
  const [b] = w.bindings();
  assert.equal(price(b), 3000, "an older invoice entered later changes nothing");
  assert.equal(b.price_source, june.piNo);
  assert.deepEqual(w.history().map((h) => [Number(h.oldPrice), Number(h.newPrice)]), [[0, 2850], [2850, 3000]]);
});

test("a person's price ends the following; it starts from a system price too", needsSqlite, async () => {
  const w = world();
  await w.invoice();
  const [b] = w.bindings();
  await w.ok("PUT", `/b/${b.id}`, { unitPrice: 2900 });
  assert.equal(w.bindings()[0].price_source, null);
  await w.invoice({ invoiceDate: "2026-06-10", items: [line({ unitPriceSen: 3000 })] });
  assert.equal(price(w.bindings()[0]), 2900);
});

test("saving the supplier screen with the same price also makes it the person's; a change without a price does not", needsSqlite, async () => {
  const w = world();
  const pi = await w.invoice();
  const [b] = w.bindings();
  await w.ok("PUT", `/b/${b.id}`, { isMainSupplier: true });
  assert.equal(w.bindings()[0].price_source, pi.piNo);
  await w.ok("PUT", `/b/${b.id}`, { unitPrice: 2850, moq: 5 });
  assert.equal(w.bindings()[0].price_source, null);
});

test("an edited invoice corrects the price it gave, however far off it was", needsSqlite, async () => {
  const w = world();
  const pi = await w.invoice({ items: [line({ unitPriceSen: 285000 })] });
  assert.equal(price(w.bindings()[0]), 285000);
  await w.ok("PUT", `/pi/${pi.id}`, { items: [line({ unitPriceSen: 2850 })] });
  assert.equal(price(w.bindings()[0]), 2850);
});

test("an item taken off an invoice goes back to the invoice before it", needsSqlite, async () => {
  const w = world();
  await w.invoice();
  const wrong = await w.invoice({ invoiceDate: "2026-06-10", items: [line({ unitPriceSen: 4000 })] });
  assert.equal(price(w.bindings()[0]), 4000);
  await w.ok("PUT", `/pi/${wrong.id}`, { items: [line({ materialCode: "PLY-12", materialName: "PLY-12 board", unitPriceSen: 4000 })] });
  assert.deepEqual(w.bindings().map((b) => [b.materialCode, price(b)]), [["PLY-12", 4000], ["PLY-9", 2850]]);
  assert.equal(w.bindings()[1].effectiveFrom, "2026-06-10", "a price going back starts no earlier than the one it replaces");
});

test("a cancelled invoice: its price stays as a proposal, and no longer counts", needsPostgres, async () => {
  const w = world();
  const pi = await w.invoice();
  await w.ok("POST", `/pi/${pi.id}/void`, { reason: "entered twice" });
  assert.equal(price(w.bindings()[0]), 2850);
  await w.invoice({ invoiceDate: "2026-05-01", items: [line({ unitPriceSen: 2700 })] });
  assert.equal(price(w.bindings()[0]), 2700, "the newest invoice still standing");
  await w.ok("POST", `/pi/${pi.id}/unvoid`, {});
  assert.equal(price(w.bindings()[0]), 2850, "restored, it counts again");
});

test("two invoices for the same new item at the same moment make one row", needsSqlite, async () => {
  const w = world();
  for (const id of ["pi-1", "pi-2"]) {
    w.db.insert("purchase_invoices", { id, piNo: id.toUpperCase(), supplierId: "sup-a", supplierName: "Alpha Supplies", invoiceDate: "2026-05-10", dueDate: "2026-06-30", amountSen: 28500, status: "CONFIRMED", currency: "MYR", orgId: "hookka", created_at: "2026-05-10T00:00:00.000Z" });
    w.db.insert("purchase_invoice_items", { id: `${id}-1`, pi_id: id, material_code: "PLY-9", material_name: "PLY-9 board", qty: 10, unit_price_sen: 2850, line_total_sen: 28500, line_type: "STOCKED", created_at: "2026-05-10T00:00:00.000Z" });
  }
  // On Postgres each over a connection of its own.
  const other = w.db.postgres ? w.db.postgres.another() : w.db.DB;
  await Promise.all([takePricesFromInvoice(w.db.DB, "hookka", "pi-1"), takePricesFromInvoice(other, "hookka", "pi-2"), takePricesFromInvoice(w.db.DB, "hookka", "pi-1")]);
  assert.equal(w.bindings().length, 1);
  assert.equal(w.history().length, 1);
  const learn = (db) => learnSupplierBindings(db, "sup-a", [{ materialCode: "PLY-12", supplierSku: "AL-12" }], { orgId: "hookka", document: "PI-X" });
  await Promise.all([learn(w.db.DB), learn(other)]);
  assert.equal(w.bindings().length, 2);
});

test("a price typed between reading and writing wins", needsSqlite, async () => {
  const w = world({ supplier_material_bindings: [bound("b1", "sup-a", "PLY-9", 0)] });
  const batch = w.db.DB.batch;
  let typed = false;
  w.db.DB.batch = async (list) => {
    const words = list.map((s) => s.text ?? s.sql ?? "").join(" ");
    if (!typed && /UPDATE supplier_material_bindings/.test(words)) {
      typed = true;
      w.db.sqlite.prepare("UPDATE supplier_material_bindings SET unitPrice = 2222 WHERE id = 'b1'").run();
    }
    return batch(list);
  };
  await w.invoice();
  assert.equal(typed, true);
  assert.equal(price(w.bindings()[0]), 2222);
  assert.equal(w.history().length, 0);
});

test("failing to remember a price never fails the invoice", needsSqlite, async () => {
  const w = world();
  const prepare = w.db.DB.prepare;
  w.db.DB.prepare = (sql) => {
    if (/FROM supplier_material_bindings|INTO supplier_material_bindings/.test(sql)) throw new Error("no such luck");
    return prepare(sql);
  };
  const pi = await w.invoice();
  w.db.DB.prepare = prepare;
  assert.equal(pi.status, "CONFIRMED");
  assert.deepEqual(w.bindings(), []);
});

test("one invoice of many lines asks no more than one of few", needsSqlite, async () => {
  const count = async (n) => {
    const codes = Array.from({ length: n }, (_, i) => `NAIL-${i + 1}`);
    const w = world({ raw_materials: codes.map((c) => material(c)) });
    await w.invoice({ status: "DRAFT", items: codes.map((c) => line({ materialCode: c, materialName: c, supplierSku: `X-${c}` })) });
    w.db.sqlite.prepare("UPDATE purchase_invoices SET status = 'CONFIRMED'").run();
    // Every statement of a batch is a trip of its own.
    let asked = 0;
    const { DB } = w.db;
    const one = (s) => new Proxy(s, { get: (t, k) => (k === "bind" ? (...a) => one(t.bind(...a)) : k === "real" ? t : typeof t[k] !== "function" ? t[k] : (...a) => (asked++, t[k](...a))) });
    const counting = { prepare: (sql) => one(DB.prepare(sql)), batch: (list) => ((asked += list.length), DB.batch(list.map((s) => s.real ?? s))) };
    const [{ id }] = w.db.all("SELECT id FROM purchase_invoices");
    const steps = [];
    const step = async (work) => { asked = 0; await work(); steps.push(asked); };
    const lines = (wording) => codes.map((c) => ({ materialCode: c, supplierSku: `Y-${c}`, supplierDescription: wording && `${wording} ${c}` }));
    const learn = (wording) => learnSupplierBindings(counting, "sup-b", lines(wording), { orgId: "hookka", document: "PI-X" });
    await step(() => learn(""));
    await step(() => learn("Nails"));
    assert.equal(w.bindings().filter((b) => b.sku.startsWith("Y-") && b.supplierDescription.startsWith("Nails NAIL-")).length, n);
    await step(async () => assert.equal((await takePricesFromInvoice(counting, "hookka", id)).length, n));
    w.db.sqlite.prepare("UPDATE purchase_invoice_items SET unit_price_sen = 2900").run();
    await step(async () => assert.equal((await takePricesFromInvoice(counting, "hookka", id)).length, n));
    assert.equal(w.bindings().filter((b) => price(b) === 2900 && b.price_source && b.effectiveFrom === "2026-05-10").length, n);
    assert.equal(w.history().length, 2 * n);
    return steps;
  };
  await count(1); // the columns are looked up once
  // Reading (two questions for the codes, three for the prices), one write; for a price also its log.
  assert.deepEqual(await count(2), [3, 3, 5, 5]);
  assert.deepEqual(await count(40), [3, 3, 5, 5]);
});

const past = (n, over = {}, item = {}) => [
  { id: `old-${n}`, piNo: `PI-2601-00${n}`, supplierId: "sup-a", supplierName: "Alpha Supplies", invoiceDate: "2026-01-05", dueDate: "2026-02-28", amountSen: 1, status: "CONFIRMED", currency: "MYR", orgId: "hookka", created_at: "2026-01-05T00:00:00.000Z", ...over },
  { id: `old-${n}-1`, pi_id: `old-${n}`, material_code: "PLY-9", material_name: "x", qty: 10, unit_price_sen: 2850, line_total_sen: 28500, line_type: "STOCKED", created_at: "2026-01-05T00:00:00.000Z", ...item },
];
const pastWorld = (list, rows = {}) => world({ purchase_invoices: list.map((p) => p[0]), purchase_invoice_items: list.map((p) => p[1]), ...rows });

// --- unit and currency -------------------------------------------------------
const order = (over = {}) => ({
  purchase_orders: [{ id: "po-1", poNo: "PO-1", supplierId: "sup-a", supplierName: "Alpha Supplies", subtotalSen: 0, totalSen: 0, status: "CONFIRMED", orderDate: "2026-05-01", orgId: "hookka", created_at: "2026-05-01T00:00:00.000Z" }],
  purchase_order_items: [{ id: "poi-1", purchaseOrderId: "po-1", materialCategory: "FOAM", materialName: "FOAM-1 board", supplierSKU: "", material_code: "FOAM-1", quantity: 3, unitPriceSen: 0, totalSen: 0, receivedQty: 0, unit: "ROLL", orgId: "hookka", ...over }],
});
const reasons = async (w) => (await w.ok("GET", "/b/price-gaps")).data.unsure.map((u) => u.reason);

const foam = { material_code: "FOAM-1", po_id: "po-1" };
test("another unit than the item's own is not filled, and listed with the reason", needsSqlite, async () => {
  for (const item of [{ ...foam, po_item_id: "poi-1" }, foam, { ...foam, po_item_id: "poi-1", uom: "ROLL" }]) {
    const w = pastWorld([past(1, {}, item)], order(item.uom ? { unit: "MTR" } : {}));
    assert.deepEqual(await takePricesFromInvoice(w.db.DB, "hookka", "old-1"), []);
    assert.deepEqual(await reasons(w), ["Billed per ROLL, but the item is kept in MTR."]);
  }
});

test("the order line in the item's own unit is trusted", needsSqlite, async () => {
  const w = pastWorld([past(1, {}, { ...foam, unit_price_sen: 77 })], order({ unit: "mtr" }));
  const [took] = await takePricesFromInvoice(w.db.DB, "hookka", "old-1");
  assert.deepEqual([took.priceSen, took.unitFrom], [77, "order"]);
  assert.equal(price(w.bindings()[0]), 77);
});

test("a line with no order behind it: the unit the scanner read counts", needsSqlite, async () => {
  const w = world();
  await w.invoice({ items: [line({ materialCode: "FOAM-1", materialName: "FOAM-1 board", unitPriceSen: 23100, readUnit: "Roll" })] });
  assert.deepEqual(w.bindings(), []);
  assert.deepEqual(await reasons(w), ["Billed per ROLL, but the item is kept in MTR."]);
});

test("more than three times off every other price of the item is not filled", needsSqlite, async () => {
  const w = world({ supplier_material_bindings: [bound("b2", "sup-b", "PLY-9", 95)] });
  await w.invoice();
  assert.equal(w.bindings().length, 1);
  assert.match((await reasons(w))[0], /^RM 28\.50 is more than 3 times away .*\(RM 0\.95\): probably another unit\.$/);
});

test("a foreign invoice fills nothing; a price list in RMB is not given a ringgit price", needsSqlite, async () => {
  const w = world({ supplier_material_bindings: [bound("b1", "sup-a", "PLY-12", 0, { currency: "RMB" })] });
  await w.invoice({ currency: "CNY", fxRate: 0.65 });
  await w.invoice({ items: [line({ materialCode: "PLY-12", materialName: "PLY-12 board" })] });
  assert.deepEqual(w.bindings().map(price), [0]);
  const why = (await reasons(w)).join(" ");
  assert.match(why, /The invoice is in CNY/);
  assert.match(why, /is kept in RMB, the invoice is in RM/);
});

test("two prices on the newest date, an item switched off, an unknown code: not sure", needsSqlite, async () => {
  const w = world({ raw_materials: [material("PLY-9"), material("OLD-1", { isActive: 0 })] });
  await w.invoice({ items: [line(), line({ unitPriceSen: 2900 }), line({ materialCode: "OLD-1" }), line({ materialCode: "NOWHERE" })] });
  assert.deepEqual(w.bindings(), []);
  assert.deepEqual((await reasons(w)).sort(), [
    "The item is not on the raw material list, or is switched off.",
    "The item is not on the raw material list, or is switched off.",
    "Two prices on the same invoice date (RM 28.50, RM 29.00).",
  ]);
});

// --- the earlier invoices ----------------------------------------------------
test("the list of earlier prices writes nothing; the fill does exactly that list, once", needsSqlite, async () => {
  const w = pastWorld(
    [
      past(1),
      past(2, { status: "PAID", supplierId: "sup-b", supplierName: "Beta Trading", invoiceDate: "2026-02-01" }, { material_code: "PLY-12", unit_price_sen: 3200, line_total_sen: 32000 }),
      past(3, { status: "DRAFT" }, { material_code: "FOAM-1" }),
      past(4, { status: "CANCELLED" }, { material_code: "FOAM-1" }),
    ],
    { supplier_material_bindings: [bound("b1", "sup-a", "PLY-9", 0)] },
  );
  const { data, summary } = await w.ok("GET", "/b/price-gaps");
  assert.deepEqual(
    data.ready.map((r) => [r.supplierName, r.materialCode, r.materialName, r.priceSen, r.currency, r.unit, r.invoiceNo, r.invoiceDate, r.action]),
    [
      ["Alpha Supplies", "PLY-9", "PLY-9 board", 2850, "MYR", "PCS", "PI-2601-001", "2026-01-05", "fill"],
      ["Beta Trading", "PLY-12", "PLY-12 board", 3200, "MYR", "PCS", "PI-2601-002", "2026-02-01", "new"],
    ],
  );
  assert.deepEqual([summary.ready, summary.newRows, summary.emptyPrices, summary.notSure], [2, 1, 1, 0]);
  assert.equal(w.bindings().length, 1, "reading writes nothing");

  const one = await w.ok("POST", "/b/price-gaps/fill", { ids: [data.ready[0].id] });
  assert.deepEqual([one.data.filled, one.data.newRows], [1, 0]);
  const rest = await w.ok("POST", "/b/price-gaps/fill", {});
  assert.deepEqual([rest.data.filled, rest.data.newRows, rest.data.remaining], [1, 1, 0]);
  assert.equal((await w.ok("POST", "/b/price-gaps/fill", {})).data.filled, 0, "again changes nothing");
  assert.deepEqual(w.bindings().map(price), [2850, 3200]);
  assert.equal(w.history().length, 2);
  assert.equal(w.history()[0].changedBy, "Office Person");
  const log = w.db.all("SELECT * FROM audit_events WHERE action = 'fill-prices'");
  assert.equal(log.length, 2);
  assert.match(log.map((l) => l.afterJson).join(" "), /"filled":1,"newRows":1/);
});

test("the fill takes a list of ids only, and at most 500", needsSqlite, async () => {
  const w = world();
  assert.equal((await w.call("POST", "/b/price-gaps/fill", { ids: "all" })).status, 400);
  assert.equal((await w.call("POST", "/b/price-gaps/fill", { ids: Array.from({ length: 501 }, String) })).status, 400);
});

// --- the supplier's own code and wording --------------------------------------
test("another company's item and a person without the right", needsSqlite, async () => {
  const w = world({ raw_materials: [material("PLY-9", { id: "rm-other", orgId: "other", baseUOM: "ROLL" }), material("PLY-12")] });
  await w.invoice();
  assert.deepEqual(w.bindings(), []);
  assert.deepEqual(await reasons(w), ["The item is not on the raw material list, or is switched off."]);
  assert.equal((await learnSupplierBindings(w.db.DB, "sup-a", [{ materialCode: "PLY-9", supplierSku: "AL-9" }], { orgId: "hookka", document: "PI-X" })).created, 0);
  w.role = "WORKER";
  assert.equal((await w.call("GET", "/b/price-gaps")).status, 403);
  assert.equal((await w.call("POST", "/b/price-gaps/fill", {})).status, 403);
});

test("the supplier's code and wording are remembered from an invoice", needsSqlite, async () => {
  const w = world();
  const pi = await w.invoice({ items: [line({ supplierSku: "AL-9", supplierDescription: "9MM PLYWOOD AB" })] });
  const [b] = w.bindings();
  assert.equal(b.sku, "AL-9");
  assert.equal(b.supplierDescription, "9MM PLYWOOD AB");
  assert.equal(b.made_from, pi.piNo);
  const [log] = w.db.all("SELECT * FROM audit_events WHERE resource = 'purchase-invoices'");
  assert.match(log.afterJson, /"supplierCodesLearned":\[\{"item":"PLY-9","supplierCode":"AL-9"/, "never silently");
});

test("a goods receipt teaches the code, never a price", needsSqlite, async () => {
  const w = world(order({ unit: "MTR", unitPriceSen: 77 }));
  await w.ok("POST", "/grn", {
    poId: "po-1", receivedBy: "Store", receiveDate: "2026-05-10",
    items: [{ poItemIndex: 0, poItemId: "poi-1", materialCode: "FOAM-1", supplierSku: "AL-F1", receivedQty: 3, acceptedQty: 3, rejectedQty: 0, rejectionReason: null }],
  });
  const [b] = w.bindings();
  assert.equal(b.sku, "AL-F1");
  assert.equal(price(b), 0);
  assert.equal(w.history().length, 0);
});

test("a wrong pair is not learned", needsSqlite, async () => {
  const w = world({ supplier_material_bindings: [bound("b1", "sup-b", "PLY-12", 100, { supplierSku: "ZZ-12" })] });
  const learn = (...lines) => learnSupplierBindings(w.db.DB, "sup-a", lines, { orgId: "hookka", document: "GRN-1" });
  const nothing = { created: 0, enriched: 0, learned: [] };
  const only = ({ created, enriched, learned }) => ({ created, enriched, learned });
  assert.deepEqual(only(await learn({ materialCode: "PLY-9", supplierSku: "PLY-12" })), nothing, "the code of another item of ours");
  assert.deepEqual(only(await learn({ materialCode: "PLY-9", supplierSku: "zz 12" })), nothing, "a code already standing for another item");
  assert.deepEqual(only(await learn({ materialCode: "PLY-9", supplierSku: "Q-1" }, { materialCode: "PLY-12", supplierSku: "Q-1" })), nothing, "one code on two items");
  assert.deepEqual(only(await learn({ materialCode: "PLY-9", supplierSku: "Q-1" }, { materialCode: "PLY-12", supplierSku: "Q-1", learnable: false })), nothing, "also when one of them is a guess");
  assert.deepEqual(only(await learn({ materialCode: "PLY-9", supplierSku: "3" })), nothing, "a line number");
  assert.deepEqual(only(await learn({ materialCode: "PLY-9", supplierDescription: "PLY-12 board" })), nothing, "our own name for an item");
  assert.deepEqual(only(await learn({ materialCode: "PLY-9", supplierSku: "Q-1", learnable: false })), nothing);
  assert.deepEqual(only(await learn({ materialCode: "PLY-9", supplierSku: "ply 9", supplierDescription: "PLY-9 - some older name" })), nothing, "our own code and the name our orders print");
  assert.equal((await learn({ materialCode: "PLY-9", supplierSku: "Q-1" })).created, 1);
});

// --- what must not move --------------------------------------------------------
test("ledger, stock value and the stock take's price list are the same with and without a remembered price", needsPostgres, async () => {
  const run = async (remember) => {
    const w = world(order({ unit: "MTR", unitPriceSen: 77 }));
    if (!remember) {
      const prepare = w.db.DB.prepare;
      w.db.DB.prepare = (sql) => {
        if (/own_pi/.test(sql)) throw new Error("switched off for this comparison");
        return prepare(sql);
      };
    }
    await w.invoice({ purchaseOrderId: "po-1", items: [line({ materialCode: "FOAM-1", materialName: "FOAM-1 board", qty: 3, unitPriceSen: 80, poId: "po-1", poItemId: "poi-1" })] });
    const take = await w.ok("GET", "/acc/stock-take/purchase-prices?asOf=2026-04-30").catch(() => null);
    return {
      price: w.bindings().map(price),
      books: {
        ledger: w.db.all("SELECT accountCode, debitSen, creditSen FROM ledger_journal_entries ORDER BY accountCode, legNo"),
        stock: w.db.all("SELECT rmId, originalQty, remainingQty, unitCostSen FROM rm_batches ORDER BY rmId"),
        cost: w.db.all("SELECT type, qty, unitCostSen, totalCostSen FROM cost_ledger ORDER BY type"),
        priceList: take?.data?.priceList,
      },
    };
  };
  const [without, withIt] = [await run(false), await run(true)];
  assert.deepEqual([without.price, withIt.price], [[], [80]]);
  assert.ok(without.books.ledger.length > 0 && without.books.stock.length === 1, "the invoice was posted and stocked");
  assert.deepEqual(withIt.books.priceList, {}, "a price from an invoice is no price list");
  assert.deepEqual(withIt.books, without.books);
});

test("a purchase order keeps the price a person typed on it", needsSqlite, async () => {
  const w = world();
  await w.invoice();
  const po = (await w.ok("POST", "/po", { supplierId: "sup-a", supplierName: "Alpha Supplies", items: [{ materialCode: "PLY-9", materialName: "PLY-9 board", materialCategory: "PLYWOOD", supplierSKU: "", quantity: 5, unitPriceSen: 2600, unit: "PCS" }] })).data;
  assert.equal(Number(po.items[0].unitPriceSen), 2600);
  assert.equal(price(w.bindings()[0]), 2850);
});
