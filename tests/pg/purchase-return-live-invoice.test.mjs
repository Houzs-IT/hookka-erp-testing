// A supplier debit note claims back only what a live, confirmed invoice charged. Through the real routes on a real
// Postgres: cancelled, draft, billed-again and unposted invoices, decimals, two saves at once, and the invoice
// changing after the note is out. Every case has its own supplier and goods. Invented data only.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { wholeApp, SQL_ERROR } from "./_app.mjs";

const { db, call } = wholeApp();
after(() => db.raw.close?.());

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
/** A supplier with one posted receipt of `qty` of one material. */
function received(qty = 10) {
  const k = ++n;
  const s = { k, sup: `s${k}`, code: `FOAM-${k}`, grn: `grn-${k}`, qty, invoices: [], returns: [] };
  db.raw.exec(`
    INSERT INTO suppliers (id, code, name, status, org_id) VALUES ('${s.sup}', 'S${k}', 'Foam Co ${k}', 'ACTIVE', 'hookka');
    INSERT INTO raw_materials (id, item_code, description, base_uom, balance_qty, org_id) VALUES ('rm${k}', '${s.code}', 'Foam', 'PCS', 200, 'hookka');
    INSERT INTO grns (id, grn_number, supplier_id, supplier_name, receive_date, status) VALUES ('${s.grn}', 'GRN-TEST-${k}', '${s.sup}', 'Foam Co ${k}', '2026-12-01', 'POSTED');
    INSERT INTO grn_items (grn_id, material_code, material_name, ordered_qty, received_qty, accepted_qty, unit_price) VALUES ('${s.grn}', '${s.code}', 'Foam', ${qty}, ${qty}, ${qty}, 1000);`);
  s.line = String(one(`SELECT id FROM grn_items WHERE grn_id = '${s.grn}'`).id);
  return s;
}
const lines = (s, qty = s.qty, unitPriceSen = 1000) => [{ materialCode: s.code, materialName: "Foam", qty, unitPriceSen, lineType: "STOCKED", grnItemId: s.line }];
async function bill(s, { qty, price, confirm = true } = {}) {
  const pi = await ok("POST", "/api/purchase-invoices", { grnId: s.grn, supplierId: s.sup, supplierName: `Foam Co ${s.k}`, invoiceDate: "2026-12-02", items: lines(s, qty, price) });
  if (confirm) await ok("PUT", `/api/purchase-invoices/${pi.id}`, { status: "CONFIRMED" });
  s.invoices.push(pi.id);
  return pi;
}
const cancel = (pi) => ok("POST", `/api/purchase-invoices/${pi.id}/void`);
const sourceLines = async (pi, over = {}) => (await ok("GET", `/api/purchase-returns/source/pi/${pi.id}`)).items.map((it) => ({ ...it, ...over }));
/** A return of `qty` from the invoice, with its goods taken out of stock. */
async function sentBack(s, pi, over) {
  const { id } = await ok("POST", "/api/purchase-returns", { purchaseInvoiceId: pi.id, items: await sourceLines(pi, over) });
  await ok("POST", `/api/purchase-returns/${id}/confirm`);
  s.returns.push(id);
  return id;
}
const issue = (id) => ok("POST", `/api/purchase-returns/${id}/issue-dn`);
const issueRefused = (id, words) => refused("POST", `/api/purchase-returns/${id}/issue-dn`, undefined, words);

const balance = (s) => Number(one(`SELECT outstanding_sen AS n FROM suppliers WHERE id = '${s.sup}'`).n);
const legsOf = (s) => all(`SELECT account_code AS code, SUM(credit_sen) - SUM(debit_sen) AS owed FROM ledger_journal_entries
  WHERE (hidden IS NULL OR hidden = 0) AND split_part(source_id, ':', 1) IN (${[...s.invoices, ...s.returns].map((i) => `'${i}'`)}) GROUP BY account_code`);
