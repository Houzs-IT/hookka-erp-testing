// An order is billed once, for goods that are in stock, whoever saves first: confirm against edit, against another
// draft, against a restore, against a receipt being saved or cancelled. Two requests come within 0 to 12 ms. Through
// the real routes on a real Postgres. Invented data only.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { wholeApp } from "./_app.mjs";
import { purchasing } from "./_purchase.mjs";

const app = wholeApp();
after(() => app.db.raw.close?.());
const { one, all, ok, refused, call, ordered, receive, received, line, invoice, draft, confirm, bill, cancel, fromInvoice, offReceipt, sendBack, stock, linesOf, billedOn, ledger } = purchasing(app);

const later = (ms) => new Promise((r) => setTimeout(r, ms));
const url = (pi) => `/api/purchase-invoices/${pi.id}`;
const confirmed = (pi) => call("PUT", url(pi), { status: "CONFIRMED" });
const restored = (pi) => call("POST", `${url(pi)}/unvoid`);
const edited = (s, pi, qty) => call("PUT", url(pi), { items: [line(s, qty)] });
const said = (res) => JSON.stringify(res.map((r) => [r.status, r.body?.error, r.errors]));
const number = (table, col, id) => one(`SELECT ${col} AS no FROM ${table} WHERE id = '${id}'`).no;

/** Every receipt line is billed for exactly what live invoice lines on it say. */
function linked(s, why = "") {
  for (const r of all(`SELECT gi.id, COALESCE(gi.invoiced_qty, 0) AS billed, gi.accepted_qty AS got,
      (SELECT COALESCE(SUM(i.qty), 0) FROM purchase_invoice_items i JOIN purchase_invoices p ON p.id = i.pi_id WHERE i.grn_item_id = gi.id::text AND p.status <> 'CANCELLED') AS live
      FROM grn_items gi JOIN grns g ON g.id = gi.grn_id WHERE g.supplier_id = '${s.sup}'`)) {
    assert.equal(Number(r.billed), Number(r.live), `${why} ${JSON.stringify(r)}`);
    assert.ok(Number(r.billed) <= Number(r.got), `${why} ${JSON.stringify(r)}`);
  }
}
const owedPieces = (s) => Number(one(`SELECT COALESCE(SUM(i.qty), 0) AS q FROM purchase_invoice_items i JOIN purchase_invoices p ON p.id = i.pi_id WHERE p.supplier_id = '${s.sup}' AND p.status NOT IN ('CANCELLED', 'DRAFT')`).q);
const fine = (res) => { for (const r of res) assert.ok(r.status < 300 || r.status === 409, said(res)); };

test("confirmed and edited at the same time: the receipt is billed for what the invoice says", async () => {
  for (let i = 0; i < 52; i++) {
    const s = ordered();
    const pi = await draft(s);
    const res = await Promise.all([confirmed(pi), later(i % 13).then(() => edited(s, pi, 6))]);
    fine(res);
    linked(s, said(res));
    const { st, sen } = one(`SELECT status AS st, amount_sen AS sen FROM purchase_invoices WHERE id = '${pi.id}'`);
    assert.equal(ledger(s), st === "CONFIRMED" ? Number(sen) : 0, said(res));
    if (st === "CONFIRMED") assert.ok(stock(s) >= owedPieces(s), said(res));
  }
});

test("saved confirmed and edited while its receipt is made: the same", async () => {
  for (let i = 0; i < 26; i++) {
    const s = ordered();
    const making = call("POST", "/api/purchase-invoices", { ...invoice(s), status: "CONFIRMED" });
    let id;
    for (let k = 0; !id && k < 200; k++) {
      await later(1);
      id = one(`SELECT id FROM purchase_invoices WHERE supplier_id = '${s.sup}'`)?.id;
    }
    await later(i % 13);
    const res = [await edited(s, { id }, 6), await making];
    fine(res);
    linked(s, said(res));
    assert.ok(stock(s) >= owedPieces(s), said(res));
  }
});

const TOO_MANY = /order PO-TEST-\d+ allows 10 to be billed, and 10 are already billed on [^,]+, so 10 on this invoice is too many\. Nothing was saved\./;

test("a draft left over from before cannot bill the order a second time", async () => {
  const s = ordered();
  const first = await bill(s);
  await cancel(first);
  const second = await draft(s);
  await ok("POST", `${url(first)}/unvoid`);
  await refused("PUT", url(second), { status: "CONFIRMED" }, TOO_MANY);
  await refused("PUT", url(second), { status: "CONFIRMED" }, /delete it/);
  assert.equal(ledger(s), 10000);
  await cancel(first);
  await confirm(second);
  await refused("POST", `${url(first)}/unvoid`, undefined, /too many|billed by another invoice|already/i);
  assert.equal(owedPieces(s), 10);
  assert.equal(ledger(s), 10000);
  linked(s);
});

