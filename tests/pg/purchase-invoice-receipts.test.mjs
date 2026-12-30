// Goods on a purchase order come into stock once and go back to the supplier once, however often they are billed.
// Through the real routes on a real Postgres. Invented data only.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { wholeApp } from "./_app.mjs";
import { purchasing } from "./_purchase.mjs";

const app = wholeApp();
after(() => app.db.raw.close?.());
const { one, all, ok, refused, call, ordered, receive, received, line, invoice, draft, confirm, bill, cancel, fromInvoice, offReceipt, sendBack, note, stock, linesOf, billedOn, ledger } = purchasing(app);
/** The receipt an invoice made for goods that had none. */
const ownReceipt = (s) => one(`SELECT g.id AS grn, gi.id::text AS line FROM grn_items gi JOIN grns g ON g.id = gi.grn_id WHERE g.supplier_id = '${s.sup}' ORDER BY gi.id LIMIT 1`);
const receipts = (s) => all(`SELECT id FROM grns WHERE supplier_id = '${s.sup}'`).length;

test("returned in part, cancelled and billed again in full: no stock is added, and the note and the rest of the return still work", async () => {
  const s = ordered();
  const first = await bill(s);
  assert.equal(stock(s), 10);
  const id = await sendBack(await fromInvoice(first, 4));
  await cancel(first);
  const again = await bill(s);
  assert.equal(stock(s), 6);
  assert.equal(receipts(s), 1);
  assert.deepEqual(linesOf(again), [{ qty: 10, line: ownReceipt(s).line, sen: 10000 }]);
  assert.equal((await note(id)).amountSen, 4000);
  assert.equal(ledger(s), 6000);
  await refused("POST", "/api/purchase-returns", await fromInvoice(again, 7), /exceed/);
  await sendBack(await fromInvoice(again, 6));
  assert.equal(stock(s), 0);
});

test("billed again for the units kept: linked to the same receipt, no stock added", async () => {
  const s = ordered();
  const first = await bill(s);
  await sendBack(await fromInvoice(first, 4));
  await cancel(first);
  const again = await bill(s, [line(s, 6)]);
  assert.equal(stock(s), 6);
  assert.deepEqual(linesOf(again), [{ qty: 6, line: ownReceipt(s).line, sen: 6000 }]);
  assert.equal(billedOn(ownReceipt(s).line), 6);
});

test("cancelled and billed again without a return: the goods are on one receipt and go back once", async () => {
  const s = ordered();
  await cancel(await bill(s));
  const again = await bill(s);
  const r = ownReceipt(s);
  assert.deepEqual(linesOf(again).map((l) => l.line), [r.line]);
  await sendBack(await fromInvoice(again, 10));
  await refused("POST", "/api/purchase-returns", offReceipt(s, r, 10), /exceed what was received/);
  assert.equal(stock(s), 0);
});

test("the same when the new invoice is saved confirmed in one step, or confirmed with its lines", async () => {
  for (const save of [
    (s) => ok("POST", "/api/purchase-invoices", { ...invoice(s), status: "CONFIRMED" }),
    async (s) => {
      const pi = await draft(s, [line(s, 3)]);
      await ok("PUT", `/api/purchase-invoices/${pi.id}`, { status: "CONFIRMED", items: [line(s)] });
      return pi;
    },
  ]) {
    const s = ordered();
    await cancel(await bill(s));
    const again = await save(s);
    assert.deepEqual(linesOf(again).map((l) => l.line), [ownReceipt(s).line]);
    assert.equal(stock(s), 10);
    assert.equal(ledger(s), 10000);
  }
});

test("goods sent back are not taken in by billing them: the replacement is received first", async () => {
  const s = ordered();
  const first = await bill(s);
  await cancel(first);
  await sendBack(offReceipt(s, ownReceipt(s), 4));
  let pi = await draft(s);
  await refused("PUT", `/api/purchase-invoices/${pi.id}`, { status: "CONFIRMED" }, new RegExp(`"${s.code}": 4 of these went back to the supplier and no replacement has been received\\. Receive the replacement goods first`));
  assert.equal(one(`SELECT status AS st FROM purchase_invoices WHERE id = '${pi.id}'`).st, "DRAFT");
  assert.deepEqual([stock(s), ledger(s), billedOn(ownReceipt(s).line)], [6, 0, 0]);
  await ok("DELETE", `/api/purchase-invoices/${pi.id}`);
  await refused("POST", "/api/purchase-invoices", { ...invoice(s), status: "CONFIRMED" }, /Receive the replacement goods first/);
  assert.equal(one(`SELECT COUNT(*) AS n FROM purchase_invoices WHERE supplier_id = '${s.sup}'`).n, 1);

  const replacement = await receive(s, 4);
  assert.equal(stock(s), 10);
  pi = await bill(s);
  assert.equal(stock(s), 10);
  assert.deepEqual(linesOf(pi), [{ qty: 6, line: ownReceipt(s).line, sen: 6000 }, { qty: 4, line: replacement.line, sen: 4000 }]);
  assert.equal(ledger(s), 10000);
});

test("once the replacement is received, the rest of the order is taken in by its invoice as before", async () => {
  const s = ordered(20);
  const first = await bill(s, [line(s, 10)]);
  await note(await sendBack(await fromInvoice(first, 4)));
  const replacement = await receive(s, 4);
  assert.equal(stock(s), 10);
  const rest = await bill(s, [line(s, 10)]);
  assert.equal(stock(s), 16, "4 of the 10 are the replacement, 6 had never arrived");
  assert.equal(linesOf(rest).find((l) => l.line === replacement.line).qty, 4);
});

