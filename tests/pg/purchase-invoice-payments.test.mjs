// Money paid to a supplier against an invoice that someone else changes, voids or pays within 0 to 12 ms: one of the
// two is saved, the other is told and saves nothing. Every way to record such a payment. Through the real routes on a
// real Postgres. Invented data only.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { wholeApp } from "./_app.mjs";
import { purchasing } from "./_purchase.mjs";

const app = wholeApp();
after(() => app.db.raw.close?.());
const { one, all, ok, refused, call, received, line, invoice, bill, cancel } = purchasing(app);

const BANK = "310-T001";
const DAY = "2026-12-10";
before(() => {
  app.db.raw.exec(`
    INSERT INTO chart_of_accounts (code, name, type, special_account_type) VALUES ('${BANK}', 'Test Bank', 'ASSET', 'SBK');
    INSERT INTO customers (id, code, name) VALUES ('c1', '300-T001', 'Test Shop');`);
});

const later = (ms) => new Promise((r) => setTimeout(r, ms));
const url = (pi) => `/api/purchase-invoices/${pi.id}`;
const voided = (_s, pi) => call("POST", `${url(pi)}/void`);
const edited = (s, pi) => call("PUT", url(pi), { items: [line(s, 6)] });
const markedPaid = (_s, pi) => call("PUT", url(pi), { status: "PAID" });

const payBody = (s, pi, sen, over = {}) => ({
  supplierId: s.sup, payFrom: BANK, date: DAY, reference: "", allocations: pi ? [{ piId: pi.id, payMyrSen: sen }] : [], ...over,
});
const paid = (sen) => (s, pi) => call("POST", "/api/supplier-payments", payBody(s, pi, sen));
const payNo = (s) => one(`SELECT payment_no AS no FROM supplier_payments WHERE supplier_id = '${s.sup}' ORDER BY id LIMIT 1`).no;

const apVoucher = (s, pi, sen, over = {}) => ({ kind: "AP", partyKind: "SUPPLIER", partyId: s.sup, payFrom: BANK, date: DAY, allocations: [{ docId: pi.id, amountSen: sen }], ...over });
const voucherPosted = (s, pi) => call("POST", "/api/accounting/payment-vouchers", apVoucher(s, pi, 3000));
const voucherApproved = (_s, _pi, x) => call("POST", `/api/accounting/payment-vouchers/${x.voucher}/approval`, { action: "approve" });
const voucherRestored = (_s, _pi, x) => call("POST", `/api/accounting/payment-vouchers/${x.voucher}/lifecycle`, { action: "unvoid" });
const knocked = (_s, pi, x) => call("POST", "/api/supplier-payments/knock-off", { advanceRowId: x.advance, purchaseInvoiceId: pi.id, amountSen: 3000 });
const creditUsed = (_s, pi, x) => call("PUT", `/api/accounting/purchase-credit-notes/${x.credit}`, { status: "POSTED", allocations: [{ piId: pi.id, amountSen: 3000 }] });
const contraed = (_s, pi) => call("POST", "/api/accounting/contra", { customerId: "c1", piIds: [pi.id] });
const unKnocked = (_s, _pi, x) => call("POST", "/api/supplier-payments/un-knock", { rowId: x.row });
const paymentRestored = (_s, _pi, x) => call("POST", `/api/supplier-payments/${x.pay}/lifecycle`, { action: "unvoid" });
const paymentMoved = (_s, pi, x) => call("POST", `/api/supplier-payments/${x.pay}/restate`, { payFrom: BANK, date: DAY, allocations: [{ piId: pi.id, payMyrSen: 3000 }] });

