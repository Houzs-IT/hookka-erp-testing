// Suppliers, orders, receipts, invoices and returns for the purchase invoice tests, through the real routes. Every
// case makes its own supplier and goods. Invented data only.
import assert from "node:assert/strict";
import { SQL_ERROR } from "./_app.mjs";

export function purchasing({ db, call }) {
  const one = (sql) => db.raw.prepare(sql).get();
  const all = (sql) => db.raw.prepare(sql).all();
  const ok = async (method, path, body) => {
    const res = await call(method, path, body);
    assert.ok(res.status < 300 && res.body?.success !== false, `${method} ${path}: ${res.status} ${JSON.stringify(res.body)} ${res.errors.join(" | ")}`);
    assert.doesNotMatch(res.errors.join("\n"), SQL_ERROR);
    return res.body.data;
  };
  const refused = async (method, path, body, words) => {
    const res = await call(method, path, body);
    assert.equal(res.status, 409, `${method} ${path}: ${res.status} ${JSON.stringify(res.body)} ${res.errors.join(" | ")}`);
    assert.match(res.body.error, words);
  };

  let n = 0;
  function supplier() {
    const k = ++n;
    db.raw.exec(`
      INSERT INTO suppliers (id, code, name, status, org_id) VALUES ('s${k}', 'S${k}', 'Foam Co ${k}', 'ACTIVE', 'hookka');
      INSERT INTO raw_materials (id, item_code, description, base_uom, balance_qty, org_id) VALUES ('rm${k}', 'FOAM-${k}', 'Foam ${k}', 'PCS', 0, 'hookka');`);
    return { k, sup: `s${k}`, code: `FOAM-${k}` };
  }
  /** A confirmed purchase order for `qty`, nothing received yet. */
  function ordered(qty = 10) {
    const s = supplier();
    db.raw.exec(`
      INSERT INTO purchase_orders (id, po_no, supplier_id, supplier_name, status, order_date, org_id) VALUES ('po${s.k}', 'PO-TEST-${s.k}', '${s.sup}', 'Foam Co ${s.k}', 'CONFIRMED', '2026-12-01', 'hookka');
      INSERT INTO purchase_order_items (id, purchase_order_id, material_code, material_name, quantity, unit_price_sen, total_sen, received_qty) VALUES ('poi${s.k}', 'po${s.k}', '${s.code}', 'Foam ${s.k}', ${qty}, 1000, ${qty * 1000}, 0);`);
    return { ...s, qty, po: `po${s.k}`, poItem: `poi${s.k}` };
  }
  /** Receives `qty` against the order through the goods receipt screen; its receipt line id comes back. */
  async function receive(s, qty) {
    const grn = await ok("POST", "/api/grn", {
      poId: s.po, supplierId: s.sup, supplierName: `Foam Co ${s.k}`, receiveDate: "2026-12-02", arrival_state: "ARRIVED",
      items: [{ poItemIndex: 0, poItemId: s.poItem, materialCode: s.code, materialName: `Foam ${s.k}`, orderedQty: s.qty, receivedQty: qty, acceptedQty: qty, rejectedQty: 0, unitPrice: 1000 }],
    });
    return { grn: grn.id, line: String(one(`SELECT id FROM grn_items WHERE grn_id = '${grn.id}'`).id) };
  }
  /** A receipt of `qty` without an order. */
  function received(qty = 10) {
    const s = supplier();
    db.raw.exec(`
      INSERT INTO grns (id, grn_number, supplier_id, supplier_name, receive_date, status) VALUES ('grn-${s.k}', 'GRN-TEST-${s.k}', '${s.sup}', 'Foam Co ${s.k}', '2026-12-01', 'POSTED');
      INSERT INTO grn_items (grn_id, material_code, material_name, ordered_qty, received_qty, accepted_qty, unit_price) VALUES ('grn-${s.k}', '${s.code}', 'Foam ${s.k}', ${qty}, ${qty}, ${qty}, 1000);
      UPDATE raw_materials SET balance_qty = ${qty} WHERE id = 'rm${s.k}';`);
    return { ...s, qty, grn: `grn-${s.k}`, line: String(one(`SELECT id FROM grn_items WHERE grn_id = 'grn-${s.k}'`).id) };
  }

  const line = (s, qty = s.qty, over = {}) => ({
    materialCode: s.code, materialName: `Foam ${s.k}`, qty, unitPriceSen: 1000, lineType: "STOCKED",
    ...(s.po ? { poId: s.po, poItemId: s.poItem } : { grnItemId: s.line }), ...over,
  });
  const invoice = (s, items = [line(s)]) => ({
    ...(s.po ? { purchaseOrderId: s.po } : { grnId: s.grn }), supplierId: s.sup, supplierName: `Foam Co ${s.k}`, invoiceDate: "2026-12-03", items,
  });
  const draft = (s, items) => ok("POST", "/api/purchase-invoices", invoice(s, items));
  const confirm = (pi) => ok("PUT", `/api/purchase-invoices/${pi.id}`, { status: "CONFIRMED" });
  const bill = async (s, items) => {
    const pi = await draft(s, items);
    await confirm(pi);
    return pi;
  };
  const cancel = (pi) => ok("POST", `/api/purchase-invoices/${pi.id}/void`);
  /** What a return of `qty` from the invoice's lines sends. */
  const fromInvoice = async (pi, qty) => {
    let left = qty;
    const items = [];
    for (const it of (await ok("GET", `/api/purchase-returns/source/pi/${pi.id}`)).items) {
      const quantity = Math.min(left, Number(it.quantity));
      if (quantity > 0) items.push({ ...it, quantity });
      left -= quantity;
    }
    return { purchaseInvoiceId: pi.id, items };
  };
  const offReceipt = (s, r, qty) => ({ grnId: r.grn, items: [{ materialCode: s.code, materialName: `Foam ${s.k}`, grnItemId: r.line, quantity: qty, unitCostSen: 1000 }] });
  /** Saves the return and takes its goods out of stock. */
  const sendBack = async (body) => {
    const { id } = await ok("POST", "/api/purchase-returns", body);
    await ok("POST", `/api/purchase-returns/${id}/confirm`);
    return id;
  };
  const note = (id) => ok("POST", `/api/purchase-returns/${id}/issue-dn`);

  const stock = (s) => Number(one(`SELECT balance_qty AS q FROM raw_materials WHERE id = 'rm${s.k}'`).q);
  /** The invoice's lines as [quantity, receipt line or null], money added up. */
  const linesOf = (pi) => all(`SELECT qty, grn_item_id AS line, line_total_sen AS sen FROM purchase_invoice_items WHERE pi_id = '${pi.id}' ORDER BY qty DESC, grn_item_id`)
    .map((r) => ({ qty: Number(r.qty), line: r.line, sen: Number(r.sen) }));
  const billedOn = (id) => Number(one(`SELECT COALESCE(invoiced_qty, 0) AS q FROM grn_items WHERE id = ${id}`).q);
  const ledger = (s) => Number(one(`SELECT COALESCE(SUM(credit_sen) - SUM(debit_sen), 0) AS sen FROM ledger_journal_entries
    WHERE account_code = '400-0000' AND COALESCE(hidden, 0) = 0 AND split_part(source_id, ':', 1) IN
      (SELECT id FROM purchase_invoices WHERE supplier_id = '${s.sup}' UNION SELECT id FROM purchase_returns WHERE supplier_id = '${s.sup}')`).sen);
  return { one, all, ok, refused, call, ordered, receive, received, line, invoice, draft, confirm, bill, cancel, fromInvoice, offReceipt, sendBack, note, stock, linesOf, billedOn, ledger };
}
