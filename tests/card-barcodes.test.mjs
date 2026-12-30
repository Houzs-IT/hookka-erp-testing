// The printed 10-digit code of a schedule line finds its job card without reading
// every card of the department, and a scan never depends on the kept codes being
// there (src/api/lib/card-barcodes.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { all, one, order, T1 } from "./_work-order-db.mjs";
import { openPackDb, packApp } from "./_worker-pack-db.mjs";
import { addMissingBarcodes, cardOfBarcode } from "../src/api/lib/card-barcodes.ts";
import { resolvePo } from "../src/api/lib/sticker-resolve.ts";
import { deriveBarcodeToken, deriveJobCardId } from "../src/lib/job-card-id.ts";

const BED = { code: "1003-(K)", divan: 8, gap: 12, leg: 2, size: "K", label: "6FT" };
const always = () => true;
const codeOf = (card) => deriveBarcodeToken(card.id, card.department_code);

/** Every statement the routes send, in `db.sent`. */
function listen(db) {
  db.sent = [];
  const prepare = db.prepare;
  db.prepare = (sql) => (db.sent.push(sql), prepare(sql));
  return db;
}
const wholeDepartment = (db) => db.sent.filter((s) => /FROM job_cards WHERE departmentCode = \?$/.test(s)).length;

const plain = listen(openPackDb());
await order(plain, "o1", "2027-01-01", [BED]);
const kept = listen(openPackDb());
await order(kept, "o1", "2027-01-01", [BED]);
await addMissingBarcodes(kept, always);

test("every card's code is kept, and a second run has nothing to add", async () => {
  const cards = all(kept, "SELECT id, department_code FROM job_cards");
  assert.ok(cards.length > 8);
  assert.deepEqual(
    all(kept, "SELECT job_card_id AS id, token FROM job_card_barcodes ORDER BY job_card_id").map((r) => ({ ...r })),
    cards.map((c) => ({ id: c.id, token: codeOf(c) })).sort((a, b) => (a.id < b.id ? -1 : 1)),
  );
  assert.deepEqual(await addMissingBarcodes(kept, always), { added: 0, complete: true });
});

for (const [name, db, reads] of [["with the kept codes", kept, 0], ["in a database without them", plain, 1]]) {
  test(`${name}: the phone and the rack find the card, waiting or finished`, async () => {
    const call = packApp(db);
    for (const status of ["WAITING", "COMPLETED"]) {
      const card = one(db, "SELECT * FROM job_cards WHERE department_code = 'WEBBING' AND wip_type = 'DIVAN'");
      db.raw.prepare("UPDATE job_cards SET status = ? WHERE id = ?").run(status, card.id);
      db.sent.length = 0;
      const found = await call("GET", `/api/worker/scan-lookup?q=${codeOf(card)}`, undefined, T1);
      assert.equal(found.status, 200);
      assert.deepEqual(found.body.data.map((o) => o.id), [card.production_order_id]);
      assert.equal(found.body.data[0].jobCards.find((j) => j.id === card.id).status, status);
      assert.equal(wholeDepartment(db), reads, "cards of the whole department read");

      const racked = await resolvePo(db, codeOf(card));
      assert.equal(racked.productionOrderId, card.production_order_id);
      assert.equal(racked.jobCardId, card.id, "stock-in files exactly this card");
      assert.equal(racked.description, card.wip_label);
    }
  });
}

test("a card made after the last run is found the old way, a removed one not at all", async () => {
  const [po] = await order(kept, "o2", "2027-01-02", [BED]);
  const card = one(kept, "SELECT * FROM job_cards WHERE production_order_id = ? AND department_code = 'WEBBING' AND wip_type = 'DIVAN'", po);
  assert.equal(one(kept, "SELECT token FROM job_card_barcodes WHERE job_card_id = ?", card.id), undefined);
  assert.equal((await cardOfBarcode(kept, codeOf(card)))?.id, card.id);
  await addMissingBarcodes(kept, always);
  assert.equal((await cardOfBarcode(kept, codeOf(card)))?.id, card.id);
  kept.raw.prepare("DELETE FROM job_cards WHERE id = ?").run(card.id);
  assert.equal(await cardOfBarcode(kept, codeOf(card)), null);
});

test("two cards with one code: neither is opened, kept or not", async (t) => {
  // Eight digits: some thousand ids are enough for two of them to meet.
  const seen = new Map();
  let pair;
  for (let i = 0; !pair; i++) {
    const id = deriveJobCardId(`po-${i}`, "FG", "PACKING");
    const code = deriveBarcodeToken(id, "PACKING");
    if (seen.has(code)) pair = [seen.get(code), id, code];
    seen.set(code, id);
  }
  const warned = t.mock.method(console, "warn", () => {});
  for (const db of [plain, kept]) {
    const [first, second, code] = pair;
    const add = (id) => db.raw.prepare("INSERT INTO job_cards (id, production_order_id, department_code, status) SELECT ?, id, 'PACKING', 'WAITING' FROM production_orders LIMIT 1").run(id);
    add(first);
    if (db === kept) await addMissingBarcodes(db, always);
    assert.equal((await cardOfBarcode(db, code))?.id, first);
    add(second);
    // Made a moment ago: the next run has not kept its code yet.
    assert.equal(await cardOfBarcode(db, code), null);
    if (db === kept) await addMissingBarcodes(db, always);
    assert.equal(await cardOfBarcode(db, code), null);
  }
  assert.equal(warned.mock.callCount(), 4, "a refusal leaves a trace");
});

test("many cards take several rounds, and a run that is out of time goes on at the next tick", async () => {
  const add = kept.raw.prepare("INSERT INTO job_cards (id, production_order_id, department_code, status) VALUES (?, 'x', 'FIBRE', 'WAITING')");
  for (let i = 0; i < 4500; i++) add.run(`jc-many-${i}`);
  let rounds = 0;
  assert.deepEqual(await addMissingBarcodes(kept, () => ++rounds <= 1), { added: 2000, complete: false });
  assert.deepEqual(await addMissingBarcodes(kept, always), { added: 2500, complete: true });
  assert.equal(one(kept, "SELECT COUNT(*) AS n FROM job_card_barcodes WHERE job_card_id LIKE 'jc-many-%'").n, 4500);
});

test("anything that is not a code of ours is no card", async () => {
  for (const code of ["", "9912345678", "0312", "SO-1-01"]) assert.equal(await cardOfBarcode(kept, code), null, code);
});
