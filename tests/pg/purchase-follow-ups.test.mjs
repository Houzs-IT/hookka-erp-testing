// What the office is told when an invoice, a draft or a return stands in the way, and stock after a change between
// rolls and metres. Through the real routes on a real Postgres. Invented data only.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { wholeApp } from "./_app.mjs";
import { purchasing } from "./_purchase.mjs";

const app = wholeApp();
after(() => app.db.raw.close?.());
const P = purchasing(app);
const { one, ok, refused, call, ordered, received, line, invoice, draft, bill, fromInvoice, offReceipt, stock } = P;
const url = (pi) => `/api/purchase-invoices/${pi.id}`;
const asScreen = async (pi, over = {}) => (await ok("GET", url(pi))).items.map((it) => ({ ...it, ...over }));
const exec = (sql) => app.db.raw.exec(sql);
exec(`INSERT INTO chart_of_accounts (code, name, type, special_account_type) VALUES ('310-9999', 'Test bank account', 'ASSET', 'SBK') ON CONFLICT DO NOTHING`);

/** A second confirmed invoice for goods already billed, as one could be saved before BUG-2026-12-30-075907. */
function billedTwice(a) {
  const id = `${a.id}-old`;
  exec(`INSERT INTO purchase_invoices SELECT (jsonb_populate_record(p, '{"id":"${id}","pi_no":"${a.piNo}-OLD","grn_id":null}'::jsonb)).* FROM purchase_invoices p WHERE id = '${a.id}'`);
  exec(`INSERT INTO purchase_invoice_items SELECT (jsonb_populate_record(i, '{"id":"${id}-l","pi_id":"${id}","grn_item_id":null}'::jsonb)).* FROM purchase_invoice_items i WHERE pi_id = '${a.id}' LIMIT 1`);
  return { id, piNo: `${a.piNo}-OLD` };
}

test("an older invoice that cannot be edited says to void it and bill again", async () => {
  const s = ordered();
  const first = await bill(s, [line(s)]);
  const old = billedTwice(first);
  await refused("PUT", url(old), { items: await asScreen(old, { unitPriceSen: 1100 }) },
    new RegExp(`This invoice bills more than.*also billed on ${first.piNo}.*Void this invoice, then bill the order again`));
  await P.cancel(old);
});

test("where some quantity is still allowed, it offers lowering the line first, and that saves", async () => {
  const s = ordered();
  const pi = await bill(s, [line(s)]);
  exec(`UPDATE purchase_order_items SET quantity = 8, received_qty = 8 WHERE id = '${s.poItem}'`);
  await refused("PUT", url(pi), { items: await asScreen(pi, { unitPriceSen: 1100 }) },
    /This invoice bills more than.*nothing was saved\. Lower "FOAM-\d+" to 8 on this invoice and save again\. If the whole bill is wrong, void/);
  await ok("PUT", url(pi), { items: await asScreen(pi, { qty: 8 }) });
});

test("a line billed in another unit that now covers too much is told to lower what it covers", async () => {
  const s = rolls("MTR");
  const pi = await bill(s, [line(s, 100, { uom: "MTR", poQty: 2 })]);
  exec(`UPDATE purchase_order_items SET quantity = 1, received_qty = 1 WHERE id = '${s.poItem}'`);
  await refused("PUT", url(pi), { items: await asScreen(pi, { unitPriceSen: 1100 }) },
    /Lower the quantity "FOAM-\d+" covers on the order to 1 and save again/);
  await ok("PUT", url(pi), { items: await asScreen(pi, { poQty: 1 }) });
});

test("typing too big a share on a healthy invoice billed in another unit gets the ordinary limit message", async () => {
  for (const stockUnit of ["MTR", "ROLL"]) {
    const s = rolls(stockUnit);
    const pi = await bill(s, [line(s, 100, { uom: "MTR", poQty: 2 })]);
    await ok("PUT", url(pi), { items: await asScreen(pi, { unitPriceSen: 1100 }) });
    const res = await call("PUT", url(pi), { items: await asScreen(pi, { poQty: 5 }) });
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.doesNotMatch(res.body.error, /[Vv]oid|cannot be edited/);
    assert.match(res.body.error, new RegExp(s.code));
  }
});

