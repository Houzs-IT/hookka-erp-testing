// An invoice stays correctable after its goods went back, a confirmed invoice bills nothing that is not in, every
// receipt line is billed for what live invoice lines on it say, and decimals add up. Through the real routes on a real
// Postgres. Invented data only.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { wholeApp } from "./_app.mjs";
import { purchasing } from "./_purchase.mjs";

const app = wholeApp();
after(() => app.db.raw.close?.());
const { one, all, ok, refused, call, ordered, receive, line, invoice, draft, confirm, bill, cancel, fromInvoice, offReceipt, sendBack, note, stock, linesOf, billedOn, ledger } = purchasing(app);

const later = (ms) => new Promise((r) => setTimeout(r, ms));
const url = (pi) => `/api/purchase-invoices/${pi.id}`;
const restore = (pi) => ok("POST", `${url(pi)}/unvoid`);
const said = (res) => JSON.stringify(res.map((r) => [r.status, r.body?.error, r.errors]));
const fine = (res) => { for (const r of res) assert.ok(r.status < 300 || r.status === 409, said(res)); };
/** The invoice's lines as the edit screen sends them back, changed by `over`. */
const asScreen = async (pi, over = {}) => (await ok("GET", url(pi))).items.map((it) => ({ ...it, ...over }));
const save = async (pi, over) => ok("PUT", url(pi), { items: await asScreen(pi, over) });
const owedPieces = (s) => Number(one(`SELECT COALESCE(SUM(i.qty), 0) AS q FROM purchase_invoice_items i JOIN purchase_invoices p ON p.id = i.pi_id WHERE p.supplier_id = '${s.sup}' AND p.status NOT IN ('CANCELLED', 'DRAFT')`).q);
const grnOf = (id) => one(`SELECT grn_id AS id FROM grn_items WHERE id = ${id}`).id;

/** Every receipt line is billed for exactly what live invoice lines on it say, with nothing left over. */
function linked(s, why = "") {
  for (const r of all(`SELECT gi.id, COALESCE(gi.invoiced_qty, 0) AS billed, gi.accepted_qty AS got,
      (SELECT COALESCE(SUM(i.qty), 0) FROM purchase_invoice_items i JOIN purchase_invoices p ON p.id = i.pi_id WHERE i.grn_item_id = gi.id::text AND p.status <> 'CANCELLED') AS live
      FROM grn_items gi JOIN grns g ON g.id = gi.grn_id WHERE g.supplier_id = '${s.sup}'`)) {
    assert.ok(Math.abs(Number(r.billed) - Number(r.live)) < 1e-9, `${why} ${JSON.stringify(r)}`);
    if (Number(r.live) === 0) assert.equal(Number(r.billed), 0, why);
    assert.ok(Number(r.billed) <= Number(r.got), `${why} ${JSON.stringify(r)}`);
  }
}
/** An order for one item on two lines. */
function twoLines(a, b) {
  const s = ordered(a);
  app.db.raw.exec(`INSERT INTO purchase_order_items (id, purchase_order_id, material_code, material_name, quantity, unit_price_sen, total_sen, received_qty)
    VALUES ('poi${s.k}b', '${s.po}', '${s.code}', 'Foam ${s.k}', ${b}, 1000, ${b * 1000}, 0)`);
  return s;
}

// --- goods went back from an invoice that billed an over-receipt ------------

test("the price can still be corrected after goods went back, with and without a debit note", async () => {
  for (const [qty, got, back] of [[10, 11, 1], [10, 11, 4], [100, 105, 5], [100, 110, 1]]) {
    for (const withNote of [true, false]) {
      const s = ordered(qty);
      await receive(s, got);
      const pi = await bill(s, [line(s, got)]);
      const ret = await sendBack(await fromInvoice(pi, back));
      if (withNote) await note(ret);
      await save(pi, { unitPriceSen: 1100 });
      assert.equal(owedPieces(s), got);
      assert.equal(ledger(s), got * 1100 - (withNote ? back * 1000 : 0));
      linked(s);
    }
  }
});

test("cancelled and restored after goods went back; or billed again in full", async () => {
  const s = ordered();
  await receive(s, 11);
  const pi = await bill(s, [line(s, 11)]);
  await sendBack(await fromInvoice(pi, 4));
  await cancel(pi);
  await restore(pi);
  assert.equal(ledger(s), 11000);
  linked(s);
  await cancel(pi);
  const again = await bill(s, [line(s, 11)]);
  await refused("POST", `${url(pi)}/unvoid`, undefined, /./);
  await save(again, { unitPriceSen: 1100 });
  assert.equal(ledger(s), 12100);
  linked(s);
});

