// ---------------------------------------------------------------------------
// The same supplier delivery order number on a second goods receipt (owner
// 2026-12-27): warn, do not lock. Through the real /api/grn routes.
// Invented data only.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { sqliteD1, needsSqlite } from "./_sqlite-d1.mjs";

const { default: grnApp } = await import("../src/api/routes/grn.ts");
const { supplierDoKey, supplierDoWarningOf } = await import("../src/lib/supplier-doc-no.ts");
const intake = await import("../src/api/lib/mcp-doc-intake.ts");

const DDL = `
CREATE TABLE grns (id TEXT PRIMARY KEY, grnNumber TEXT, poId TEXT, poNumber TEXT,
  supplierId TEXT, supplierName TEXT, receiveDate TEXT, receivedBy TEXT,
  totalAmount INTEGER, qcStatus TEXT, status TEXT, notes TEXT, arrival_state TEXT,
  shipping_method TEXT, carrier_name TEXT, tracking_number TEXT, container_number TEXT,
  expected_arrival TEXT, shipped_date TEXT, actual_arrival TEXT, customs_status TEXT,
  customs_clearance_date TEXT, shipping_cost_sen INTEGER, customs_duty_sen INTEGER,
  exchange_rate REAL, currency TEXT, landed_cost_sen INTEGER, supplier_do_no TEXT,
  posted_at TEXT, purchase_org_code TEXT, cancelled_at TEXT, cancelled_reason TEXT);
CREATE TABLE grn_items (id INTEGER PRIMARY KEY AUTOINCREMENT, grnId TEXT,
  poItemIndex INTEGER, po_id TEXT, po_item_id TEXT, materialCode TEXT,
  materialName TEXT, orderedQty REAL, receivedQty REAL, acceptedQty REAL,
  rejectedQty REAL, rejectionReason TEXT, unitPrice REAL, invoiced_qty REAL DEFAULT 0);
CREATE TABLE purchase_orders (id TEXT PRIMARY KEY, poNo TEXT, supplierId TEXT,
  supplierName TEXT, purchase_org_code TEXT, status TEXT);
CREATE TABLE purchase_order_items (id TEXT PRIMARY KEY, purchaseOrderId TEXT,
  line_no INTEGER, materialName TEXT, material_code TEXT, supplierSKU TEXT,
  quantity REAL, unitPriceSen INTEGER, unit TEXT, receivedQty REAL NOT NULL DEFAULT 0);
CREATE TABLE suppliers (id TEXT PRIMARY KEY, purchaseOrgCode TEXT);
`;

const receipt = (id, grnNumber, supplierId, supplierDoNo, status = "POSTED") => ({
  id, grnNumber, supplierId, supplierName: "Test Supplier", supplier_do_no: supplierDoNo,
  status, receiveDate: "2026-12-12", totalAmount: 0, arrival_state: "ARRIVED", purchase_org_code: "HOOKKA",
});

function world(receipts = [receipt("g1", "GRN-TEST-001", "sup-1", "DO 77a")]) {
  const d1 = sqliteD1(DDL, {
    grns: receipts,
    purchase_orders: [{ id: "po-1", poNo: "PO-TEST-1", supplierId: "sup-1", supplierName: "Test Supplier", status: "CONFIRMED" }],
    purchase_order_items: [{ id: "poi-1", purchaseOrderId: "po-1", line_no: 1, materialName: "Foam", material_code: "RM-1", supplierSKU: "", quantity: 100, unitPriceSen: 100, receivedQty: 0 }],
  });
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", d1.DB);
    c.set("userRole", "SUPER_ADMIN");
    c.set("userId", "test-user");
    c.set("orgId", "org-test");
    await next();
  });
  app.route("/", grnApp);
  const kept = new Map();
  const SESSION_CACHE = {
    get: async (k) => (kept.has(k) ? JSON.parse(kept.get(k)) : null),
    put: async (k, v) => void kept.set(k, v),
    delete: async (k) => void kept.delete(k),
  };
  const send = async (path, method, body, key) => {
    const headers = { "content-type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) };
    const res = await app.request(path, method === "GET" ? {} : { method, headers, body: JSON.stringify(body) }, key ? { SESSION_CACHE } : {});
    return { status: res.status, body: await res.json() };
  };
  const rows = async () =>
    (await d1.DB.prepare("SELECT id, supplier_do_no FROM grns ORDER BY id").all()).results
      .map((r) => ({ id: r.id, supplier_do_no: r.supplierDoNo ?? r.supplier_do_no }));
  return { send, rows };
}

const manual = (extra) => ({
  supplierId: "sup-1", supplierName: "Test Supplier", status: "DRAFT",
  items: [{ materialName: "Foam", materialCode: "RM-1", receivedQty: 1, acceptedQty: 1, rejectedQty: 0, unitPriceSen: 100 }],
  ...extra,
});
const poBody = (extra) => ({ poId: "po-1", status: "DRAFT", items: [{ poItemIndex: 0, poItemId: "poi-1", receivedQty: 1, acceptedQty: 1, rejectedQty: 0 }], ...extra });

test("capitals, spaces and leading or trailing marks do not count", () => {
  assert.equal(supplierDoKey(" #do-77 a. "), supplierDoKey("DO-77A"));
  assert.notEqual(supplierDoKey("DO-77"), supplierDoKey("DO77"), "a mark inside the number is part of it");
  assert.equal(supplierDoKey(" - "), "");
});

