// Two scans at the same moment, each on its own connection: nobody waits in a circle,
// nothing is posted twice, and the stock is what one after the other leaves.
import test from "node:test";
import assert from "node:assert/strict";
import { all, one, T1, T2 } from "../_work-order-db.mjs";
import { onShift, packApp } from "../_worker-pack-db.mjs";
import { breakable, cardOf, doneBut, keep, openFactory } from "./_scan-whole.mjs";

const SOFA = { code: "5531-2A(LHF)", size: "28" };
const ROUNDS = 12;
const LATER = ["UPHOLSTERY", "PACKING"];

const stock = (db) => all(db, "SELECT code, stock_qty AS qty FROM wip_items WHERE stock_qty <> 0 ORDER BY code").map((r) => [r.code, Number(r.qty)]);
const booked = (db, cards) => cards.map((id) => ({
  done: one(db, "SELECT status FROM job_cards WHERE id = ?", id).status,
  moves: all(db, "SELECT to_status FROM wip_cascade_log WHERE job_card_id = ? AND to_status = 'COMPLETED'", id).length,
  labour: all(db, "SELECT id FROM cost_ledger WHERE ref_type = 'JOB_CARD' AND ref_id = ?", id).length,
  material: all(db, "SELECT id FROM rm_consume_marks WHERE job_card_id = ?", id).length,
}));

/** `scene` sets the floor and answers the two scans, and the cards they finish. */
function sideBySide(name, scene) {
  test(name, async () => {
    const db = openFactory();
    const phones = [packApp(db), packApp(db.another())];
    const { scans, cards } = await scene(db);
    const line = breakable(db);
    const { restore } = keep(db, line);
    const send = (k, phone) => phones[phone](...scans[k]);
    // Twice: the first run sets up what a new server sets up.
    for (let i = 0; i < 2; i++) {
      if (i) restore();
      for (const k of [0, 1]) assert.equal((await send(k, 0)).status, 200);
    }
    const [wantStock, wantBooked] = [stock(db), booked(db, cards)];
    for (const c of wantBooked) assert.deepEqual([c.done, c.moves], ["COMPLETED", 1]);
    for (let round = 0; round < ROUNDS; round++) {
      restore();
      const order = round % 2 ? [1, 0] : [0, 1];
      const answers = await Promise.all(order.map((k, phone) => send(k, phone)));
      // A step whose step before is not done yet is refused in words; scanned again it goes through.
      for (const [i, a] of answers.entries()) {
        assert.ok(a.status === 200 || a.status === 409, `${a.status} ${JSON.stringify(a.body)?.slice(0, 400)}`);
        if (a.status === 409) assert.equal((await send(order[i], i)).status, 200);
      }
      assert.deepEqual(stock(db), wantStock, `round ${round}`);
      assert.deepEqual(booked(db, cards), wantBooked, `round ${round}`);
    }
    await new Promise((ok) => setTimeout(ok, 1500)); // Postgres counts with a delay of a second
    assert.equal(Number(one(db, "SELECT deadlocks AS n FROM pg_stat_database WHERE datname = current_database()").n), 0);
  });
}
const scan = (po, card, worker, token, body = {}) =>
  ["POST", `/api/production-orders/${po}/scan-complete`, { workerId: worker, jobCardId: card, ...body }, token];
const WHOLE = { completeWholeCard: true };

sideBySide("two phones on one card: one finishes it, the other becomes the second person", async (db) => {
  const [po] = await doneBut(db, "o1", SOFA, ["WOOD_CUT", "FRAMING", "WEBBING", "FOAM", ...LATER]);
  for (const w of ["w1", "w2"]) onShift(db, w, "WOOD_CUT");
  const { id } = cardOf(db, po, "WOOD_CUT");
  return { cards: [id], scans: [scan(po, id, "w1", T1, WHOLE), scan(po, id, "w2", T2, WHOLE)] };
});

sideBySide("two cards that make the same part, of two orders", async (db) => {
  const pos = [];
  for (const o of ["o1", "o2"]) pos.push(...(await doneBut(db, o, SOFA, ["WOOD_CUT", "FRAMING", "WEBBING", "FOAM", ...LATER])));
  for (const w of ["w1", "w2"]) onShift(db, w, "WOOD_CUT");
  const cards = pos.map((po) => cardOf(db, po, "WOOD_CUT", "SOFA_ARMREST").id);
  return { cards, scans: [scan(pos[0], cards[0], "w1", T1, WHOLE), scan(pos[1], cards[1], "w2", T2, WHOLE)] };
});

sideBySide("a card and the step before it", async (db) => {
  const [po] = await doneBut(db, "o1", SOFA, ["WOOD_CUT", "FRAMING", "WEBBING", "FOAM", ...LATER]);
  onShift(db, "w1", "WOOD_CUT");
  onShift(db, "w2", "FRAMING");
  const cards = ["WOOD_CUT", "FRAMING"].map((d) => cardOf(db, po, d, "SOFA_ARMREST").id);
  return { cards, scans: [scan(po, cards[0], "w1", T1, WHOLE), scan(po, cards[1], "w2", T2, WHOLE)] };
});

sideBySide("Packing, which finishes the Fibre, and the Fibre itself", async (db) => {
  const [po] = await doneBut(db, "o1", SOFA, ["FIBRE", "PACKING"]);
  onShift(db, "w1", "FIBRE");
  onShift(db, "w2", "PACKING");
  const cards = ["FIBRE", "PACKING"].map((d) => cardOf(db, po, d).id);
  return { cards, scans: [scan(po, cards[0], "w1", T1, WHOLE), scan(po, cards[1], "w2", T2)] };
});
