// One sticker for several cards, scanned on the worker's phone, is saved in one go
// (lib/scan-together.ts). Card by card, as it was before and as it still is when that is
// refused, must leave the same behind in every table.
import test from "node:test";
import assert from "node:assert/strict";
import { breakable, keep, openFactory, tablesNow, WAYS } from "./_scan-whole.mjs";
import { all, one, T1 } from "../_work-order-db.mjs";
import { packApp } from "../_worker-pack-db.mjs";

// A Wood Cut card of three pieces, the sticker of its second one scanned.
WAYS["a sticker of one piece of three"] = async (db) => {
  const { go: _, cards } = await WAYS["a schedule barcode, on their phone"](db);
  const card = one(db, "SELECT * FROM job_cards WHERE id = ?", cards[0]);
  db.raw.prepare("UPDATE job_cards SET wip_qty = 3 WHERE id = ?").run(card.id);
  const go = () => packApp(db, { workerOnly: true })("POST", `/api/production-orders/${card.production_order_id}/scan-complete`, { workerId: "w1", jobCardId: card.id, pieceNo: 2 }, T1);
  return { cards, go };
};

const HOLD = /UPDATE job_cards SET sequence = sequence/;

/** Runs a way twice from the same start: in one go, then with that refused. */
async function bothWays(way, prepare = () => {}) {
  const db = openFactory();
  const { go, cards } = await WAYS[way](db);
  prepare(db, cards);
  const line = breakable(db);
  const { restore, wrote } = keep(db, line);
  const client = db.sql;
  let refuse = false;
  const guard = (tx) => ({
    unsafe: (sql, args) => {
      if (refuse && HOLD.test(sql)) throw Object.assign(new Error("not in one go"), { code: "22012" });
      return tx.unsafe(sql, args);
    },
    savepoint: (fn) => tx.savepoint((s) => fn(guard(s))),
  });
  db.sql = { ...guard(client), begin: (fn) => client.begin((tx) => fn(guard(tx))) };
  const run = async (no) => {
    refuse = no;
    line.reset();
    const answer = await go();
    return { answer, together: line.log.some((q) => HOLD.test(q)), trips: line.log.length };
  };
  await run(false); // sets up what a new server sets up
  restore();
  const a = await run(false);
  const one1 = tablesNow(db, wrote());
  restore();
  const b = await run(false);
  const fast = tablesNow(db, wrote());
  restore();
  const c = await run(true);
  const slow = tablesNow(db, wrote());
  // A column that differs between two runs the same way is a time or a random id.
  const column = (rows, k) => rows.map((r) => JSON.stringify(r[k])).sort().join();
  const plain = (t, rows) => rows.map((r) => JSON.stringify(Object.keys(r).filter((k) => column(fast[t], k) === column(one1[t] ?? [], k)).map((k) => [k, r[k]]))).sort();
  const same = (tables) => Object.fromEntries(Object.entries(tables).filter(([t]) => fast[t]).map(([t, rows]) => [t, plain(t, rows)]));
  return { db, cards, fast: same(fast), slow: same(slow), names: [Object.keys(fast).sort(), Object.keys(slow).sort()], a, b, c };
}

for (const way of ["a schedule barcode, on their phone", "a sticker of one piece of three", "the sticker of a whole department, on their phone", "the sewing sticker, on their phone", "the upholstery sticker of the last part, on their phone"]) {
  // Packing is still to come, as it is when a sofa or bed is upholstered.
  const packingOpen = (db) => db.raw.exec("UPDATE job_cards SET status = 'WAITING', completed_date = NULL WHERE department_code = 'PACKING'");
  test(`${way}: in one go or card by card, every table and the answer are the same`, async () => {
    const { fast, slow, names, b, c } = await bothWays(way, packingOpen);
    assert.equal(b.together, true, "it did go in one go");
    assert.equal(c.together, false);
    assert.deepEqual(names[0], names[1]);
    for (const t of Object.keys(fast)) assert.deepEqual(fast[t], slow[t], t);
    const said = ({ answer }) => {
      const { po, jobCard, completedJcIds = [], ...rest } = answer.body.data;
      const { status, progress, currentDepartment } = po ?? {};
      // The moment of the scan, wherever it is said.
      return JSON.parse(JSON.stringify({ code: answer.status, ...rest, ids: [...completedJcIds].sort(), status, progress, currentDepartment, jobCard }, (k, v) => (/At$/.test(k) && v ? "then" : v)));
    };
    assert.deepEqual(said(b), said(c));
    console.log(way, b.trips, "instead of", c.trips);
    assert.ok(b.trips < c.trips, `${b.trips} instead of ${c.trips}`);
  });
}

test("a card with a name on it, or with an outsource worker, is not taken along: its own way decides", async () => {
  const { fast, slow, db, cards } = await bothWays("the sewing sticker, on their phone", (d, ids) => {
    d.raw.prepare("INSERT INTO piece_pics (job_card_id, piece_no, pic1_id, pic1_name) VALUES (?, 1, 'w2', 'Siti')").run(ids[0]);
  });
  for (const t of Object.keys(fast)) assert.deepEqual(fast[t], slow[t], t);
  const names = one(db, "SELECT pic1_id AS a, pic2_id AS b FROM piece_pics WHERE job_card_id = ?", cards[0]);
  assert.deepEqual([names.a, names.b], ["w2", "w1"]);
  assert.equal(all(db, `SELECT id FROM job_cards WHERE status = 'COMPLETED' AND id IN (${cards.map(() => "?").join(",")})`, ...cards).length, cards.length);
});