const plain = async (s) => ({ pi: await bill(s) });
const withAdvance = async (s) => {
  const pi = await bill(s);
  await ok("POST", "/api/supplier-payments", payBody(s, null, 0, { advanceSen: 5000 }));
  return { pi, advance: one(`SELECT id FROM supplier_payments WHERE supplier_id = '${s.sup}' AND purchase_invoice_id IS NULL`).id };
};
const withAdvanceUsed = async (s) => {
  const x = await withAdvance(s);
  await ok("POST", "/api/supplier-payments/knock-off", { advanceRowId: x.advance, purchaseInvoiceId: x.pi.id, amountSen: 3000 });
  return { ...x, row: one(`SELECT id FROM supplier_payments WHERE purchase_invoice_id = '${x.pi.id}'`).id };
};
const withCredit = async (s) => {
  const pi = await bill(s);
  const note = await ok("POST", "/api/accounting/purchase-credit-notes", { supplierId: s.sup, date: DAY, reason: "Discount", items: [{ materialCode: s.code, description: "Discount", quantity: 1, unitPriceSen: 5000 }] });
  return { pi, credit: note.id };
};
const withVoucher = async (s) => {
  const pi = await bill(s);
  const { id } = await ok("POST", "/api/accounting/payment-vouchers", apVoucher(s, pi, 3000, { saveAs: "draft" }));
  for (const action of ["prepare", "check"]) await ok("POST", `/api/accounting/payment-vouchers/${id}/approval`, { action });
  return { pi, voucher: id };
};
const withVoidedVoucher = async (s) => {
  const x = await withVoucher(s);
  await ok("POST", `/api/accounting/payment-vouchers/${x.voucher}/approval`, { action: "approve" });
  await ok("POST", `/api/accounting/payment-vouchers/${x.voucher}/lifecycle`, { action: "void" });
  return x;
};
const withVoidedPayment = async (s) => {
  const pi = await bill(s);
  await ok("POST", "/api/supplier-payments", payBody(s, pi, 3000));
  const pay = payNo(s);
  await ok("POST", `/api/supplier-payments/${pay}/void`);
  return { pi, pay };
};
/** A payment on one invoice, about to be moved to another. */
const withPaymentElsewhere = async (s) => {
  const first = await ok("POST", "/api/purchase-invoices", { ...invoice(s, [line(s, 4)]), status: "CONFIRMED" });
  await ok("POST", "/api/supplier-payments", payBody(s, first, 3000));
  const pi = await ok("POST", "/api/purchase-invoices", { ...invoice(s, [line(s, 6)]), status: "CONFIRMED" });
  return { pi, pay: payNo(s) };
};
const withCustomerDebt = async (s) => {
  app.db.raw.exec(`INSERT INTO invoices (id, invoice_no, customer_id, customer_name, status, total_sen, paid_amount, due_date, invoice_date) VALUES ('inv-${s.k}', 'INV-TEST-${s.k}', 'c1', 'Test Shop', 'SENT', 10000, 0, '${DAY}', '${DAY}')`);
  return plain(s);
};

/** The money recorded against each invoice of the supplier is what the invoice says is paid, and none is on a void one. */
function agrees(s, codes) {
  for (const p of all(`SELECT id, status AS st, amount_sen AS sen, COALESCE(paid_amount_sen, 0) AS paid FROM purchase_invoices WHERE supplier_id = '${s.sup}'`)) {
    const rows = Number(one(`SELECT COALESCE(SUM(sp.booked_sen), 0) AS n FROM supplier_payments sp WHERE sp.purchase_invoice_id = '${p.id}'
      AND NOT EXISTS (SELECT 1 FROM document_lifecycle d WHERE d.source_type = 'supplier_payment' AND d.source_id = sp.payment_no AND d.state <> 'ACTIVE')`).n);
    const said = `${codes} ${JSON.stringify(p)} payments ${rows}`;
    assert.equal(Number(p.paid), rows, said);
    assert.ok(rows <= Number(p.sen), said);
    if (["CANCELLED", "DRAFT"].includes(p.st)) assert.equal(rows, 0, said);
  }
}

