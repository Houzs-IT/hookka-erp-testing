// Two people, or two clicks, on one purchase invoice within 0 to 12 ms. One save goes through on what it was worked
// out from; the other is told, and saves nothing. Through the real routes on a real Postgres. Invented data only.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { wholeApp } from "./_app.mjs";
import { purchasing } from "./_purchase.mjs";

const app = wholeApp();
after(() => app.db.raw.close?.());
const { one, all, ok, refused, call, ordered, received, line, invoice, draft, bill, cancel, fromInvoice, offReceipt, sendBack, note, billedOn, ledger } = purchasing(app);

const url = (pi) => `/api/purchase-invoices/${pi.id}`;
const edit = (qty) => (s, pi) => call("PUT", url(pi), { items: [line(s, qty)] });
const to = (status) => (_s, pi) => call("PUT", url(pi), { status });
const voided = (_s, pi) => call("POST", `${url(pi)}/void`);
const restored = (_s, pi) => call("POST", `${url(pi)}/unvoid`);
const deleted = (_s, pi) => call("DELETE", url(pi));
const synced = (_s, pi) => call("POST", `${url(pi)}/resync-gl?dryRun=false`);
const later = (ms) => new Promise((r) => setTimeout(r, ms));

const cancelled = async (s) => {
  const pi = await bill(s);
  await cancel(pi);
  return pi;
};
/** Confirmed, but its ledger entries say 10000 while the invoice says 6000. */
const outOfStep = async (s) => {
  const pi = await bill(s);
  app.db.raw.exec(`UPDATE purchase_invoices SET amount_sen = 6000 WHERE id = '${pi.id}'; UPDATE purchase_invoice_items SET line_total_sen = 6000, unit_price_sen = 600 WHERE pi_id = '${pi.id}'`);
  return pi;
};
const withNote = async (s) => {
  const pi = await bill(s);
  await note(await sendBack(await fromInvoice(pi, 4)));
  return pi;
};

/** What the supplier's ledger should say of the invoice as it is now, less its notes. */
function held(s, pi) {
  const row = one(`SELECT status AS st, amount_sen AS sen FROM purchase_invoices WHERE id = '${pi.id}'`);
  const notes = Number(one(`SELECT COALESCE(SUM(amount_sen), 0) AS n FROM supplier_debit_notes WHERE supplier_id = '${s.sup}'`)?.n ?? 0);
  const owed = !row || ["DRAFT", "CANCELLED"].includes(row.st) ? 0 : Number(row.sen);
  // Marked paid here posts no payment entry of its own, or takes the full amount off; twice would take it off twice.
  const paid = row?.st === "PAID" ? [owed - notes, -notes] : [owed - notes];
  assert.ok(paid.includes(ledger(s)), `ledger ${ledger(s)}, invoice ${JSON.stringify(row)}, notes ${notes}`);
  const billed = Number(one(`SELECT COALESCE(SUM(i.qty), 0) AS q FROM purchase_invoice_items i JOIN purchase_invoices p ON p.id = i.pi_id WHERE i.grn_item_id = '${s.line}' AND p.status <> 'CANCELLED'`).q);
  assert.equal(billedOn(s.line), billed, "the receipt line's billed quantity");
}

/** `single`: the second request can never follow the first, however late it comes. */
const pairs = [
  { name: "edited and cancelled", from: bill, a: edit(6), b: voided },
  { name: "cancelled and edited", from: bill, a: voided, b: edit(6), single: true },
  { name: "edited twice", from: bill, a: edit(6), b: edit(8) },
  { name: "edited twice after a debit note", from: withNote, a: edit(6), b: edit(8) },
  { name: "confirmed and edited", from: draft, a: to("CONFIRMED"), b: edit(6) },
  { name: "cancelled and marked paid", from: bill, a: voided, b: to("PAID"), single: true },
  { name: "marked paid twice", from: bill, a: to("PAID"), b: to("PAID") },
  { name: "edited and marked paid", from: bill, a: edit(6), b: to("PAID") },
  { name: "cancelled twice", from: bill, a: voided, b: voided, single: true },
  { name: "restored twice", from: cancelled, a: restored, b: restored, single: true },
  { name: "ledger synced twice", from: outOfStep, a: synced, b: synced },
  { name: "ledger synced and cancelled", from: outOfStep, a: synced, b: voided },
  { name: "deleted twice", from: draft, a: deleted, b: deleted, single: true },
];
for (const { name, from, a, b, single } of pairs) {
  test(`${name} at the same time: the loser is told, and the ledger holds the invoice as it ended up`, async () => {
    for (let i = 0; i < 39; i++) {
      const s = received();
      const pi = await from(s);
      const res = await Promise.all([a(s, pi), later(i % 13).then(() => b(s, pi))]);
      // A second click on Cancel or Restore that comes after the first was saved is answered "already", and saves nothing.
      const codes = res.map((r) => (r.body?.data?.alreadyVoid || r.body?.data?.alreadyLive ? 409 : r.status));
      for (const r of res) {
        // Deleted a moment ago is not found any more.
        assert.ok(r.status < 300 || r.status === 409 || (name === "deleted twice" && r.status === 404), `${codes} ${JSON.stringify(r.body)} ${r.errors.join(" | ")}`);
        if (r.status === 409) assert.match(r.body.error, /changed a moment ago|already|cancelled|void|only/i);
      }
      assert.ok(codes.some((c) => c < 300), String(codes));
      if (single) assert.equal(codes.filter((c) => c < 300).length, 1, String(codes));
      held(s, pi);
    }
  });
}