const ledger = (s) => Number(legsOf(s).find((l) => l.code === "400-0000")?.owed ?? 0);
const returnRow = (id) => one(`SELECT status AS st, purchase_invoice_id AS pi, pi_no AS no, debit_note_id AS dn FROM purchase_returns WHERE id = '${id}'`);
const notes = (id) => all(`SELECT purchase_invoice_id AS pi, amount_sen AS sen FROM supplier_debit_notes WHERE purchase_return_id = '${id}'`);
/** Brings the running balance to what the invoices say, as every night. */
const nightly = () => ok("POST", "/api/accounting/ap-control/rebuild-counter");
/** Runs `act` and holds that neither the balance, the ledger nor the return moved. */
async function nothingMoves(s, id, act) {
  const look = () => ({ balance: balance(s), ledger: legsOf(s), ret: returnRow(id), notes: notes(id).length });
  const was = look();
  await act();
  assert.deepEqual(look(), was);
}

test("goods cannot be returned from a cancelled invoice, nor its lines be opened", async () => {
  const s = received();
  const pi = await bill(s);
  const items = await sourceLines(pi);
  await cancel(pi);
  await refused("GET", `/api/purchase-returns/source/pi/${pi.id}`, undefined, /invoice is cancelled.*invoice that replaced it, or from the goods receipt/);
  await refused("POST", "/api/purchase-returns", { purchaseInvoiceId: pi.id, items }, /invoice is cancelled/);
  assert.equal(all(`SELECT id FROM purchase_returns WHERE purchase_invoice_id = '${pi.id}'`).length, 0);
  // The receipt still takes them, as the message says.
  await ok("POST", "/api/purchase-returns", { grnId: s.grn, items: items.map((it) => ({ ...it, purchaseInvoiceItemId: undefined })) });
});

test("goods cannot be returned from a draft invoice, nor its lines be opened", async () => {
  const s = received();
  const pi = await bill(s, { confirm: false });
  await refused("GET", `/api/purchase-returns/source/pi/${pi.id}`, undefined, /not confirmed yet. Confirm it first/);
  const items = [{ materialCode: s.code, materialName: "Foam", grnItemId: s.line, purchaseInvoiceItemId: one(`SELECT id FROM purchase_invoice_items WHERE pi_id = '${pi.id}'`).id, quantity: 10, unitCostSen: 1000 }];
  await refused("POST", "/api/purchase-returns", { purchaseInvoiceId: pi.id, items }, /not confirmed yet/);
});

test("invoice cancelled between the return and its debit note: refused, nothing moves, the return waits", async () => {
  const s = received();
  const pi = await bill(s);
  const id = await sentBack(s, pi);
  await cancel(pi);
  await nothingMoves(s, id, () => issueRefused(id, /is cancelled, so there is nothing to claim back/));
  assert.equal(ledger(s), 0);
});

test("a return on an invoice that is a draft (saved before drafts were refused): no debit note until it is confirmed", async () => {
  const s = received();
  const pi = await bill(s, { confirm: false });
  const id = "pr-old-draft";
  s.returns.push(id);
  db.raw.exec(`
    INSERT INTO purchase_returns (id, return_no, purchase_invoice_id, supplier_id, supplier_name, status, org_id) VALUES ('${id}', 'PR-OLD-1', '${pi.id}', '${s.sup}', 'Foam Co', 'STOCK_OUT', 'hookka');
    INSERT INTO purchase_return_items (id, purchase_return_id, material_code, material_name, grn_item_id, quantity, unit_cost_sen, line_total_sen) VALUES ('pri-old-1', '${id}', '${s.code}', 'Foam', '${s.line}', 10, 1000, 10000);`);
  await nothingMoves(s, id, () => issueRefused(id, /not confirmed yet. Confirm it first/));
  await ok("PUT", `/api/purchase-invoices/${pi.id}`, { status: "CONFIRMED" });
  assert.equal((await issue(id)).amountSen, 10000);
  assert.equal(ledger(s), 0);
});

test("a confirmed invoice with no entry in the accounts: refused, nothing moves", async () => {
  const s = received();
  const pi = await bill(s);
  const id = await sentBack(s, pi);
  db.raw.exec(`UPDATE ledger_journal_entries SET hidden = 1 WHERE source_id = '${pi.id}'`);
  await nothingMoves(s, id, () => issueRefused(id, /no entry in the accounts to reverse, so nothing was changed/));
});