const races = [
  { name: "a payment and a void", from: plain, pay: paid(3000), other: voided },
  { name: "a payment and an edit", from: plain, pay: paid(8000), other: edited, both: true },
  { name: "two payments that are too much together", from: plain, pay: paid(8000), other: paid(8000) },
  { name: "a payment and Mark Paid", from: plain, pay: paid(3000), other: markedPaid },
  { name: "Mark Paid and a void", from: plain, pay: markedPaid, other: voided },
  { name: "a payment voucher posted at once and a void", from: plain, pay: voucherPosted, other: voided },
  { name: "a payment voucher being approved and a void", from: withVoucher, pay: voucherApproved, other: voided },
  { name: "an advance used on the invoice and a void", from: withAdvance, pay: knocked, other: voided },
  { name: "a supplier's credit used on the invoice and a void", from: withCredit, pay: creditUsed, other: voided },
  { name: "a contra and a void", from: withCustomerDebt, pay: contraed, other: voided },
  { name: "a voided payment restored and a void", from: withVoidedPayment, pay: paymentRestored, other: voided },
  { name: "a voided payment voucher restored and a void", from: withVoidedVoucher, pay: voucherRestored, other: voided },
  { name: "an advance taken off the invoice and a payment", from: withAdvanceUsed, pay: paid(4000), other: unKnocked, both: true },
  { name: "a payment moved to the invoice and a void", from: withPaymentElsewhere, pay: paymentMoved, other: voided },
];
for (const { name, from, pay, other, both } of races) {
  test(`${name} at the same time: no money on an invoice that no longer has room for it`, async () => {
    for (let i = 0; i < 39; i++) {
      const s = received();
      const x = await from(s);
      const [first, second] = i % 2 ? [other, pay] : [pay, other];
      const res = await Promise.all([first(s, x.pi, x), later(i % 13).then(() => second(s, x.pi, x))]);
      const codes = res.map((r) => r.status);
      for (const r of res) {
        assert.ok(r.status < 300 || r.status === 409 || r.status === 400, `${codes} ${JSON.stringify(r.body)} ${r.errors.join(" | ")}`);
        // Never the database's own words.
        if (r.status >= 400) assert.doesNotMatch(String(r.body.error), /MEANWHILE|invalid input|syntax|Invalid request body|Failed to save/, String(codes));
      }
      const saved = codes.filter((c) => c < 300).length;
      assert.ok(both ? saved >= 1 : saved === 1, `${codes} ${JSON.stringify(res.map((r) => r.body))}`);
      agrees(s, codes);
    }
  });
}

test("one advance used on two invoices at the same moment is not used twice", async () => {
  for (let i = 0; i < 26; i++) {
    const s = received();
    const a = await ok("POST", "/api/purchase-invoices", { ...invoice(s, [line(s, 5)]), status: "CONFIRMED" });
    const b = await ok("POST", "/api/purchase-invoices", { ...invoice(s, [line(s, 5)]), status: "CONFIRMED" });
    await ok("POST", "/api/supplier-payments", payBody(s, null, 0, { advanceSen: 5000 }));
    const advance = one(`SELECT id FROM supplier_payments WHERE supplier_id = '${s.sup}'`).id;
    const use = (pi) => call("POST", "/api/supplier-payments/knock-off", { advanceRowId: advance, purchaseInvoiceId: pi.id, amountSen: 4000 });
    const res = await Promise.all([use(a), later(i % 13).then(() => use(b))]);
    assert.equal(res.filter((r) => r.status < 300).length, 1, JSON.stringify(res.map((r) => r.body)));
    for (const r of res) if (r.status >= 300) assert.match(r.body.error, /used on another invoice a moment ago|exceeds the unapplied advance/);
    assert.equal(Number(one(`SELECT amount_sen AS n FROM supplier_payments WHERE id = '${advance}'`).n), 1000);
    agrees(s, "");
  }
});

test("a voided payment is not put back on an invoice that was voided, or paid, since", async () => {
  const s = received();
  const x = await withVoidedPayment(s);
  await cancel(x.pi);
  const restore = [`POST`, `/api/supplier-payments/${x.pay}/lifecycle`, { action: "unvoid" }];
  await refused(...restore, /was voided after this payment was.*Restore the invoice first, or record a new payment/);
  await ok("POST", `${url(x.pi)}/unvoid`);
  await ok("POST", "/api/supplier-payments", payBody(s, x.pi, 8000));
  await refused(...restore, /has only RM 20\.00 left to pay.*RM 30\.00.*Record a new payment for what is left/);
  agrees(s, "");
  const s2 = received();
  const y = await withVoidedPayment(s2);
  await ok("POST", `/api/supplier-payments/${y.pay}/lifecycle`, { action: "unvoid" });
  assert.equal(one(`SELECT status FROM purchase_invoices WHERE id = '${y.pi.id}'`).status, "PARTIAL_PAID");
  agrees(s2, "");
});

test("Mark Paid on an invoice that is part paid says to record the rest as a payment", async () => {
  const s = received();
  const pi = await bill(s);
  await ok("POST", "/api/supplier-payments", payBody(s, pi, 3000));
  await refused("PUT", url(pi), { status: "PAID" }, /^Part of this invoice is already paid\. Record the rest as a supplier payment\.$/);
  await ok("POST", "/api/supplier-payments", payBody(s, pi, 7000));
  assert.equal(one(`SELECT status FROM purchase_invoices WHERE id = '${pi.id}'`).status, "PAID");
});
