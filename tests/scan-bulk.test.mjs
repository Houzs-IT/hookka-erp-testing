// Many cards of one phone report saved together (src/api/lib/scan-bulk.ts) must
// leave the database as completing them one by one does, and must stay cheap.
import assert from "node:assert/strict";
import { all, appFor, ARM, arms, balance, count, frames, make, ok, openWorkOrderDb, order, punchIn, report, status, t, T1, webbing } from "./_work-order-db.mjs";
import { todayYmdMalaysia } from "../src/api/lib/worker-penalties.ts";

const BED = { code: "1003-(K)", divan: 8, gap: 12, leg: 2, size: "K", label: "6FT" };
const TABLES = ["job_cards", "piece_pics", "production_orders", "sales_orders", "wip_items", "raw_materials", "rm_batches", "cost_ledger",
  "rm_consume_marks", "labor_post_marks", "wip_cascade_log", "job_card_events", "spare_wip", "spare_wip_moves", "work_order_cards"];
// Ids made up on the way, clock times, and the report's own claim.
const LOOSE = /(^|_)(id|at|seq|ts|round)$|^(id|claim_id|payload|adjustment_id|spare_id|ref_id|spare_round)$|date$/;

/** Only the bulk save claims its cards inside a transaction. */
const isBulkSave = (l) => l.some((s) => /UPDATE work_order_cards SET claim_id/i.test(s.text ?? ""));

/** Every table without what differs between two runs of the same thing. */
function picture(db) {
  const names = new Map(all(db, "SELECT id, po_no FROM production_orders").map((p) => [p.id, p.po_no]));
  const cards = new Map(all(db, "SELECT id, production_order_id AS p, wip_key, department_code AS d FROM job_cards").map((x) => [x.id, `${names.get(x.p)}/${x.wip_key}/${x.d}`]));
  const label = (v) => v.replace(/(?:pord|jc)-[\w-]+/g, (id) => cards.get(id) ?? names.get(id) ?? id);
  return Object.fromEntries(TABLES.map((name) => [name, all(db, `SELECT * FROM ${name}`).map((r) => JSON.stringify(
    Object.fromEntries(Object.entries(r).flatMap(([k, v]) => {
      const named = typeof v === "string" ? label(v) : v;
      return LOOSE.test(k) && named === v ? [[k, v === null || v === "" ? "empty" : "set"]] : [[k, named]];
    })),
  )).sort()]));
}

const CASES = [
  { name: "wood cut", dept: "WOOD_CUT", item: ARM, orders: 3, qty: 3 },
  { name: "wood cut with extras", dept: "WOOD_CUT", item: ARM, orders: 2, qty: 4 },
  { name: "webbing, with materials", dept: "WEBBING", item: ARM, orders: 3, qty: 4, before: frames },
  { name: "fabric cutting of a sofa set", dept: "FAB_CUT", item: ARM, orders: 2, qty: 2, part: null },
  { name: "bed fabric cutting", dept: "FAB_CUT", item: BED, orders: 2, qty: 2, part: null },
  { name: "bed wood cut", dept: "WOOD_CUT", item: BED, orders: 2, qty: 2, part: null },
  { name: "two people on the phone", pair: true, dept: "WEBBING", item: ARM, orders: 2, qty: 3, before: frames, send: (call, doc) => call(
    "POST", "/api/worker/work-order/complete", { code: doc.barcode, requestId: "r", pic2Id: "w2", lines: [{ lineNo: 1, qty: 3 }] }, T1) },
  ...[["earlier day", "2026-12-01"], ["today", todayYmdMalaysia(new Date())]].map(([when, completedDate]) => (
    { name: `entered in the office, two people, ${when}`, pair: true, dept: "WEBBING", item: ARM, orders: 2, qty: 3, before: frames, send: (call, doc) => call(
      "POST", `/api/work-orders/${doc.id}/complete`, { requestId: "r", completedDate, pic1Id: "w1", pic2Id: "w2", lines: [{ lineNo: 1, qty: 3 }] }) })),
];
for (const x of CASES) {
  t(`together or one by one, the same result: ${x.name}`, async () => {
    const run = async (oneByOne) => {
      const db = openWorkOrderDb();
      const call = appFor(db);
      for (let i = 1; i <= x.orders; i++) await order(db, `o${i}`, `2027-01-0${i}`, [x.item]);
      const part = x.part === null ? (await call("GET", `/api/work-orders/need?dept=${x.dept}`)).body.data[0].partName : undefined;
      const doc = await make(call, x.dept, x.qty, { part });
      if (x.before) await x.before(call, db, doc);
      punchIn(db, "w1", x.dept);
      punchIn(db, "w2", x.dept);
      let batches = 0;
      const batch = db.batch;
      db.batch = async (l) => {
        const mine = isBulkSave(l);
        if (mine && oneByOne) throw new Error("not together");
        if (mine) batches++;
        return batch(l);
      };
      const out = ok(await (x.send ?? ((ca, d) => report(ca, d, "r", [{ lineNo: 1, qty: x.qty }])))(call, doc));
      assert.equal(out.completed, x.qty, JSON.stringify(out));
      assert.equal(batches > 0, !oneByOne, "the two runs really went different ways");
      assert.deepEqual(await balance(db), []);
      return picture(db);
    };
    const [slow, fast] = [await run(true), await run(false)];
    for (const name of TABLES) assert.deepEqual(fast[name], slow[name], name);
    if (x.pair) {
      assert.equal(fast.piece_pics.filter((r) => /"pic1_name":"Ali".*"pic2_name":"Siti"/.test(r)).length, x.qty);
      assert.equal(fast.cost_ledger.filter((r) => /PIC share 1\/2/.test(r)).length, 2 * x.qty, "labour is split between the two");
    }
  });
}