test("another invoice on the same order can be corrected as well", async () => {
  const s = ordered();
  await receive(s, 11);
  const [a, b] = [await bill(s, [line(s, 6)]), await bill(s, [line(s, 5)])];
  await note(await sendBack(await fromInvoice(a, 2)));
  await save(b, { unitPriceSen: 900 });
  assert.equal(ledger(s), 6000 - 2000 + 4500);
});

test("unchanged: a new bill above what came in is refused after a return, with and without a replacement", async () => {
  const s = ordered();
  const r = await receive(s, 11);
  const pi = await bill(s, [line(s, 11)]);
  await sendBack(await fromInvoice(pi, 4));
  await refused("POST", "/api/purchase-invoices", invoice(s, [line(s, 1)]), /the PO allows 11 and 11 is already invoiced/);
  await refused("PUT", url(pi), { items: [line(s, 12, { grnItemId: r.line })] }, /./);
  await later(5);
  await receive(s, 4);
  await refused("POST", "/api/purchase-invoices", invoice(s, [line(s, 1)]), /the PO allows 11 and 11 is already invoiced/);
  await save(pi, { unitPriceSen: 1100 });
});

test("unchanged: once only the kept goods are billed again, the returned ones cannot be billed on top", async () => {
  const s = ordered();
  await receive(s, 11);
  const pi = await bill(s, [line(s, 11)]);
  await sendBack(await fromInvoice(pi, 1));
  await cancel(pi);
  await bill(s, [line(s, 10)]);
  await refused("POST", "/api/purchase-invoices", invoice(s, [line(s, 1)]), /Bill at most 0/);
  await refused("POST", `${url(pi)}/unvoid`, undefined, /./);
});

test("the price saved while goods go back: both are kept, or one is told", async () => {
  for (let i = 0; i < 39; i++) {
    const s = ordered();
    await receive(s, 11);
    const pi = await bill(s, [line(s, 11)]);
    const [items, body] = [await asScreen(pi, { unitPriceSen: 1100 }), await fromInvoice(pi, 4)];
    const go = [() => call("PUT", url(pi), { items }), () => call("POST", "/api/purchase-returns", body)];
    if (i % 2) go.reverse();
    const res = await Promise.all([go[0](), later(i % 13).then(go[1])]);
    fine(res);
    const edit = res[i % 2];
    assert.ok(edit.status < 300 || !/exceeds PO|too many/.test(edit.body.error), said(res));
    await save(pi, { unitPriceSen: 1200 });
    assert.equal(ledger(s), 13200, said(res));
    linked(s, said(res));
  }
});

// --- one invoice line received over several order lines ---------------------

test("one invoice line over two order lines: each receipt line has its part, and a void lets the receipt go", async () => {
  const s = twoLines(6, 5);
  const pi = await bill(s, [line(s, 11, { taxSen: 101 })]);
  const lines = linesOf(pi);
  assert.deepEqual(lines.map((l) => [l.qty, l.sen]), [[6, 6000], [5, 5000]]);
  assert.ok(lines.every((l) => l.line));
  assert.equal(Number(one(`SELECT SUM(tax_sen) AS n FROM purchase_invoice_items WHERE pi_id = '${pi.id}'`).n), 101);
  assert.equal(stock(s), 11);
  linked(s);
  const grn = grnOf(lines[0].line);
  const no = one(`SELECT pi_no AS no FROM purchase_invoices WHERE id = '${pi.id}'`).no;
  await refused("POST", `/api/grn/${grn}/cancel`, {}, new RegExp(`\\(${no}\\)`));
  await cancel(pi);
  linked(s);
  await restore(pi);
  linked(s);
  await cancel(pi);
  await ok("POST", `/api/grn/${grn}/cancel`, {});
  assert.equal(stock(s), 0);
});

test("the same with part received by hand, and the whole invoice can go back", async () => {
  const s = twoLines(6, 5);
  await receive(s, 2);
  const pi = await bill(s, [line(s, 11)]);
  assert.deepEqual(linesOf(pi).map((l) => l.qty), [5, 4, 2]);
  assert.ok(linesOf(pi).every((l) => l.line));
  linked(s);
  await sendBack(await fromInvoice(pi, 11));
  assert.equal(stock(s), 0);
});

test("billed over two order lines while part is received by hand", async () => {
  for (let i = 0; i < 39; i++) {
    const s = twoLines(6, 5);
    const [made, got] = await Promise.all([
      later(Math.max(0, 6 - (i % 13))).then(() => call("POST", "/api/purchase-invoices", { ...invoice(s, [line(s, 11)]), status: "CONFIRMED" })),
      later(Math.max(0, (i % 13) - 6)).then(() => receive(s, 2).then(() => ({ status: 201 }), (e) => ({ status: 409, body: { error: String(e) } }))),
    ]);
    assert.ok(made.status < 300, said([made, got]));
    linked(s, said([made, got]));
    assert.ok(linesOf(made.body.data).every((l) => l.line), said([made, got]));
    await cancel(made.body.data);
    linked(s, said([made, got]));
  }
});