for (const spelling of ["supplier_do_no", "supplierDoNo"]) {
  test(`${spelling}: the first try is warned and saves nothing`, needsSqlite, async () => {
    const w = world();
    const r = await w.send("/", "POST", manual({ [spelling]: " do77A. " }));
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.deepEqual(r.body.duplicates, [{ grnNumber: "GRN-TEST-001", receiveDate: "2026-12-12", status: "POSTED" }]);
    assert.match(supplierDoWarningOf(r.body), /GRN-TEST-001 \(12\/12\/2026, posted\) for this supplier/);
    assert.match(r.body.error, /nothing was saved.*refresh the page.*Receive anyway/i, "an old tab can act on it");
    assert.equal((await w.rows()).length, 1);
  });

  test(`${spelling}: Receive anyway saves it, with the number`, needsSqlite, async () => {
    const w = world();
    const r = await w.send("/", "POST", manual({ [spelling]: "DO 77a", receiveAnyway: true }));
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.data.supplier_do_no, "DO 77a");
    assert.equal((await w.rows()).length, 2);
  });
}

test("Receive anyway whose answer was lost: the next try is asked again, then repeats that save", needsSqlite, async () => {
  const w = world();
  const body = manual({ supplier_do_no: "DO 77a" });
  assert.equal((await w.send("/", "POST", body, "first-1")).status, 409);
  const lost = await w.send("/", "POST", { ...body, receiveAnyway: true }, "anyway-1");
  assert.equal(lost.status, 201, JSON.stringify(lost.body));
  const again = await w.send("/", "POST", body, "first-2");
  assert.equal(again.status, 409);
  assert.equal(again.body.duplicates.length, 2, "the receipt just made is named");
  const repeat = await w.send("/", "POST", { ...body, receiveAnyway: true }, "anyway-1");
  assert.equal(repeat.body.data.id, lost.body.data.id);
  assert.equal((await w.rows()).length, 2, "no third receipt");
});

test("a receipt against a purchase order is judged on the order's supplier", needsSqlite, async () => {
  const w = world();
  const r = await w.send("/", "POST", poBody({ supplier_do_no: "do77a" }));
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal((await w.rows()).length, 1);
});

test("another supplier, a cancelled receipt and a receipt without a number are not warned", needsSqlite, async () => {
  const w = world([receipt("g1", "GRN-TEST-001", "sup-2", "DO-77A"), receipt("g2", "GRN-TEST-002", "sup-1", "DO-77A", "CANCELLED"), receipt("g3", "GRN-TEST-003", "sup-1", null)]);
  assert.equal((await w.send("/", "POST", manual({ supplier_do_no: "DO-77A" }))).status, 201);
  assert.equal((await w.send("/", "POST", manual({}))).status, 201);
  assert.equal((await w.send("/", "POST", manual({ supplier_do_no: "  " }))).status, 201);
});

test("changing the number of a receipt is warned; its own number is not", needsSqlite, async () => {
  const w = world([receipt("g1", "GRN-TEST-001", "sup-1", "DO-1"), receipt("g2", "GRN-TEST-002", "sup-1", "DO-2", "DRAFT")]);
  assert.equal((await w.send("/g2", "PUT", { supplier_do_no: "do-2." })).status, 200, "it does not find itself");
  for (const spelling of ["supplier_do_no", "supplierDoNo"]) {
    const r = await w.send("/g2", "PUT", { [spelling]: "do-1" });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.match(r.body.error, /GRN-TEST-001.*Save anyway/);
  }
  assert.equal((await w.rows())[1].supplier_do_no, "do-2.");
  assert.equal((await w.send("/g2", "PUT", { supplier_do_no: "DO-1", receiveAnyway: true })).status, 200);
  assert.equal((await w.rows())[1].supplier_do_no, "DO-1");
  // Both now carry DO-1: an unrelated edit, or the same number sent again, is not re-judged.
  assert.equal((await w.send("/g2", "PUT", { notes: "checked" })).status, 200);
  assert.equal((await w.send("/g2", "PUT", { supplier_do_no: "DO-1" })).status, 200);
});

test("the AI connector's draft says so in its summary and the yes receives it anyway", needsSqlite, async () => {
  const w = world();
  const read = async (path, query) => {
    if (path === "/api/suppliers") return { status: 200, body: { data: [{ id: "sup-1", code: "S1", name: "Test Supplier" }] } };
    if (path === "/api/raw-materials") return { status: 200, body: { data: [{ code: "RM-1", name: "Foam" }] } };
    if (path === "/api/grn/supplier-do-check") {
      return w.send(`/supplier-do-check?${new URLSearchParams(query)}`, "GET");
    }
    return { status: 404, body: {} };
  };
  const args = { kind: "supplier_do", party: "Test Supplier", document_no: "do77A", lines: [{ code: "RM-1", qty: 1 }] };
  const built = await intake.buildFromDocument({ read }, args);
  assert.equal(built.ok, true, built.error);
  assert.match(built.payload.title, /WARNING: Supplier DO "do77A" is already on GRN-TEST-001/);
  assert.deepEqual(built.warnings, [], "said once: the summary already carries the title");
  const body = built.payload.requests[0].body;
  assert.equal(body.receiveAnyway, true);
  assert.equal((await w.send("/", "POST", body)).status, 201);
  assert.equal((await w.rows()).find((r) => r.id !== "g1").supplier_do_no, "do77A", "the connector's spelling is stored too");

  const fresh = await intake.buildFromDocument({ read }, { ...args, document_no: "DO-NEW" });
  assert.equal(fresh.payload.requests[0].body.receiveAnyway, undefined);
  assert.doesNotMatch(fresh.payload.title, /WARNING/);
});