test("cancelled and billed again: the debit note works against the new invoice, balance and ledger together", async () => {
  const s = received();
  const first = await bill(s);
  const id = await sentBack(s, first, { quantity: 4 });
  await cancel(first);
  const second = await bill(s);
  await nightly();
  assert.deepEqual([balance(s), ledger(s)], [10000, 10000]);
  const note = await issue(id);
  assert.equal(note.amountSen, 4000);
  assert.deepEqual([balance(s), ledger(s)], [6000, 6000]);
  assert.deepEqual(notes(id).map((x) => [x.pi, Number(x.sen)]), [[second.id, 4000]]);
  assert.deepEqual([returnRow(id).st, returnRow(id).pi, returnRow(id).no], ["DN_ISSUED", second.id, second.piNo]);
  // The note counts on the new invoice: 6 are left to return there.
  await refused("POST", "/api/purchase-returns", { purchaseInvoiceId: second.id, items: await sourceLines(second, { quantity: 7 }) }, /exceed what was/);
  // The nightly rebuild of the balance keeps the note.
  await nightly();
  assert.deepEqual([balance(s), ledger(s)], [6000, 6000]);
});

test("billed again on a draft: refused until that one is confirmed", async () => {
  const s = received();
  const first = await bill(s);
  const id = await sentBack(s, first);
  await cancel(first);
  const second = await bill(s, { confirm: false });
  await nothingMoves(s, id, () => issueRefused(id, new RegExp(`Confirm ${second.piNo} first`)));
  await ok("PUT", `/api/purchase-invoices/${second.id}`, { status: "CONFIRMED" });
  await issue(id);
  assert.equal(notes(id)[0].pi, second.id);
});

test("billed again on two invoices: refused, and the note can still be raised once there is one", async () => {
  const s = received();
  const first = await bill(s);
  const id = await sentBack(s, first, { quantity: 4 });
  await cancel(first);
  const a = await bill(s, { qty: 5 });
  const b = await bill(s, { qty: 5 });
  await nothingMoves(s, id, () => issueRefused(id, /several invoices.*can be issued later/));
  await cancel(a);
  await cancel(b);
  const whole = await bill(s);
  await issue(id);
  assert.equal(notes(id)[0].pi, whole.id);
  assert.equal(ledger(s), 6000);
});

test("billed again for fewer units: refused, the supplier may have left the returned goods out", async () => {
  const s = received();
  const first = await bill(s);
  const id = await sentBack(s, first, { quantity: 4 });
  await cancel(first);
  await bill(s, { qty: 6 });
  await nothingMoves(s, id, () => issueRefused(id, /bills only 6 of the 10 .*can be issued later/));
});

test("billed again at a lower price: no more is claimed than the live invoice charged", async () => {
  const s = received();
  const first = await bill(s);
  const id = await sentBack(s, first);
  await cancel(first);
  await bill(s, { price: 900 });
  await nothingMoves(s, id, () => issueRefused(id, /claims RM 100.00, but the invoice charged RM 90.00/));
});