test("with a debit note on it, voiding is not offered: lower the line or ask finance", async () => {
  const s = ordered();
  const pi = await bill(s, [line(s)]);
  await P.note(await P.sendBack(await P.fromInvoice(pi, 2)));
  exec(`UPDATE purchase_order_items SET quantity = 5, received_qty = 5 WHERE id = '${s.poItem}'`);
  const res = await call("PUT", url(pi), { items: await asScreen(pi, { unitPriceSen: 1100 }) });
  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.match(res.body.error, /Lower "FOAM-\d+" to 7 on this invoice.*A debit note was issued from this invoice \(.*cannot be voided.*ask finance/);
  assert.doesNotMatch(res.body.error, /void this invoice/i);
});

test("an older invoice that bills more than its receipt still holds is told how far to lower it", async () => {
  const s = received();
  const pi = await bill(s);
  // Two went back off the receipt without an invoice, as could be recorded before the limits.
  const other = received();
  const { id } = await ok("POST", "/api/purchase-returns", offReceipt(other, { grn: other.grn, line: other.line }, 2));
  exec(`UPDATE purchase_return_items SET grn_item_id = '${s.line}' WHERE purchase_return_id = '${id}'`);
  const res = await call("PUT", url(pi), { items: await asScreen(pi, { unitPriceSen: 1100 }) });
  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.match(res.body.error, /goods receipt \("Foam \d+"\).*Lower "Foam \d+" to \d+ on this invoice and save again/);
});

test("the goods receipt message names the line that is at fault, not the first one", async () => {
  const s = received();
  exec(`INSERT INTO grn_items (grn_id, material_code, material_name, ordered_qty, received_qty, accepted_qty, unit_price) VALUES ('${s.grn}', 'SECOND-${s.k}', 'Second item', 5, 5, 5, 1000)`);
  const second = String(one(`SELECT id FROM grn_items WHERE material_code = 'SECOND-${s.k}'`).id);
  const pi = await bill(s, [line(s), line(s, 5, { materialCode: `SECOND-${s.k}`, materialName: "Second item", grnItemId: second })]);
  exec(`DELETE FROM grn_items WHERE id = ${second}`);
  const res = await call("PUT", url(pi), { items: await asScreen(pi, { unitPriceSen: 1100 }) });
  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.match(res.body.error, /goods receipt \("Second item"\).*Void this invoice/);
});

test("an older invoice whose goods receipt line is gone says the same, without an internal number", async () => {
  const s = received();
  const pi = await bill(s);
  exec(`DELETE FROM grn_items WHERE id = ${s.line}`);
  const res = await call("PUT", url(pi), { items: await asScreen(pi, { unitPriceSen: 1100 }) });
  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.match(res.body.error, /Void this invoice, then bill the order again/);
  assert.doesNotMatch(res.body.error, new RegExp(`\\(${s.line}\\)`));
  await P.cancel(pi);
});

test("a leftover draft that blocks something is named", async () => {
  const named = (pi) => new RegExp(`Draft invoice ${pi.piNo} holds some of this quantity`);

  const s = ordered();
  const d = await draft(s);
  await refused("POST", "/api/purchase-invoices", invoice(s, [line(s, 1)]), named(d));

  const r = received();
  const rd = await draft(r);
  await refused("POST", "/api/purchase-invoices", invoice(r, [line(r, 1)]), named(rd));
  await refused("POST", "/api/purchase-returns", offReceipt(r, { grn: r.grn, line: r.line }, 1), named(rd));
  await refused("POST", `/api/grn/${r.grn}/cancel`, {}, new RegExp(`Delete draft invoice ${rd.piNo}`));
  await refused("PUT", `/api/grn/${r.grn}`, { items: [{ materialCode: r.code, materialName: "Foam", receivedQty: 9, acceptedQty: 9, unitPrice: 1000 }] }, named(rd));

  const e = received();
  const small = await draft(e, [line(e, 4)]);
  const big = await draft(e, [line(e, 6)]);
  await refused("PUT", url(small), { items: [line(e, 5)] }, named(big));
});

const rolls = (stockUnit) => {
  const s = ordered(3);
  exec(`UPDATE purchase_order_items SET unit = 'ROLL' WHERE id = '${s.poItem}'; UPDATE raw_materials SET base_uom = '${stockUnit}' WHERE id = 'rm${s.k}';`);
  return s;
};

test("metres already in stock are not relabelled as rolls", async () => {
  const s = rolls("MTR");
  const pi = await bill(s, [line(s, 100, { uom: "MTR", poQty: 2 })]);
  assert.equal(stock(s), 100);
  await refused("PUT", url(pi), { items: await asScreen(pi, { uom: "ROLL", qty: 2, poQty: null }) }, /already in stock in MTR/);
  await ok("PUT", url(pi), { items: await asScreen(pi, { unitPriceSen: 1100 }) });
  assert.equal(stock(s), 100);
});

test("one of two metre lines on the same order line is not relabelled either, but may be taken off", async () => {
  const s = rolls("MTR");
  const pi = await bill(s, [line(s, 50, { uom: "MTR", poQty: 1 }), line(s, 60, { uom: "MTR", poQty: 1 })]);
  assert.equal(stock(s), 110);
  const [first, second] = await asScreen(pi);
  await refused("PUT", url(pi), { items: [{ ...first, uom: "ROLL", qty: 1, poQty: null }, second] }, /already in stock in MTR/);
  await ok("PUT", url(pi), { items: [second, first] });
  assert.equal(stock(s), 110);
  const taken = await call("PUT", url(pi), { items: [second] });
  assert.doesNotMatch(JSON.stringify(taken), /already in stock in MTR/);
});

/** Saves and confirms a return; what the confirm answered. */
async function takeOut(body) {
  const { id } = await ok("POST", "/api/purchase-returns", body);
  return ok("POST", `/api/purchase-returns/${id}/confirm`);
}

test("a return in a unit the stock is not kept in moves no stock and says so", async () => {
  const s = rolls("ROLL");
  const pi = await bill(s, [line(s, 100, { uom: "MTR", poQty: 2 })]);
  exec(`UPDATE raw_materials SET balance_qty = 9 WHERE id = 'rm${s.k}'`);
  const done = await takeOut(await fromInvoice(pi, 50));
  assert.equal(stock(s), 9);
  assert.match(done.stockNote, /MTR.*ROLL/);
});

test("the note is whole when the material has no stock unit", async () => {
  const s = rolls("");
  const pi = await bill(s, [line(s, 100, { uom: "MTR", poQty: 2 })]);
  const done = await takeOut(await fromInvoice(pi, 50));
  assert.match(done.stockNote, /billed in MTR but the raw material list has no stock unit for it/);
});

test("a return in the stock unit still moves stock and needs no note", async () => {
  const s = rolls("MTR");
  const pi = await bill(s, [line(s, 100, { uom: "MTR", poQty: 2 })]);
  const done = await takeOut(await fromInvoice(pi, 40));
  assert.equal(stock(s), 60);
  assert.equal(done.stockNote, undefined);
});

test("a return line without a material code, or with an unknown one, is confirmed with a note", async () => {
  const s = received();
  const pi = await bill(s, [line(s, 10), { materialName: "Glue drum", qty: 2, unitPriceSen: 500, lineType: "STOCKED" },
    { materialCode: "NOT-LISTED", materialName: "Staples", qty: 1, unitPriceSen: 100, lineType: "STOCKED" }]);
  const done = await takeOut(await fromInvoice(pi, 13));
  assert.match(done.stockNote, /Stock was not changed/);
  assert.match(done.stockNote, /"Glue drum": it has no material code/);
  assert.match(done.stockNote, /"Staples": NOT-LISTED is not in the raw material list/);
});

test("a trade finance drawdown made by a payment voucher is shown by the voucher number", async () => {
  exec(`INSERT INTO suppliers (id, code, name, status, org_id) VALUES ('tfbank', 'TFB', 'Test Bank', 'ACTIVE', 'hookka');
    INSERT INTO kv_config (key, value, updated_at) VALUES ('trade_finance_sources', '[{"accountCode":"999-TF","lenderSupplierId":"tfbank","lenderName":"Test Bank","tenorDays":90}]', '2026-12-01');
    INSERT INTO payment_vouchers (id, pv_no, date, payee, total_sen) VALUES ('pv-int-1', 'PV-TEST-0001', '2026-12-01', 'Somebody', 5000);
    INSERT INTO ledger_journal_entries (id, source_type, source_id, leg_no, account_code, debit_sen, credit_sen, posted_at, org_id) VALUES ('lje-t1', 'payment_voucher', 'pv-int-1', 1, '999-TF', 0, 5000, '2026-12-01', 'hookka');`);
  const data = await ok("GET", "/api/accounting/trade-finance");
  const [d] = data.sources?.[0]?.draws ?? data[0].draws;
  assert.equal(d.drawNo, "PV-TEST-0001");
  assert.equal(d.drawSourceId, "pv-int-1");
  const res = await call("POST", "/api/supplier-payments", { supplierId: "tfbank", payFrom: "310-9999", date: "2026-12-05", tfAllocations: [{ drawSourceId: "pv-int-1", paySen: 6000 }] });
  assert.match(res.body.error, /^PV-TEST-0001: /);
});

test("drawdowns made by a journal entry, a receipt or a fund transfer are shown by their numbers too", async () => {
  exec(`INSERT INTO journal_entries (id, entry_no, date) VALUES ('je-int-1', 'JE-TEST-0001', '2026-12-01');
    INSERT INTO official_receipts (id, or_no, date, pay_to) VALUES ('or-int-1', 'OR-TEST-0001', '2026-12-01', 'Somebody');
    INSERT INTO fund_transfers (id, transfer_no, date) VALUES ('ft-int-1', 'FT-TEST-0001', '2026-12-01');
    INSERT INTO ledger_journal_entries (id, source_type, source_id, leg_no, account_code, debit_sen, credit_sen, posted_at, org_id) VALUES
      ('lje-t2', 'journal_entry', 'je-int-1', 1, '999-TF', 0, 100, '2026-12-01', 'hookka'),
      ('lje-t3', 'official_receipt', 'or-int-1', 1, '999-TF', 0, 100, '2026-12-01', 'hookka'),
      ('lje-t4', 'fund_transfer', 'ft-int-1', 1, '999-TF', 0, 100, '2026-12-01', 'hookka');`);
  const data = await ok("GET", "/api/accounting/trade-finance");
  const nos = (data.sources?.[0]?.draws ?? data[0].draws).map((d) => d.drawNo).sort();
  assert.deepEqual(nos, ["FT-TEST-0001", "JE-TEST-0001", "OR-TEST-0001", "PV-TEST-0001"]);
});

test("paying an invoice that cannot be paid names it by number", async () => {
  const s = received();
  const d = await draft(s);
  const res = await call("POST", "/api/supplier-payments", { supplierId: s.sup, payFrom: "310-9999", date: "2026-12-05", allocations: [{ piId: d.id, payMyrSen: 100 }] });
  assert.match(res.body.error, new RegExp(`Invoice ${d.piNo} `));
  assert.doesNotMatch(res.body.error, new RegExp(d.id));
});