test("a payment recorded between the read and the save of an edit stops the edit", async () => {
  const s = received();
  const pi = await bill(s);
  const seen = one(`SELECT * FROM purchase_invoices WHERE id = '${pi.id}'`);
  const { invoiceUnchangedStatements, isInvoiceChanged } = await import("../../src/api/lib/pi-save-guard.ts");
  await app.db.batch(invoiceUnchangedStatements(app.db, seen));
  app.db.raw.exec(`UPDATE purchase_invoices SET paid_amount_sen = 500 WHERE id = '${pi.id}'`);
  await assert.rejects(app.db.batch(invoiceUnchangedStatements(app.db, seen)), isInvoiceChanged);
});

test("one receipt line on two invoice lines: their quantities are added up before anything is saved", async () => {
  const s = received();
  await refused("POST", "/api/purchase-invoices", invoice(s, [line(s, 6), line(s, 6)]), /requested 12 exceeds available 10/);
  await ok("POST", "/api/purchase-invoices", invoice(s, [line(s, 6), line(s, 4)]));
});

test("invoices saved at the same time each get their own number", async () => {
  for (let i = 0; i < 13; i++) {
    const suppliers = Array.from({ length: 4 }, () => received());
    const res = await Promise.all(suppliers.map((s, k) => later(k * (i % 5)).then(() => call("POST", "/api/purchase-invoices", { ...invoice(s), status: "CONFIRMED" }))));
    assert.deepEqual(res.map((r) => r.status < 300), [true, true, true, true], JSON.stringify(res.map((r) => [r.body, r.errors])));
    assert.equal(new Set(res.map((r) => r.body.data.piNo)).size, 4);
    for (const r of res) {
      const said = all(`SELECT DISTINCT description AS d FROM ledger_journal_entries WHERE source_id = '${r.body.data.id}'`);
      assert.ok(said.length > 0 && said.every((x) => x.d.includes(r.body.data.piNo)), JSON.stringify(said));
    }
  }
});

test("an imported number that is taken is refused in plain words, also when two come at once", async () => {
  const [a, b] = [received(), received()];
  const res = await Promise.all([a, b].map((s) => call("POST", "/api/purchase-invoices", { ...invoice(s), piNo: "PI-2601-900" })));
  assert.deepEqual(res.map((r) => (r.status < 300 ? "saved" : r.status)).sort(), [409, "saved"], JSON.stringify(res.map((r) => r.body)));
  assert.match(res.find((r) => r.status === 409).body.error, /^Purchase invoice PI-2601-900 already exists$/);
});

test("restored while others bill, return and cancel on the same receipts: nobody waits for ever", async () => {
  for (let i = 0; i < 26; i++) {
    const s = ordered();
    const first = await bill(s);
    await cancel(first);
    const other = await draft(s);
    const r = one(`SELECT g.id AS grn, gi.id::text AS line FROM grn_items gi JOIN grns g ON g.id = gi.grn_id WHERE g.supplier_id = '${s.sup}'`);
    const res = await Promise.all([
      restored(s, first),
      later(i % 13).then(() => to("CONFIRMED")(s, other)),
      later((i * 5) % 13).then(() => call("POST", "/api/purchase-returns", offReceipt(s, r, 10))),
    ]);
    for (const x of res) assert.ok(x.status < 300 || x.status === 409, `${x.status} ${JSON.stringify(x.body)} ${x.errors.join(" | ")}`);
    assert.ok(billedOn(r.line) <= 10);
  }
});