test("the whole order billed after the replacement came: what never arrived is taken in, nobody is asked to receive again", async () => {
  const s = ordered(20);
  const got = await receive(s, 10);
  await sendBack(offReceipt(s, got, 4));
  await receive(s, 4);
  await bill(s);
  assert.equal(stock(s), 20);
});

test("goods that never arrived are taken in by billing while a return waits for its replacement", async () => {
  const s = ordered(20);
  const first = await bill(s, [line(s, 10)]);
  await sendBack(await fromInvoice(first, 4));
  await bill(s, [line(s, 10)]);
  assert.equal(stock(s), 16);
});

test("a line spread over two receipts keeps its money to the sen", async () => {
  const s = ordered(3);
  const a = await receive(s, 1);
  const b = await receive(s, 2);
  const pi = await bill(s, [line(s, 3, { unitPriceSen: 333.33, discountSen: 100 })]);
  const before = one(`SELECT amount_sen AS n FROM purchase_invoices WHERE id = '${pi.id}'`).n;
  const parts = all(`SELECT qty, grn_item_id AS line, line_total_sen AS total, discount_sen AS off FROM purchase_invoice_items WHERE pi_id = '${pi.id}' ORDER BY qty`);
  assert.deepEqual(parts.map((p) => [Number(p.qty), p.line]), [[1, a.line], [2, b.line]]);
  assert.equal(parts.reduce((sum, p) => sum + Number(p.off), 0), 100);
  assert.equal(parts.reduce((sum, p) => sum + Number(p.total), 0), Number(before));
  assert.equal(ledger(s), Number(before));
  assert.equal(stock(s), 3);
});

test("unchanged: an order never received is received by its invoice, also in two parts, and paid", async () => {
  const s = ordered();
  const one6 = await bill(s, [line(s, 6)]);
  assert.equal(stock(s), 6);
  const two4 = await bill(s, [line(s, 4)]);
  assert.equal(stock(s), 10);
  assert.deepEqual([linesOf(one6).length, linesOf(two4).length, receipts(s)], [1, 1, 2]);
  await ok("PUT", `/api/purchase-invoices/${one6.id}`, { status: "PAID" });
  assert.equal(ledger(s), 10000);
});

test("unchanged: part received by hand, the invoice takes in the rest", async () => {
  const s = ordered();
  const byHand = await receive(s, 4);
  const pi = await bill(s);
  assert.equal(stock(s), 10);
  assert.equal(linesOf(pi).reduce((sum, l) => sum + l.qty, 0), 10);
  assert.equal(billedOn(byHand.line), 4);
});

test("unchanged: ordered in rolls, billed in metres on two invoices; all of it can go back, once", async () => {
  const s = ordered(5);
  app.db.raw.exec(`UPDATE purchase_order_items SET unit = 'ROLL' WHERE id = '${s.poItem}'; UPDATE raw_materials SET base_uom = 'MTR' WHERE id = 'rm${s.k}'`);
  const metres = (qty, poQty) => [line(s, qty, { uom: "MTR", poQty })];
  const bills = [await bill(s, metres(150, 3)), await bill(s, metres(100, 2))];
  assert.equal(stock(s), 250);
  await sendBack(await fromInvoice(bills[0], 150));
  await sendBack(await fromInvoice(bills[1], 100));
  assert.equal(stock(s), 0);
  await refused("POST", "/api/purchase-returns", await fromInvoice(bills[1], 1), /exceed|more than came in/);
});

test("an invoice line with no receipt link and the receipt do not send the same goods back twice, in either order", async () => {
  for (const receiptFirst of [false, true]) {
    const s = received();
    const pi = await bill(s, [line(s, 10, { grnItemId: undefined })]);
    const both = [await fromInvoice(pi, 10), offReceipt(s, s, 10)];
    if (receiptFirst) both.reverse();
    await sendBack(both[0]);
    await refused("POST", "/api/purchase-returns", both[1], /would send back more than came in \(10, already returned 10\).*does not name its goods receipt/);
    assert.equal(stock(s), 0);
  }
});

test("two such returns saved in the same instant: only one is kept", async () => {
  for (let i = 0; i < 13; i++) {
    const s = received();
    const pi = await bill(s, [line(s, 10, { grnItemId: undefined })]);
    const both = [await fromInvoice(pi, 10), offReceipt(s, s, 10)];
    if (i % 2) both.reverse();
    const res = await Promise.all(both.map((body, k) => new Promise((r) => setTimeout(r, k * i)).then(() => call("POST", "/api/purchase-returns", body))));
    assert.deepEqual(res.map((r) => r.status).sort(), [200, 409], JSON.stringify(res.map((r) => r.body)));
  }
});

test("an invoice with no receipt in the ERP at all can still be returned in full, once", async () => {
  const s = received();
  app.db.raw.exec(`UPDATE grns SET status = 'DRAFT' WHERE id = '${s.grn}'; UPDATE raw_materials SET balance_qty = 50 WHERE id = 'rm${s.k}'`);
  const pi = await ok("POST", "/api/purchase-invoices", { supplierId: s.sup, supplierName: "Foam Co", invoiceDate: "2026-12-03", items: [line(s, 10, { grnItemId: undefined })] });
  await confirm(pi);
  await sendBack(await fromInvoice(pi, 10));
  await refused("POST", "/api/purchase-returns", await fromInvoice(pi, 1), /exceed|more than came in/);
});