// --- a line added to a confirmed invoice ------------------------------------

const NOT_IN = /6 of these have not been received yet, so they can't be added to a confirmed invoice\. Nothing was saved\. Take them off this invoice and bill them on a new invoice, or make a goods receipt for them first and then add them here\./;

test("a line added to a confirmed invoice for goods that never came is refused; both ways out work", async () => {
  for (const byHand of [true, false]) {
    const s = ordered();
    const pi = await bill(s, [line(s, 4)]);
    const kept = await asScreen(pi);
    await refused("PUT", url(pi), { items: [...kept, line(s, 6)] }, NOT_IN);
    assert.deepEqual([owedPieces(s), stock(s), ledger(s)], [4, 4, 4000]);
    if (byHand) {
      const r = await receive(s, 6);
      await ok("PUT", url(pi), { items: [...kept, line(s, 6)] });
      assert.equal(billedOn(r.line), 6);
    } else await bill(s, [line(s, 6)]);
    assert.deepEqual([owedPieces(s), stock(s), ledger(s)], [10, 10, 10000]);
    linked(s);
  }
});

test("a line replaced by an added one is on the receipt again, so that receipt stays while it is billed", async () => {
  const s = ordered(11);
  const r = await receive(s, 6);
  const pi = await bill(s);
  const kept = (await asScreen(pi)).filter((it) => it.grnItemId !== r.line);
  assert.equal(kept.length, 1);
  await ok("PUT", url(pi), { items: [...kept, line(s, 6)] });
  assert.equal(billedOn(r.line), 6);
  linked(s);
  await cancel(pi);
  await ok("POST", `/api/grn/${r.grn}/cancel`, {});
  await refused("POST", `${url(pi)}/unvoid`, undefined, /was cancelled, so the invoice can't be restored/);
  assert.equal(ledger(s), 0);
});

test("goods that went back are not billed by adding a line", async () => {
  const s = ordered();
  const r = await receive(s, 10);
  const pi = await bill(s, [line(s, 8)]);
  await sendBack(offReceipt(s, r, 2));
  await refused("PUT", url(pi), { items: [...(await asScreen(pi)), line(s, 2)] }, /2 of these have not been received yet/);
});

test("unchanged: added lines for a fee and for goods that are not a raw material", async () => {
  const s = ordered();
  const pi = await bill(s, [line(s, 4)]);
  await ok("PUT", url(pi), { items: [...(await asScreen(pi)), { materialName: "Transport", qty: 1, unitPriceSen: 500, lineType: "FEE" }] });
  assert.equal(ledger(s), 4500);
  const t = ordered();
  app.db.raw.exec(`DELETE FROM raw_materials WHERE id = 'rm${t.k}'`);
  const other = await bill(t, [line(t, 4)]);
  await ok("PUT", url(other), { items: [...(await asScreen(other)), line(t, 6)] });
  assert.equal(ledger(t), 10000);
});

test("unchanged: a confirmed invoice from before receipts were linked keeps its lines; only more is refused", async () => {
  const s = ordered();
  const pi = await bill(s, [line(s, 4)]);
  app.db.raw.exec(`UPDATE purchase_invoice_items SET grn_item_id = NULL WHERE pi_id = '${pi.id}';
    DELETE FROM grns WHERE id = 'grn-pi-${pi.id}'; UPDATE purchase_order_items SET received_qty = 0 WHERE id = '${s.poItem}'`);
  await save(pi, { unitPriceSen: 1100 });
  assert.equal(ledger(s), 4400);
  await save(pi, { qty: 3 });
  await refused("PUT", url(pi), { items: await asScreen(pi, { qty: 9 }) }, NOT_IN);
});

test("a line added while its goods are received: on that receipt, or refused", async () => {
  // Both answers, in a fixed order; which of them a race below ends in depends on the machine's speed.
  const f = ordered();
  const fixed = await bill(f, [line(f, 4)]);
  const more = [...(await asScreen(fixed)), line(f, 6)];
  await refused("PUT", url(fixed), { items: more }, NOT_IN);
  await receive(f, 6);
  await ok("PUT", url(fixed), { items: more });
  assert.deepEqual([stock(f), ledger(f)], [10, 10000]);
  linked(f);
  for (let i = 0; i < 52; i++) {
    const s = ordered();
    const pi = await bill(s, [line(s, 4)]);
    const items = [...(await asScreen(pi)), line(s, 6)];
    const go = [() => call("PUT", url(pi), { items }), () => receive(s, 6).then(() => ({ status: 201 }))];
    if (i % 2) go.reverse();
    const res = await Promise.all([go[0](), later(i % 13).then(go[1])]);
    fine(res);
    assert.equal(stock(s), 10);
    linked(s, said(res));
    assert.equal(all(`SELECT 1 FROM purchase_invoice_items WHERE pi_id = '${pi.id}' AND grn_item_id IS NULL`).length, 0, said(res));
    assert.equal(ledger(s), owedPieces(s) * 1000, said(res));
  }
});

test("the same goods added to two confirmed invoices at once: one has them", async () => {
  for (let i = 0; i < 39; i++) {
    const s = ordered(20);
    const [a, b] = [await bill(s, [line(s, 4)]), await bill(s, [line(s, 4)])];
    await receive(s, 6);
    const items = [[...(await asScreen(a)), line(s, 6)], [...(await asScreen(b)), line(s, 6)]];
    const res = await Promise.all([call("PUT", url(a), { items: items[0] }), later(i % 13).then(() => call("PUT", url(b), { items: items[1] }))]);
    fine(res);
    assert.equal(res.filter((r) => r.status < 300).length, 1, said(res));
    assert.deepEqual([owedPieces(s), stock(s), ledger(s)], [14, 14, 14000], said(res));
    linked(s, said(res));
  }
});

// --- quantities with decimals -----------------------------------------------

const PARTS = [[5.1, 0.4], [1, 0.9], [18.3, 0.2], [7.3, 4.2], [2.3, 1.1], [30.1, 12.7], [9.7, 3.4], [100.1, 33.3]];
const minus = (a, b) => Number((a - b).toFixed(6));

test("decimals: the exact rest of an order can be billed, saved again, cancelled and restored", async () => {
  for (const [qty, first] of PARTS) {
    for (const byHand of [false, true]) {
      const s = ordered(qty);
      if (byHand) await receive(s, first);
      const a = await bill(s, [line(s, first)]);
      const b = await bill(s, [line(s, minus(qty, first))]);
      for (const pi of [a, b]) {
        await save(pi);
        await cancel(pi);
        linked(s, `${qty} ${first}`);
        await restore(pi);
      }
      linked(s, `${qty} ${first}`);
      assert.equal(one(`SELECT status FROM purchase_orders WHERE id = '${s.po}'`).status, "RECEIVED", `${qty} ${first}`);
      assert.ok(Math.abs(stock(s) - qty) < 1e-9);
      for (const pi of [a, b]) await cancel(pi);
      for (const { id } of all(`SELECT id FROM grns WHERE supplier_id = '${s.sup}'`)) await ok("POST", `/api/grn/${id}/cancel`, {});
      assert.equal(Number(one(`SELECT received_qty AS q FROM purchase_order_items WHERE id = '${s.poItem}'`).q), 0);
    }
  }
});

test("decimals: one invoice over a hand receipt and its own, saved again and restored", async () => {
  for (const [qty, hand] of PARTS) {
    const s = ordered(qty);
    await receive(s, hand);
    const pi = await bill(s);
    await save(pi);
    await cancel(pi);
    await restore(pi);
    linked(s, `${qty} ${hand}`);
  }
});

test("decimals: a receipt stored as 18.099999999999998 before is billed, and let go, as 18.1", async () => {
  const s = ordered(18.3);
  const r = await receive(s, 18.1);
  app.db.raw.exec(`UPDATE grn_items SET accepted_qty = 18.099999999999998 WHERE id = ${r.line}`);
  const pi = await bill(s, [line(s, 18.1)]);
  await save(pi);
  await cancel(pi);
  await restore(pi);
  await cancel(pi);
  assert.equal(billedOn(r.line), 0);
  app.db.raw.exec(`UPDATE grn_items SET invoiced_qty = 0.0000000000000004 WHERE id = ${r.line}`);
  await ok("POST", `/api/grn/${r.grn}/cancel`, {});
});

test("decimals: two exact parts billed at the same moment, and cancelled at the same moment", async () => {
  for (let i = 0; i < 39; i++) {
    const [qty, first] = PARTS[i % PARTS.length];
    const s = ordered(qty);
    const r = await receive(s, qty);
    const pis = [await draft(s, [line(s, first)]), await draft(s, [line(s, minus(qty, first))])];
    const res = await Promise.all([confirm(pis[0]), later(i % 13).then(() => confirm(pis[1]))]);
    assert.equal(res.length, 2);
    linked(s, `${qty} ${first}`);
    assert.equal(billedOn(r.line), qty);
    await Promise.all([cancel(pis[0]), later(i % 13).then(() => cancel(pis[1]))]);
    assert.equal(billedOn(r.line), 0);
    await ok("POST", `/api/grn/${r.grn}/cancel`, {});
  }
});