test("an invoice edited down after the return: no more is claimed than it still charges", async () => {
  const s = received();
  const pi = await bill(s);
  const id = await sentBack(s, pi);
  await ok("PUT", `/api/purchase-invoices/${pi.id}`, { items: lines(s, 4) });
  await nothingMoves(s, id, () => issueRefused(id, /exceed what was invoiced \(4,/));
});

test("a return may not be priced above the invoice; a cost rounded to whole sen claims the invoice's figure", async () => {
  const s = received(1000);
  const pi = await bill(s, { price: 5.5 });
  await refused("POST", "/api/purchase-returns", { purchaseInvoiceId: pi.id, items: await sourceLines(pi, { unitCostSen: 9 }) }, /can't claim more than was charged/);
  const id = await sentBack(s, pi, { unitCostSen: 6 });
  assert.equal((await issue(id)).amountSen, 5500);
  assert.equal(ledger(s), 0);
});

test("after the debit note the invoice cannot be cancelled, nor edited below the returned goods", async () => {
  const s = received();
  const pi = await bill(s);
  const id = await sentBack(s, pi, { quantity: 4 });
  await nightly();
  await issue(id);
  assert.deepEqual([balance(s), ledger(s)], [6000, 6000]);
  await nothingMoves(s, id, async () => {
    await refused("POST", `/api/purchase-invoices/${pi.id}/void`, undefined, /debit note was already issued.*can't be cancelled/);
    await refused("PUT", `/api/purchase-invoices/${pi.id}`, { items: lines(s, 3) }, /must go on charging for them/);
    await refused("PUT", `/api/purchase-invoices/${pi.id}`, { items: lines(s, 10, 500) }, /must go on charging for them/);
  });
  assert.equal(one(`SELECT status AS st FROM purchase_invoices WHERE id = '${pi.id}'`).st, "CONFIRMED");
  await ok("PUT", `/api/purchase-invoices/${pi.id}`, { items: lines(s, 8) });
  await nightly();
  assert.deepEqual([balance(s), ledger(s)], [4000, 4000]);
});

test("a cancel and a debit note in the same instant: only one of them goes through", async () => {
  for (let i = 0; i < 5; i++) {
    const s = received();
    const pi = await bill(s);
    const id = await sentBack(s, pi);
    const [note, gone] = await Promise.all([call("POST", `/api/purchase-returns/${id}/issue-dn`), call("POST", `/api/purchase-invoices/${pi.id}/void`)]);
    assert.deepEqual([note.status, gone.status].sort(), [200, 409], JSON.stringify([note.body, gone.body]));
    assert.equal(ledger(s), 0);
  }
});

test("a debit note asked for twice in the same instant is issued once", async () => {
  const s = received();
  const id = await sentBack(s, await bill(s));
  const res = await Promise.all([1, 2].map(() => call("POST", `/api/purchase-returns/${id}/issue-dn`)));
  assert.deepEqual(res.map((r) => r.status).sort(), [200, 409], JSON.stringify(res.map((r) => r.body)));
  assert.deepEqual([notes(id).length, balance(s), ledger(s)], [1, -10000, 0]);
});

test("0.1 and then 0.2 of 0.3 can go back, and nothing after that", async () => {
  const s = received(0.3);
  const pi = await bill(s);
  await sentBack(s, pi, { quantity: 0.1 });
  await sentBack(s, pi, { quantity: 0.2 });
  await refused("POST", "/api/purchase-returns", { purchaseInvoiceId: pi.id, items: await sourceLines(pi, { quantity: 0.001 }) }, /exceed what was/);
  for (const id of s.returns) await issue(id);
  assert.equal(ledger(s), 0);
  // The same off the receipt.
  const r = received(0.3);
  const off = (quantity) => call("POST", "/api/purchase-returns", { grnId: r.grn, items: [{ materialCode: r.code, materialName: "Foam", grnItemId: r.line, quantity, unitCostSen: 1000 }] });
  assert.deepEqual([(await off(0.1)).status, (await off(0.2)).status, (await off(0.001)).status], [200, 200, 409]);
});

test("returns of the same goods saved in the same instant: only one is kept", async () => {
  for (const from of ["invoice", "receipt"]) {
    const s = received();
    const pi = from === "invoice" ? await bill(s) : null;
    const body = pi
      ? { purchaseInvoiceId: pi.id, items: await sourceLines(pi) }
      : { grnId: s.grn, items: [{ materialCode: s.code, materialName: "Foam", grnItemId: s.line, quantity: 10, unitCostSen: 1000 }] };
    const res = await Promise.all([1, 2, 3].map(() => call("POST", "/api/purchase-returns", body)));
    assert.deepEqual(res.map((r) => r.status).sort(), [200, 409, 409], `${from}: ${JSON.stringify(res.map((r) => r.body))}`);
    assert.equal(Number(one(`SELECT SUM(quantity) AS q FROM purchase_return_items WHERE grn_item_id = '${s.line}'`).q), 10);
  }
});
