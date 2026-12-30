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
    await refused("POST", `/api/purchase-invoices/${pi.id}/void`, undefined, /debit note was already issued.*can't be voided/);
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

// --- one receipt line billed at two prices ---------------------------------

/** An invoice off the receipt with these lines ({ qty, price, sku?, linked? }), confirmed. */
async function billLines(s, list) {
  const items = list.map(({ qty, price, sku, linked = true }) => ({ ...lines(s, qty, price)[0], supplierSku: sku, grnItemId: linked ? s.line : undefined }));
  const pi = await ok("POST", "/api/purchase-invoices", { ...(list[0].linked === false ? {} : { grnId: s.grn }), supplierId: s.sup, supplierName: `Foam Co ${s.k}`, invoiceDate: "2026-12-02", items });
  await ok("PUT", `/api/purchase-invoices/${pi.id}`, { status: "CONFIRMED" });
  s.invoices.push(pi.id);
  return pi;
}
const lineOf = async (pi, unitCostSen) => (await sourceLines(pi)).filter((it) => it.unitCostSen === unitCostSen);
const postReturn = (pi, items) => call("POST", "/api/purchase-returns", { purchaseInvoiceId: pi.id, items });
async function returned(s, pi, items) {
  const { id } = await ok("POST", "/api/purchase-returns", { purchaseInvoiceId: pi.id, items });
  await ok("POST", `/api/purchase-returns/${id}/confirm`);
  s.returns.push(id);
  return id;
}

test("one receipt line billed at two prices, with free units, or under two supplier codes: all of it goes back at its own prices", async () => {
  const cases = [
    { qty: 10, list: [{ qty: 6, price: 1000 }, { qty: 4, price: 800 }], sen: 9200 },
    { qty: 11, list: [{ qty: 10, price: 1000 }, { qty: 1, price: 0 }], sen: 10000 },
    { qty: 10, list: [{ qty: 6, price: 1000, sku: "A-1", linked: false }, { qty: 4, price: 800, sku: "B-1", linked: false }], sen: 9200 },
    // One line off the receipt, one without: goods of one material, kept apart.
    { qty: 6, list: [{ qty: 6, price: 1000 }, { qty: 4, price: 800, linked: false }], sen: 9200 },
  ];
  for (const { qty, list, sen } of cases) {
    const s = received(qty);
    const pi = await billLines(s, list);
    const id = await returned(s, pi, await sourceLines(pi));
    assert.equal((await issue(id)).amountSen, sen);
    await nightly();
    assert.deepEqual([balance(s), ledger(s)], [0, 0]);
    // Line by line, in either order; the cheaper units never at the dearer price, and nothing twice.
    for (const order of [[0, 1], [1, 0]]) {
      const each = received(qty);
      const bill2 = await billLines(each, list);
      const own = (i) => lineOf(bill2, list[i].price);
      const cheap = await postReturn(bill2, (await own(1)).map((it) => ({ ...it, unitCostSen: 1000 })));
      assert.equal(cheap.status, 409, JSON.stringify(cheap.body));
      assert.match(cheap.body.error, /can't claim more than was charged/);
      let notesSen = 0;
      for (const i of order) {
        const ret = await returned(each, bill2, await own(i));
        if (list[i].price > 0) notesSen += (await issue(ret)).amountSen;
        const again = await postReturn(bill2, await own(i));
        assert.equal(again.status, 409, JSON.stringify(again.body));
      }
      assert.equal(notesSen, sen);
      assert.equal(ledger(each), 0);
    }
  }
});

test("an invoice split into two prices after the return: the note claims what the returned units can have cost, once", async () => {
  const s = received();
  const pi = await bill(s);
  const id = await sentBack(s, pi, { quantity: 6 });
  await ok("PUT", `/api/purchase-invoices/${pi.id}`, { items: [...lines(s, 6, 1000), ...lines(s, 4, 800)] });
  assert.equal((await issue(id)).amountSen, 6000);
  // The dear units were claimed: the rest goes back at the cheaper price only.
  const [dear] = await lineOf(pi, 1000);
  await refused("POST", "/api/purchase-returns", { purchaseInvoiceId: pi.id, items: [{ ...dear, quantity: 4 }] }, /can't claim more than was charged/);
  const rest = await returned(s, pi, await lineOf(pi, 800));
  assert.equal((await issue(rest)).amountSen, 3200);
  await nightly();
  assert.deepEqual([balance(s), ledger(s)], [0, 0]);
});

test("a price that does not divide by the quantity: single returns never add up to more than the invoice", async () => {
  const s = received(3);
  const pi = await ok("POST", "/api/purchase-invoices", { grnId: s.grn, supplierId: s.sup, supplierName: "Foam Co", invoiceDate: "2026-12-02", items: [{ ...lines(s, 3, 7)[0], discountSen: 1 }] });
  await ok("PUT", `/api/purchase-invoices/${pi.id}`, { status: "CONFIRMED" });
  s.invoices.push(pi.id);
  for (let i = 0; i < 3; i++) await issue(await sentBack(s, pi, { quantity: 1, unitCostSen: 7 }));
  assert.equal(ledger(s), 0);
});

// --- goods off the receipt while an invoice bills them -----------------------

const offReceipt = (s, quantity = s.qty) => ({ grnId: s.grn, items: [{ materialCode: s.code, materialName: "Foam", grnItemId: s.line, quantity, unitCostSen: 1000 }] });
const billed = (s) => Number(one(`SELECT invoiced_qty AS q FROM grn_items WHERE id = ${s.line}`).q ?? 0);
const backQty = (s) => Number(one(`SELECT COALESCE(SUM(i.quantity), 0) AS q FROM purchase_return_items i JOIN purchase_returns r ON r.id = i.purchase_return_id WHERE i.grn_item_id = '${s.line}' AND COALESCE(r.purchase_invoice_id, '') = ''`).q);

test("a cancelled invoice is not restored once its goods went back off the receipt", async () => {
  const s = received();
  const pi = await bill(s);
  await cancel(pi);
  const { id, returnNo } = await ok("POST", "/api/purchase-returns", offReceipt(s, 4));
  await ok("POST", `/api/purchase-returns/${id}/confirm`);
  await refused("POST", `/api/purchase-invoices/${pi.id}/unvoid`, undefined, new RegExp(`4 went back to the supplier from the goods receipt.*${returnNo}.*only 6 of the 10`));
  assert.deepEqual([ledger(s), billed(s), one(`SELECT status AS st FROM purchase_invoices WHERE id = '${pi.id}'`).st], [0, 0, "CANCELLED"]);
  // An open return can be deleted; then the invoice comes back.
  const t = received();
  const other = await bill(t);
  await cancel(other);
  const open = await ok("POST", "/api/purchase-returns", offReceipt(t));
  await refused("POST", `/api/purchase-invoices/${other.id}/unvoid`, undefined, /went back/);
  await ok("DELETE", `/api/purchase-returns/${open.id}`);
  await ok("POST", `/api/purchase-invoices/${other.id}/unvoid`);
  assert.deepEqual([ledger(t), billed(t)], [10000, 10]);
});

test("goods returned off the receipt while it is billed, restored or edited up in the same instant: never both", async () => {
  const ways = {
    bill: async (s) => () => call("POST", "/api/purchase-invoices", { grnId: s.grn, supplierId: s.sup, supplierName: "Foam Co", invoiceDate: "2026-12-02", items: lines(s) }),
    restore: async (s) => {
      const pi = await bill(s);
      await cancel(pi);
      return () => call("POST", `/api/purchase-invoices/${pi.id}/unvoid`);
    },
    edit: async (s) => {
      const pi = await bill(s, { qty: 2 });
      return () => call("PUT", `/api/purchase-invoices/${pi.id}`, { items: lines(s) });
    },
  };
  for (const [way, prepare] of Object.entries(ways)) {
    for (let i = 0; i < 8; i++) {
      const s = received();
      const act = await prepare(s);
      const back = offReceipt(s, way === "edit" ? 8 : 10);
      const both = [() => call("POST", "/api/purchase-returns", back), act];
      if (i % 2) both.reverse();
      const res = await Promise.all(both.map((f) => f()));
      assert.deepEqual(res.map((r) => r.status).sort(), [200, 409], `${way} ${i}: ${JSON.stringify(res.map((r) => r.body))}`);
      assert.ok(billed(s) + backQty(s) <= 10, `${way} ${i}: billed ${billed(s)}, back ${backQty(s)}`);
    }
  }
});

// --- one return, two buttons at once ------------------------------------------

test("a return confirmed and deleted, or confirmed twice, in the same instant: one goes through, the other is told", async () => {
  const stock = (s) => Number(one(`SELECT balance_qty AS q FROM raw_materials WHERE id = 'rm${s.k}'`).q);
  for (let i = 0; i < 10; i++) {
    const s = received();
    const { id } = await ok("POST", "/api/purchase-returns", offReceipt(s));
    const both = [["POST", `/api/purchase-returns/${id}/confirm`], ["DELETE", `/api/purchase-returns/${id}`]];
    if (i % 2) both.reverse();
    const res = await Promise.all(both.map(([m, p]) => call(m, p)));
    const kept = returnRow(id);
    // Deleted before the other one looked: there is nothing left to confirm (404).
    const told = res.map((r) => r.status).sort();
    assert.ok(told[0] === 200 && (told[1] === 409 || (told[1] === 404 && !kept)), JSON.stringify(res.map((r) => r.body)));
    assert.deepEqual([kept?.st, stock(s)], kept ? ["STOCK_OUT", 190] : [undefined, 200]);
  }
  for (let i = 0; i < 5; i++) {
    const s = received();
    const { id } = await ok("POST", "/api/purchase-returns", offReceipt(s));
    const res = await Promise.all([1, 2].map(() => call("POST", `/api/purchase-returns/${id}/confirm`)));
    assert.deepEqual(res.map((r) => r.status).sort(), [200, 409], JSON.stringify(res.map((r) => r.body)));
    assert.equal(stock(s), 190);
  }
});

// --- the same goods, named differently ------------------------------------------

test("goods returned before the invoice named its receipt line cannot go back again", async () => {
  const s = received();
  const pi = await billLines(s, [{ qty: 10, price: 1000, linked: false }]);
  await issue(await sentBack(s, pi));
  await ok("PUT", `/api/purchase-invoices/${pi.id}`, { items: lines(s) });
  await refused("POST", "/api/purchase-returns", { purchaseInvoiceId: pi.id, items: await sourceLines(pi) }, /exceed what was invoiced \(10, already returned 10\)/);
  assert.equal(ledger(s), 0);
});

test("a return line takes its goods from the invoice line it names, and must name one", async () => {
  const s = received();
  const pi = await bill(s);
  const other = await bill(received());
  const bare = { materialCode: s.code, materialName: "Foam", quantity: 10, unitCostSen: 1000 };
  await refused("POST", "/api/purchase-returns", { purchaseInvoiceId: pi.id, items: [bare] }, /not on this invoice/);
  const [foreign] = await sourceLines(other);
  await refused("POST", "/api/purchase-returns", { purchaseInvoiceId: pi.id, items: [foreign] }, /not on this invoice/);
  const [own] = await sourceLines(pi);
  const { id } = await ok("POST", "/api/purchase-returns", { purchaseInvoiceId: pi.id, items: [{ ...bare, materialCode: "OTHER", purchaseInvoiceItemId: own.purchaseInvoiceItemId }] });
  assert.deepEqual({ ...one(`SELECT material_code AS code, grn_item_id AS line FROM purchase_return_items WHERE purchase_return_id = '${id}'`) }, { code: s.code, line: s.line });
  await refused("POST", "/api/purchase-returns", { purchaseInvoiceId: pi.id, items: [own] }, /exceed what was/);
});

// --- numbers ---------------------------------------------------------------------

test("documents for different suppliers saved in the same instant each get their own number", async () => {
  const made = [];
  for (let i = 0; i < 6; i++) {
    const s = received();
    made.push({ s, pi: await bill(s) });
  }
  const bodies = [];
  for (const { pi } of made) bodies.push({ purchaseInvoiceId: pi.id, items: await sourceLines(pi) });
  const saved = await Promise.all(bodies.map((b) => call("POST", "/api/purchase-returns", b)));
  assert.deepEqual(saved.map((r) => r.status), made.map(() => 200), JSON.stringify(saved.map((r) => [r.body, r.errors])));
  assert.equal(new Set(saved.map((r) => r.body.data.returnNo)).size, made.length);
  for (const [i, r] of saved.entries()) {
    await ok("POST", `/api/purchase-returns/${r.body.data.id}/confirm`);
    made[i].s.returns.push(r.body.data.id);
  }
  const issued = await Promise.all(saved.map((r) => call("POST", `/api/purchase-returns/${r.body.data.id}/issue-dn`)));
  assert.deepEqual(issued.map((r) => r.status), made.map(() => 200), JSON.stringify(issued.map((r) => [r.body, r.errors])));
  assert.equal(new Set(issued.map((r) => r.body.data.noteNumber)).size, made.length);
  for (const { s } of made) assert.deepEqual([balance(s), ledger(s)], [-10000, 0]);
});

// --- the invoice's amount and the ledger ------------------------------------------

test("a posted invoice's amount moves only with its lines, and the ledger with it", async () => {
  const s = received();
  const pi = await bill(s);
  const id = await sentBack(s, pi, { quantity: 4 });
  await issue(id);
  await refused("PUT", `/api/purchase-invoices/${pi.id}`, { amountSen: 100 }, /comes from its lines/);
  await refused("PUT", `/api/purchase-invoices/${pi.id}`, { amountSen: 100, status: "PAID" }, /comes from its lines/);
  // Its own amount sent back unchanged is no change.
  await ok("PUT", `/api/purchase-invoices/${pi.id}`, { amountSen: 10000, remarks: "checked" });
  await nightly();
  assert.deepEqual([balance(s), ledger(s)], [6000, 6000]);
  // The status sent along unchanged does not skip the correction.
  await ok("PUT", `/api/purchase-invoices/${pi.id}`, { status: "CONFIRMED", items: lines(s, 5) });
  await nightly();
  assert.deepEqual([balance(s), ledger(s)], [1000, 1000]);
});

test("an edited invoice cancels to nothing, restores to its edited amount, and re-sync finds nothing to move", async () => {
  for (const [qty, sen] of [[6, 6000], [10, 10000]]) {
    const s = received();
    const pi = await bill(s, { qty: qty === 6 ? 10 : 6 });
    await ok("PUT", `/api/purchase-invoices/${pi.id}`, { items: lines(s, qty) });
    const sync = await ok("POST", `/api/purchase-invoices/${pi.id}/resync-gl?dryRun=true`);
    assert.deepEqual([sync.alreadyInSync, ledger(s)], [true, sen]);
    for (let i = 0; i < 2; i++) {
      await cancel(pi);
      await nightly();
      assert.deepEqual([balance(s), ledger(s)], [0, 0]);
      assert.ok(legsOf(s).every((l) => Number(l.owed) === 0));
      await ok("POST", `/api/purchase-invoices/${pi.id}/unvoid`);
      await nightly();
      assert.deepEqual([balance(s), ledger(s)], [sen, sen]);
    }
  }
});
