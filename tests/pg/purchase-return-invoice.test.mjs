// A purchase return raised from an invoice, through the real routes on a real Postgres: goods leave once, whatever is
// done to the invoice's lines, and the supplier's debit note lands on what we owe and in the ledger. Invented data only.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { wholeApp, SQL_ERROR } from "./_app.mjs";

const { db, call } = wholeApp();
let grnItemId, piId;

const ok = async (method, path, body) => {
  const res = await call(method, path, body);
  assert.ok(res.status < 300 && res.body?.success !== false, `${method} ${path}: ${res.status} ${JSON.stringify(res.body)} ${res.errors.join(" | ")}`);
  assert.doesNotMatch(res.errors.join("\n"), SQL_ERROR);
  return res.body.data;
};
const one = (sql) => db.raw.prepare(sql).get();
const invoiceLines = () => [{ materialCode: "FOAM-1", materialName: "Foam", qty: 10, unitPriceSen: 1000, lineType: "STOCKED", grnItemId }];
const returnAll = async () => {
  const source = await ok("GET", `/api/purchase-returns/source/pi/${piId}`);
  return call("POST", "/api/purchase-returns", { purchaseInvoiceId: piId, items: source.items });
};

before(async () => {
  db.raw.exec(`
    INSERT INTO suppliers (id, code, name, status, org_id) VALUES ('s1', 'S1', 'Foam Co', 'ACTIVE', 'hookka');
    INSERT INTO raw_materials (id, item_code, description, base_uom, balance_qty, org_id) VALUES ('rm1', 'FOAM-1', 'Foam', 'PCS', 200, 'hookka');
    INSERT INTO grns (id, grn_number, supplier_id, supplier_name, receive_date, status) VALUES ('grn-1', 'GRN-TEST-1', 's1', 'Foam Co', '2026-12-01', 'POSTED');
    INSERT INTO grn_items (grn_id, material_code, material_name, ordered_qty, received_qty, accepted_qty, unit_price) VALUES ('grn-1', 'FOAM-1', 'Foam', 10, 10, 10, 1000);`);
  grnItemId = String(one("SELECT id FROM grn_items WHERE grn_id = 'grn-1'").id);
  const pi = await ok("POST", "/api/purchase-invoices", { grnId: "grn-1", supplierId: "s1", supplierName: "Foam Co", invoiceDate: "2026-12-02", items: invoiceLines() });
  piId = pi.id;
  await ok("PUT", `/api/purchase-invoices/${piId}`, { status: "CONFIRMED" });
});
after(() => db.raw.close?.());

test("goods billed in full go back from their invoice, once, even after the invoice lines are edited", async () => {
  const first = await returnAll();
  assert.equal(first.status, 200, JSON.stringify(first.body));
  await ok("PUT", `/api/purchase-invoices/${piId}`, { items: invoiceLines() });
  const again = await returnAll();
  assert.equal(again.status, 409, JSON.stringify(again.body));
  assert.match(again.body.error, /exceed what was received \(10, already returned 10\)/);

  const id = first.body.data.id;
  await ok("POST", `/api/purchase-returns/${id}/confirm`);
  assert.equal(Number(one("SELECT balance_qty AS q FROM raw_materials WHERE id = 'rm1'").q), 190);
});

test("the debit note takes the amount off what the supplier is owed and posts two balanced legs", async () => {
  const owed = () => Number(one("SELECT outstanding_sen AS n FROM suppliers WHERE id = 's1'").n);
  const before = owed();
  const id = one("SELECT id FROM purchase_returns").id;
  const note = await ok("POST", `/api/purchase-returns/${id}/issue-dn`);
  assert.equal(note.amountSen, 10000);
  assert.equal(owed(), before - 10000);
  const legs = db.raw.prepare(`SELECT account_code AS code, debit_sen AS dr, credit_sen AS cr FROM ledger_journal_entries WHERE source_type = 'purchase_return' AND source_id = '${id}' ORDER BY leg_no`).all();
  const invoice = db.raw.prepare(`SELECT account_code AS code, debit_sen AS dr, credit_sen AS cr FROM ledger_journal_entries WHERE source_type = 'purchase_invoice' AND source_id = '${piId}' AND (hidden IS NULL OR hidden = 0)`).all();
  assert.equal(legs.length, 2);
  assert.equal(Number(legs[0].dr), 10000);
  assert.equal(Number(legs[1].cr), 10000);
  assert.equal(legs[0].code, invoice.find((l) => Number(l.cr) > 0).code);
  assert.equal(legs[1].code, invoice.find((l) => Number(l.dr) > 0).code);
  const debitNote = one(`SELECT supplier_id AS s, supplier_name AS n, purchase_invoice_id AS pi, amount_sen AS a FROM supplier_debit_notes WHERE purchase_return_id = '${id}'`);
  assert.deepEqual([debitNote.s, debitNote.n, debitNote.pi, Number(debitNote.a)], ["s1", "Foam Co", piId, 10000]);
  assert.equal((await call("POST", `/api/purchase-returns/${id}/issue-dn`)).status, 409);
});
