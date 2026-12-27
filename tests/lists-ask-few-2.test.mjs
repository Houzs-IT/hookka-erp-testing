// Windows and small panels stopped downloading whole lists to show part of
// them. These hold the two promises: the shorter answer has the same documents
// with the same figures (no cut), and each screen asks for it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { doApp, needsSqlite } from "./_do-cycle-db.mjs";
import { sqliteD1 } from "./_sqlite-d1.mjs";

const { default: invoices } = await import("../src/api/routes/invoices.ts");
const { default: purchaseOrders } = await import("../src/api/routes/purchase-orders.ts");

async function get(db, route, query) {
  const root = new Hono();
  root.use("*", async (c, next) => {
    c.set("DB", db); c.set("orgId", "hookka"); c.set("userId", "u1"); c.set("userRole", "SUPER_ADMIN");
    await next();
  });
  root.route("/", route);
  const res = await root.request(query, {}, {});
  const text = await res.text();
  assert.equal(res.status, 200, text);
  const body = JSON.parse(text);
  return body;
}

const inv = (n, customer, status, extra = {}) => ({
  id: `inv${n}`, invoiceNo: `INV-${n}`, customerId: customer, customerName: `Customer ${customer}`, status,
  totalSen: 1000 * n, paidAmount: status === "PAID" ? 1000 * n : 0, invoiceDate: `2026-01-0${n}`,
  created_at: `2026-01-0${n}T00:00:00.000Z`, updated_at: "2026-01-09T00:00:00.000Z", ...extra,
});
const invoiceApp = () =>
  doApp({ invoices: [inv(1, "c1", "PAID"), inv(2, "c1", "SENT"), inv(3, "c2", "CANCELLED"), inv(4, "c2", "SENT"), inv(5, "c1", "SENT")] });

// What the Credit Note and Debit Note windows read off an invoice.
const NOTE_FIELDS = ["id", "invoiceNo", "customerId", "customerName", "status", "totalSen", "paidAmount", "invoiceDate"];

test("the note windows get every invoice, in order, with only what they read", needsSqlite, async () => {
  const a = invoiceApp();
  const full = (await get(a.DB, invoices, "/")).data;
  const short = (await get(a.DB, invoices, "/?fields=note-pick")).data;
  assert.equal(full.length, 5);
  assert.deepEqual(short, full.map((r) => Object.fromEntries(NOTE_FIELDS.map((k) => [k, r[k]]))));
  // The reply without the parameter is still the whole row.
  assert.ok("preOpening" in full[0] && "dueDate" in full[0] && "items" in full[0]);
  // A filter still applies.
  assert.deepEqual((await get(a.DB, invoices, "/?fields=note-pick&customerId=c2")).data.map((r) => r.invoiceNo), ["INV-4", "INV-3"]);
});

test("one customer's list is what the payment form used to pick out of the whole list", needsSqlite, async () => {
  const a = invoiceApp();
  const full = (await get(a.DB, invoices, "/")).data;
  const own = (await get(a.DB, invoices, "/?customerId=c1")).data;
  assert.deepEqual(own, full.filter((r) => r.customerId === "c1"));
});

const PO_DDL = `
CREATE TABLE purchase_orders (id TEXT PRIMARY KEY, orgId TEXT, poNo TEXT, supplierId TEXT, supplierName TEXT,
  subtotalSen INTEGER, totalSen INTEGER, status TEXT, orderDate TEXT, expectedDate TEXT, receivedDate TEXT,
  notes TEXT, lastEmailedAt TEXT, purchaseOrgCode TEXT, created_at TEXT, updatedAt TEXT);
CREATE TABLE purchase_order_items (id TEXT, purchaseOrderId TEXT, materialCategory TEXT, materialCode TEXT, materialName TEXT,
  supplierSKU TEXT, quantity REAL, unitPriceSen INTEGER, totalSen INTEGER, receivedQty REAL, invoicedQty REAL, unit TEXT, lineNo INTEGER, line_no INTEGER, material_code TEXT);
CREATE TABLE supplier_material_bindings (id TEXT, supplierId TEXT, materialCode TEXT, supplierSku TEXT, unitPrice INTEGER);
CREATE TABLE grns (id TEXT, grnNumber TEXT, poId TEXT, receiveDate TEXT, status TEXT);
CREATE TABLE grn_items (id TEXT, grnId TEXT, po_id TEXT, poItemIndex INTEGER, qtyReceived REAL, qtyAccepted REAL);
`;
const po = (n, status) => ({
  id: `po${n}`, orgId: "hookka", poNo: `PO-${n}`, supplierId: "s1", supplierName: "Supplier One", totalSen: 500 * n,
  subtotalSen: 500 * n, status, orderDate: `2026-02-0${n}`, expectedDate: `2026-03-0${n}`, created_at: `2026-02-0${n}T00:00:00.000Z`,
});
// What the PO pickers and purchasing panels read off a PO.
const HEAD_FIELDS = ["id", "poNo", "supplierId", "supplierName", "status", "orderDate", "expectedDate", "totalSen"];

test("the PO headers list every order the full list has, with the same figures", needsSqlite, async () => {
  const { DB } = sqliteD1(PO_DDL, {
    purchase_orders: [po(1, "CONFIRMED"), po(2, "DRAFT"), po(3, "CLOSED")],
    purchase_order_items: [{ id: "l1", purchaseOrderId: "po1", materialName: "Foam", quantity: 2, unitPriceSen: 100 }],
  });
  const head = (r) => Object.fromEntries(HEAD_FIELDS.map((k) => [k, r[k]]));
  const full = (await get(DB, purchaseOrders, "/")).data;
  const stats = (await get(DB, purchaseOrders, "/stats")).data;
  assert.equal(full.length, 3);
  assert.deepEqual(stats.map(head), full.map(head));
});

const src = (p) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");

test("each screen asks for the shorter list, and a closed window asks for nothing", () => {
  const payments = src("src/pages/invoices/payments.tsx");
  assert.doesNotMatch(payments, />\("\/api\/invoices"\)/);
  assert.match(payments, /selectedCustomerId \? `\/api\/invoices\?customerId=\$\{encodeURIComponent\(selectedCustomerId\)\}` : null/);
  // A failed read must not read as "this customer owes nothing".
  assert.match(payments, /invoicesFailure \? "Couldn't load this customer's invoices\./);
  for (const p of ["src/pages/invoices/credit-notes.tsx", "src/pages/invoices/debit-notes.tsx"]) {
    assert.match(src(p), /showCreateModal \? "\/api\/invoices\?fields=note-pick" : null/, p);
  }
  const from = src("src/components/from-source-modal.tsx");
  assert.match(from, /open \? "\/api\/purchase-orders\/stats" : null/);
  assert.match(from, /open \? "\/api\/grn" : null/);
  assert.match(src("src/components/convert-to-pi-modal.tsx"), /open \? "\/api\/grn" : null/);
  for (const p of [
    "src/pages/dashboards/PurchasingPanel.tsx",
    "src/pages/m/screens/dashboard/HomeOpsA.tsx",
    "src/pages/m/screens/dashboard/HomeOpsC.tsx",
  ]) {
    assert.match(src(p), /"\/api\/purchase-orders\/stats" : null/, p);
  }
});