test("the message says how many are left when some are", async () => {
  const s = ordered();
  const first = await bill(s, [line(s, 4)]);
  await cancel(first);
  const second = await draft(s);
  await ok("POST", `${url(first)}/unvoid`);
  await refused("PUT", url(second), { status: "CONFIRMED" }, /4 are already billed on .*Lower it to 6, then confirm it/);
  await ok("PUT", url(second), { status: "CONFIRMED", items: [line(s, 6)] });
  assert.equal(owedPieces(s), 10);
  assert.equal(stock(s), 10);
});

test("two drafts made at the same moment, confirmed at the same moment: the order is billed once", async () => {
  let both = 0;
  for (let i = 0; i < 39; i++) {
    const s = ordered();
    const made = await Promise.all([1, 2].map(() => call("POST", "/api/purchase-invoices", invoice(s))));
    const pis = made.filter((r) => r.status < 300).map((r) => r.body.data);
    if (pis.length < 2) continue;
    both++;
    const res = await Promise.all([confirmed(pis[0]), later(i % 13).then(() => confirmed(pis[1]))]);
    fine(res);
    assert.equal(res.filter((r) => r.status < 300).length, 1, said(res));
    assert.equal(ledger(s), 10000, said(res));
    assert.equal(stock(s), 10);
    linked(s, said(res));
  }
  assert.ok(both > 5, `two drafts were made only ${both} times`);
});

test("a draft confirmed and the older invoice restored at the same moment: the order is billed once", async () => {
  for (let i = 0; i < 39; i++) {
    const s = ordered();
    const first = await bill(s);
    await cancel(first);
    const second = await draft(s);
    const go = [() => confirmed(second), () => restored(first)];
    if (i % 2) go.reverse();
    const res = await Promise.all([go[0](), later(i % 13).then(go[1])]);
    fine(res);
    assert.equal(res.filter((r) => r.status < 300).length, 1, said(res));
    assert.equal(ledger(s), 10000, said(res));
    linked(s, said(res));
  }
});

test("two confirmed invoices edited up at the same moment do not pass the order together", async () => {
  for (let i = 0; i < 26; i++) {
    const s = ordered();
    await receive(s, 11);
    const [a, b] = [await bill(s, [line(s, 3)]), await bill(s, [line(s, 3)])];
    const res = await Promise.all([edited(s, a, 7), later(i % 13).then(() => edited(s, b, 7))]);
    for (const r of res) assert.ok(r.status < 300 || r.status === 409 || r.status === 400, said(res));
    assert.ok(owedPieces(s) <= 11, said(res));
    linked(s, said(res));
  }
});

test("unchanged: goods received over the order can all be billed, in parts and through drafts", async () => {
  const s = ordered();
  await receive(s, 11);
  const a = await draft(s, [line(s, 5)]);
  const b = await draft(s, [line(s, 6)]);
  await confirm(a);
  await confirm(b);
  assert.equal(owedPieces(s), 11);
  assert.equal(stock(s), 11);
  await cancel(a);
  await ok("POST", `${url(a)}/unvoid`);
  assert.equal(owedPieces(s), 11);
});

test("unchanged: drafts with decimals that add up to the order are confirmed in any order", async () => {
  const s = ordered(1);
  const [a, b, c] = [await draft(s, [line(s, 0.02)]), await draft(s, [line(s, 0.17)]), await draft(s, [line(s, 0.81)])];
  for (const pi of [b, c, a]) await confirm(pi);
  assert.ok(Math.abs(owedPieces(s) - 1) < 1e-9);
});

const GONE = /^The goods receipt for this invoice \(\S+\) was cancelled, so the invoice can't be restored\. Bill the order again on a new invoice instead\.$/;

test("an invoice whose goods receipt was cancelled is not restored; the order is billed again", async () => {
  for (const byHand of [false, true]) {
    const s = ordered();
    if (byHand) await receive(s, 10);
    const pi = await bill(s);
    await cancel(pi);
    const { id } = one(`SELECT id FROM grns WHERE supplier_id = '${s.sup}'`);
    await ok("POST", `/api/grn/${id}/cancel`, {});
    assert.equal(stock(s), 0);
    await refused("POST", `${url(pi)}/unvoid`, undefined, GONE);
    assert.equal(ledger(s), 0);
    const again = await bill(s);
    assert.equal(stock(s), 10);
    assert.equal(ledger(s), 10000);
    assert.ok(linesOf(again).every((l) => l.line));
    linked(s);
  }
});