// "Scan many": one sticker finishes its card and only its piece gets the name.
t("together or by its own route, the same result: one sticker of a two-piece card", async () => {
  const run = async (oneByOne) => {
    const db = openWorkOrderDb();
    const call = appFor(db);
    const pos = [];
    for (let i = 1; i <= 4; i++) pos.push((await order(db, `o${i}`, `2027-01-0${i}`, [ARM]))[0]);
    const doc = await make(call, "WEBBING", 4);
    await frames(call, db, doc);
    punchIn(db, "w1", "WEBBING");
    db.raw.exec("ALTER TABLE workers ADD COLUMN department_codes TEXT"); // live has it
    const id = pos.map((poId) => arms(db, poId, "WEBBING").id);
    const two = db.raw.prepare("UPDATE job_cards SET wip_qty = 2 WHERE id = ?");
    for (const x of id.slice(0, 3)) two.run(x);
    // The second card was opened before: its two empty pieces are there already.
    const blank = db.raw.prepare("INSERT INTO piece_pics (job_card_id, piece_no, pic1_name, pic2_name) VALUES (?, ?, '', '')");
    for (const n of [1, 2]) blank.run(id[1], n);
    const scan = (i, pieceNo) => ({ key: `${i}/${pieceNo}`, poId: pos[i], route: "scan-complete", body: { jobCardId: id[i], ...(pieceNo ? { pieceNo } : {}) } });
    let batches = 0;
    const batch = db.batch;
    db.batch = async (l) => {
      const mine = l.some((st) => /UPDATE job_cards SET sequence = sequence/.test(st.text ?? ""));
      if (mine && oneByOne) throw new Error("not together");
      if (mine) batches++;
      return batch(l);
    };
    const stickers = [scan(0, 2), scan(1, 2), scan(2, 1), scan(2, 2), scan(3)];
    const data = ok(await call("POST", "/api/worker/work-order/complete", { stickers }, T1));
    assert.deepEqual(data.map((x) => x.ok), stickers.map(() => true), JSON.stringify(data));
    assert.equal(batches > 0, !oneByOne, "the two runs really went different ways");
    const named = all(db, "SELECT job_card_id, piece_no FROM piece_pics WHERE pic1_id = 'w1' ORDER BY piece_no");
    assert.deepEqual(id.map((x) => named.filter((r) => r.job_card_id === x).map((r) => Number(r.piece_no))), [[2], [2], [1, 2], [1]]);
    return picture(db);
  };
  const [slow, fast] = [await run(true), await run(false)];
  for (const name of TABLES) assert.deepEqual(fast[name], slow[name], name);
});