test("open bills and creditor aging take issued supplier debit notes off, and the reconciliation finds nothing left", async () => {
  const look = async () => {
    await ok("POST", "/api/accounting/ap-control/rebuild-counter");
    const control = await ok("GET", "/api/accounting/ap-control");
    return { control, aging: await ok("GET", "/api/accounting/aging"), recon: await ok("GET", "/api/accounting/ap-reconciliation") };
  };
  app.db.raw.exec("INSERT INTO chart_of_accounts (code, name, type, special_account_type, is_active) VALUES ('400-0000', 'Creditors', 'LIABILITY', 'SCC', 1) ON CONFLICT DO NOTHING");
  const s = received();
  const pi = await bill(s);
  const id = await sendBack(await fromInvoice(pi, 4));
  const was = await look();
  const { noteNumber } = await note(id);
  const now = await look();
  assert.equal(was.control.piOutstandingSen - now.control.piOutstandingSen, 4000);
  assert.equal(now.control.driftCounterVsPiSen, was.control.driftCounterVsPiSen);
  assert.equal(now.control.driftControlVsPiSen, was.control.driftControlVsPiSen);
  assert.equal(now.control.aging.find((r) => r.supplierId === s.sup).totalSen, 6000);
  const row = now.aging.ap.find((r) => r.supplierId === s.sup);
  assert.equal(row.currentSen + row.days30Sen + row.days60Sen + row.days90Sen + row.over90Sen, 6000);
  assert.deepEqual(row.docs.map((d) => [d.no, d.amountSen]).sort(), [[`${noteNumber} · Debit note`, -4000], [pi.piNo, 10000]].sort());
  assert.deepEqual([now.recon.driftSen, now.recon.unexplainedResidualSen], [was.recon.driftSen, 0]);
  assert.equal(now.recon.driftSen, now.control.driftControlVsPiSen);
  assert.ok(!now.recon.items.some((it) => it.ref.includes(id) || it.ref === noteNumber));
});

test("a debit note alone makes the kept creditor aging be worked out again", async () => {
  const s = received();
  const id = await sendBack(await fromInvoice(await bill(s), 4));
  const owed = async () => (await ok("GET", "/api/accounting/aging")).ap.find((r) => r.supplierId === s.sup).docs.reduce((sum, d) => sum + d.amountSen, 0);
  assert.equal(await owed(), 10000);
  await note(id);
  assert.equal(await owed(), 6000);
});

test("a save that waits for a receipt line does not hold the ledger meanwhile", async () => {
  const waits = [["cancelled", bill, voided], ["restored", cancelled, restored], ["edited", bill, edit(6)], ["confirmed", draft, to("CONFIRMED")]];
  for (const [name, from, save] of waits) {
    const s = name === "confirmed" ? ordered() : received();
    if (s.po) await cancel(await bill(s));
    const pi = await from(s);
    const at = (sql) => Number(one(`SELECT COUNT(*) AS n FROM pg_locks WHERE ${sql}`).n);
    app.db.raw.exec(`BEGIN; SELECT id FROM grn_items WHERE grn_id IN (SELECT id FROM grns WHERE supplier_id = '${s.sup}') FOR UPDATE`);
    let saving;
    let ledgerHeld;
    try {
      saving = save(s, pi);
      for (let i = 0; i < 400 && at("NOT granted") === 0; i++) await later(5);
      assert.ok(at("NOT granted") > 0, `${name}: never came to the receipt line`);
      ledgerHeld = at("locktype = 'advisory' AND granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())");
    } finally {
      app.db.raw.exec("COMMIT");
    }
    const res = await saving;
    assert.ok(res.status < 300, `${name}: ${res.status} ${JSON.stringify(res.body)}`);
    assert.equal(ledgerHeld, 0, name);
  }
});

test("two invoices that swap their receipt lines at the same time: nobody waits for ever", async () => {
  for (let i = 0; i < 39; i++) {
    const s = received();
    app.db.raw.exec(`INSERT INTO grn_items (grn_id, material_code, material_name, ordered_qty, received_qty, accepted_qty, unit_price) VALUES ('${s.grn}', '${s.code}', 'Foam ${s.k}', 10, 10, 10, 1000)`);
    const [one1, two] = all(`SELECT id::text AS line FROM grn_items WHERE grn_id = '${s.grn}' ORDER BY id`).map((r) => r.line);
    const on = (id, qty = 5) => [line(s, qty, { grnItemId: id })];
    const [a, b] = [await bill(s, on(one1)), await bill(s, on(two))];
    const res = await Promise.all([call("PUT", url(a), { items: on(two) }), later(i % 13).then(() => call("PUT", url(b), { items: on(one1) }))]);
    for (const x of res) assert.ok(x.status < 300 || x.status === 409, `${x.status} ${JSON.stringify(x.body)} ${x.errors.join(" | ")}`);
    assert.equal(billedOn(one1) + billedOn(two), 10);
  }
});