test("unchanged: an invoice is restored while its receipt stands, with and without an order", async () => {
  for (const s of [ordered(), received()]) {
    const pi = await bill(s);
    await cancel(pi);
    await ok("POST", `${url(pi)}/unvoid`);
    assert.equal(ledger(s), 10000);
    linked(s);
  }
});

test("an invoice restored while its receipt is cancelled: never owed without the goods", async () => {
  for (let i = 0; i < 39; i++) {
    const s = ordered();
    const pi = await bill(s);
    await cancel(pi);
    const { id } = one(`SELECT id FROM grns WHERE supplier_id = '${s.sup}'`);
    const go = [() => restored(pi), () => call("POST", `/api/grn/${id}/cancel`, {})];
    if (i % 2) go.reverse();
    const res = await Promise.all([go[0](), later(i % 13).then(go[1])]);
    fine(res);
    assert.equal(res.filter((r) => r.status < 300).length, 1, said(res));
    assert.equal(ledger(s), stock(s) * 1000, said(res));
    assert.equal(Number(one(`SELECT received_qty AS q FROM purchase_order_items WHERE id = '${s.poItem}'`).q), stock(s));
    linked(s, said(res));
  }
});

test("a confirmed invoice billed for more takes the extra from the order's other receipt", async () => {
  const s = ordered();
  const r1 = await receive(s, 5);
  const r2 = await receive(s, 5);
  const pi = await bill(s, [line(s, 4)]);
  assert.deepEqual(linesOf(pi), [{ qty: 4, line: r1.line, sen: 4000 }]);
  // As the screen sends it: the line with the receipt it was linked to.
  await ok("PUT", url(pi), { items: [line(s, 8, { grnItemId: r1.line, taxSen: 100 })] });
  assert.deepEqual(linesOf(pi).map((l) => [l.qty, l.line]), [[5, r1.line], [3, r2.line]]);
  assert.equal(linesOf(pi).reduce((n, l) => n + l.sen, 0), 8000);
  assert.equal(Number(one(`SELECT SUM(tax_sen) AS n FROM purchase_invoice_items WHERE pi_id = '${pi.id}'`).n), 100);
  assert.deepEqual([billedOn(r1.line), billedOn(r2.line)], [5, 3]);
  assert.equal(stock(s), 10);
  linked(s);
});

test("more than the receipts hold is refused, and the message says what to do with the rest", async () => {
  const s = ordered();
  const r = await receive(s, 5);
  const pi = await bill(s, [line(s, 4)]);
  await refused("PUT", url(pi), { items: [line(s, 8, { grnItemId: r.line })] }, /Keep this line at 5, and bill the rest on a new invoice/);
  assert.deepEqual(linesOf(pi).map((l) => l.qty), [4]);
  await ok("PUT", url(pi), { items: [line(s, 5, { grnItemId: r.line })] });
  await bill(s, [line(s, 5)]);
  assert.equal(stock(s), 10);
  linked(s);
});

test("goods that are not a raw material: a replacement that came is recognised", async () => {
  const s = ordered(20);
  app.db.raw.exec(`DELETE FROM raw_materials WHERE id = 'rm${s.k}'`);
  const r = await receive(s, 10);
  await sendBack(offReceipt(s, r, 4));
  await refused("POST", "/api/purchase-invoices", { ...invoice(s), status: "CONFIRMED" }, /receive|replacement/i);
  await later(5);
  await receive(s, 4);
  const pi = await ok("POST", "/api/purchase-invoices", { ...invoice(s), status: "CONFIRMED" });
  assert.equal(linesOf(pi).reduce((n, l) => n + l.qty, 0), 20);
  assert.equal(ledger(s), 20000);
  linked(s);
});

test("goods that are not a raw material: a receipt drafted before the return and posted after it is the replacement", async () => {
  const s = ordered(20);
  app.db.raw.exec(`DELETE FROM raw_materials WHERE id = 'rm${s.k}'`);
  const r = await receive(s, 10);
  const late = await ok("POST", "/api/grn", {
    poId: s.po, supplierId: s.sup, supplierName: `Foam Co ${s.k}`, receiveDate: "2026-12-02", status: "DRAFT", arrival_state: "ARRIVED",
    items: [{ poItemIndex: 0, poItemId: s.poItem, materialCode: s.code, materialName: `Foam ${s.k}`, orderedQty: 20, receivedQty: 4, acceptedQty: 4, rejectedQty: 0, unitPrice: 1000 }],
  });
  await sendBack(offReceipt(s, r, 4));
  await later(5);
  await ok("PUT", `/api/grn/${late.id}`, { status: "POSTED" });
  await ok("POST", "/api/purchase-invoices", { ...invoice(s), status: "CONFIRMED" });
  linked(s);
});