t("a piece taken by somebody else while saving is never overwritten", async (db, call) => {
  const pos = [];
  for (let i = 1; i <= 2; i++) pos.push((await order(db, `o${i}`, `2027-01-0${i}`, [ARM]))[0]);
  const doc = await make(call, "WEBBING", 2);
  await frames(call, db, doc);
  for (const w of ["w1", "w2"]) punchIn(db, w, "WEBBING");
  db.raw.exec("ALTER TABLE workers ADD COLUMN department_codes TEXT");
  const id = pos.map((poId) => arms(db, poId, "WEBBING").id);
  db.raw.exec("UPDATE job_cards SET wip_qty = 2 WHERE department_code = 'WEBBING'");
  const batch = db.batch;
  let armed = true;
  db.batch = async (l) => {
    if (armed && l.some((st) => /UPDATE job_cards SET sequence = sequence/.test(st.text ?? ""))) {
      armed = false; // Siti signs the OTHER piece of the first card this very moment
      db.raw.prepare("INSERT INTO piece_pics (job_card_id, piece_no, pic1_id, pic1_name, pic2_name) VALUES (?, 1, 'w2', 'Siti', ''), (?, 2, NULL, '', '')").run(id[0], id[0]);
    }
    return batch(l);
  };
  const stickers = pos.map((poId, i) => ({ key: `k${i}`, poId, route: "scan-complete", body: { jobCardId: id[i], pieceNo: 2 } }));
  const data = ok(await call("POST", "/api/worker/work-order/complete", { stickers }, T1));
  assert.equal(armed, false);
  assert.deepEqual(data.map((x) => x.ok), [true, true], JSON.stringify(data));
  const who = all(db, "SELECT piece_no, pic1_id FROM piece_pics WHERE job_card_id = ? ORDER BY piece_no", id[0]).map((r) => r.pic1_id);
  assert.deepEqual(who, ["w2", "w1"]);
});

t("50 pieces cost about as much as one", async (db, call) => {
  for (let i = 1; i <= 51; i++) await order(db, `o${i}`, `2027-01-${String(1 + (i % 28)).padStart(2, "0")}`, [ARM]);
  const doc = await make(call, "WOOD_CUT", 51);
  punchIn(db, "w1", "WOOD_CUT");
  let trips = 0;
  const batch = db.batch;
  const prepare = db.prepare;
  db.batch = (l) => { trips += l.length + 2; return batch(l); };
  db.prepare = (sql) => { const st = prepare(sql); const run = st.run; st.run = (...a) => { trips++; return run(...a); }; return st; };
  const cost = async (id, qty) => {
    trips = 0;
    assert.equal(ok(await report(call, doc, id, [{ lineNo: 1, qty }])).completed, qty);
    return trips;
  };
  const single = await cost("warm", 1);
  const many = await cost("many", 50);
  assert.ok(many <= 100, `${many} round trips for 50 pieces (${single} for the first one)`);
});

t("the lock: a piece whose earlier step is open is refused, the rest is saved together", async (db, call) => {
  const pos = [];
  for (let i = 1; i <= 3; i++) pos.push((await order(db, `o${i}`, `2027-01-0${i}`, [ARM]))[0]);
  const doc = await make(call, "WEBBING", 3);
  await frames(call, db, doc);
  punchIn(db, "w1", "WEBBING");
  db.raw.prepare("UPDATE job_cards SET status = 'WAITING' WHERE id = ?").run(arms(db, pos[1], "FRAMING").id);
  const out = ok(await report(call, doc, "r", [{ lineNo: 1, qty: 3 }]));
  assert.equal(out.completed, 2);
  assert.deepEqual(out.refused.map((r) => r.poNo), ["SO-o2-01"]);
  assert.match(out.refused[0].reason, /must be completed first/);
  assert.equal(webbing(db), 96);
});

t("a card that moved while saving: nothing is counted twice, the rest is done one by one", async (db, call) => {
  const pos = [];
  for (let i = 1; i <= 3; i++) pos.push((await order(db, `o${i}`, `2027-01-0${i}`, [ARM]))[0]);
  const doc = await make(call, "WEBBING", 3);
  await frames(call, db, doc);
  punchIn(db, "w1", "WEBBING");
  const batch = db.batch;
  let armed = true;
  db.batch = async (l) => {
    if (armed && isBulkSave(l)) {
      armed = false;
      db.raw.prepare("UPDATE production_orders SET status = 'ON_HOLD' WHERE id = ?").run(pos[0]);
    }
    return batch(l);
  };
  const out = ok(await report(call, doc, "r", [{ lineNo: 1, qty: 3 }]));
  assert.equal(armed, false);
  assert.equal(out.completed, 2);
  assert.deepEqual(out.refused.map((r) => r.poNo), ["SO-o1-01"]);
  assert.equal(status(db, arms(db, pos[0], "WEBBING").id), "WAITING");
  assert.equal(webbing(db), 96);
  assert.equal(count(db, "cost_ledger WHERE type = 'RM_ISSUE'"), 2);
  assert.deepEqual(await balance(db), []);
});