test("billed at the same moment as goods are received by hand: each receipt is billed for what it holds", async () => {
  let split = 0;
  for (const [qty, hand] of [[11, 6], [100, 3]]) {
    for (let i = 0; i < 39; i++) {
      const s = ordered(qty);
      const [made, got] = await Promise.all([
        later(Math.max(0, 6 - (i % 13))).then(() => call("POST", "/api/purchase-invoices", { ...invoice(s), status: "CONFIRMED" })),
        later(Math.max(0, (i % 13) - 6)).then(() => call("POST", "/api/grn", {
          poId: s.po, supplierId: s.sup, supplierName: `Foam Co ${s.k}`, receiveDate: "2026-12-02", arrival_state: "ARRIVED",
          items: [{ poItemIndex: 0, poItemId: s.poItem, materialCode: s.code, materialName: `Foam ${s.k}`, orderedQty: qty, receivedQty: hand, acceptedQty: hand, rejectedQty: 0, unitPrice: 1000 }],
        })),
      ]);
      const why = said([made, got]);
      fine([made]);
      assert.ok(got.status < 300 || got.status === 409 || got.status === 400, why);
      if (made.status >= 300) continue;
      linked(s, why);
      const pi = made.body.data;
      const lines = linesOf(pi);
      assert.ok(lines.every((l) => l.line), `${why} ${JSON.stringify(lines)}`);
      assert.equal(lines.reduce((n, l) => n + l.sen, 0), qty * 1000);
      if (lines.length > 1) split++;
      // The whole invoice can go back.
      if (i % 6 === 0) {
        await sendBack(await fromInvoice(pi, qty));
      }
    }
  }
  assert.ok(split > 5, `the two met only ${split} times`);
});

test("goods saved by hand while the invoice's receipt is being written: worked out again", async () => {
  app.db.raw.prepare("CREATE FUNCTION slow_receipt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id LIKE 'grn-pi-%' THEN PERFORM pg_sleep(0.15); END IF; RETURN NEW; END $$").run();
  app.db.raw.exec("CREATE TRIGGER slow_receipt BEFORE INSERT ON grns FOR EACH ROW EXECUTE FUNCTION slow_receipt()");
  try {
    // 3 more than 100 is within what an order line may be over; 6 more than 11 is not.
    for (const [qty, hand] of [[100, 3], [11, 6]]) {
      const s = ordered(qty);
      const making = call("POST", "/api/purchase-invoices", { ...invoice(s), status: "CONFIRMED" });
      await later(70);
      const r = await receive(s, hand);
      const made = await making;
      assert.ok(made.status < 300, said([made]));
      assert.deepEqual(linesOf(made.body.data).map((l) => l.qty), [qty - hand, hand].sort((a, b) => b - a));
      assert.equal(billedOn(r.line), hand);
      assert.equal(stock(s), qty);
      linked(s);
    }
  } finally {
    app.db.raw.exec("DROP TRIGGER slow_receipt ON grns");
  }
});

test("part of the order came in before the ERP had receipts: only the part on the invoice's own receipt is billed on it", async () => {
  const s = ordered(11);
  app.db.raw.exec(`UPDATE purchase_order_items SET received_qty = 6 WHERE id = '${s.poItem}'`);
  const pi = await bill(s);
  const own = one(`SELECT id FROM grn_items WHERE grn_id = 'grn-pi-${pi.id}'`).id;
  assert.deepEqual(linesOf(pi), [{ qty: 6, line: null, sen: 6000 }, { qty: 5, line: String(own), sen: 5000 }]);
  assert.equal(billedOn(own), 5);
  assert.equal(stock(s), 5);
  linked(s);
});

test("a receipt still billed names the invoices, also those that were not made from it, and says Void", async () => {
  const s = ordered();
  const r = await receive(s, 10);
  const [a, b] = [await bill(s, [line(s, 4)]), await bill(s, [line(s, 6)])];
  const nos = [a, b].map((pi) => number("purchase_invoices", "pi_no", pi.id)).sort();
  await refused("POST", `/api/grn/${r.grn}/cancel`, {}, new RegExp(`\\(${nos.join(", ")}\\).*Void (that invoice|those invoices) first`));
  await cancel(a);
  await refused("POST", `/api/grn/${r.grn}/cancel`, {}, new RegExp(`\\(${number("purchase_invoices", "pi_no", b.id)}\\).*Void that invoice first`));
  await cancel(b);
  await ok("POST", `/api/grn/${r.grn}/cancel`, {});
  assert.equal(stock(s), 0);
});
