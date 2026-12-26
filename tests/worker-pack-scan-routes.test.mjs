// A worker opens History, somebody scans, the worker opens History again: the
// second opening shows the new minutes, for the one who scanned AND for the one
// whose share of the same piece got smaller. One test per way a scan is saved.
// Real routes, real SQL, in memory (BUG-2026-12-26-190500).
import assert from "node:assert/strict";
import test from "node:test";
import { hasSqlite } from "./_spare-wip-db.mjs";
import { all, ARM, arms, frames, make, one, order, status } from "./_work-order-db.mjs";
import { onShift, openPackDb, packApp, today } from "./_worker-pack-db.mjs";
import { completePartialScans } from "../src/api/lib/complete-partial-scans.ts";

const BED = { code: "1003-(K)", divan: 8, gap: 12, leg: 2, size: "K", label: "6FT" };
const token = (w) => ({ "x-worker-token": `t${w.slice(1)}` });
const t = (name, fn) => test(name, { skip: !hasSqlite && "needs node:sqlite" }, async () => {
  const db = openPackDb();
  await fn(db, packApp(db));
});

async function history(call, worker) {
  const r = await call("GET", `/api/worker/history?from=${today()}&to=${today()}`, undefined, token(worker));
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 800));
  return r.body.data;
}
/** Everybody opens History. The answer is stored, and the next opening gets it. */
async function open(db, call) {
  const out = {};
  for (const w of ["w1", "w2", "w3"]) out[w] = await history(call, w);
  const kept = all(db, "SELECT cache_key FROM worker_history_snapshot").length;
  assert.equal(kept, 3, "one stored copy per worker, however often it was replaced");
  return out;
}
/** Everybody opens it again: `want` minutes, and exactly what a live answer says. */
async function openAgain(db, call, want) {
  const got = await open(db, call);
  assert.deepEqual([got.w1, got.w2, got.w3].map((h) => h.totals.productionMinutes), want);
  db.raw.exec("DELETE FROM worker_history_snapshot");
  assert.deepEqual(got, await open(db, call), "the stored answer is the live answer");
}
const scan = async (call, worker, poId, path, body) => {
  const r = await call("POST", `/api/production-orders/${poId}/${path}`, { workerId: worker, ...body }, token(worker));
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 800));
  return r.body.data;
};
/** The same sticker twice within seconds is taken as a double tap. */
const later = (db) => db.raw.exec("UPDATE piece_pics SET last_scan_at = NULL");
const finish = (db, poId, depts) =>
  db.raw.prepare(`UPDATE job_cards SET status = 'COMPLETED' WHERE production_order_id = ? AND department_code IN (${depts.map((d) => `'${d}'`).join(",")})`).run(poId);

t("scan-complete: the scanner, and the one who joins him on the piece", async (db, call) => {
  const [po] = await order(db, "a", "2027-01-01", [ARM]);
  finish(db, po, ["WOOD_CUT", "FRAMING"]);
  const card = arms(db, po, "WEBBING").id;
  onShift(db, "w1", "WEBBING"); onShift(db, "w2", "WEBBING");
  await open(db, call);
  await scan(call, "w1", po, "scan-complete", { jobCardId: card, pieceNo: 1 });
  await openAgain(db, call, [10, 0, 0]);
  later(db);
  await scan(call, "w2", po, "scan-complete", { jobCardId: card, pieceNo: 1 });
  await openAgain(db, call, [5, 5, 0]);
});

t("scan-complete-dept", async (db, call) => {
  const [po] = await order(db, "a", "2027-01-01", [{ code: "5543-LONG PILLOW", fabric: "BF-1" }]);
  onShift(db, "w1", "FAB_CUT"); onShift(db, "w2", "FAB_CUT");
  await open(db, call);
  await scan(call, "w1", po, "scan-complete-dept", { deptCode: "FAB_CUT" });
  await openAgain(db, call, [10, 0, 0]);
  later(db);
  await scan(call, "w2", po, "scan-complete-dept", { deptCode: "FAB_CUT" });
  await openAgain(db, call, [5, 5, 0]);
});

t("scan-complete-shared: the scanner, and the one already on the piece", async (db, call) => {
  const [po] = await order(db, "a", "2027-01-01", [{ code: "5543-LONG PILLOW", fabric: "BF-1" }]);
  finish(db, po, ["FAB_CUT"]);
  const card = one(db, "SELECT * FROM job_cards WHERE production_order_id = ? AND department_code = 'FAB_SEW'", po);
  // w2 scanned the piece before; the card itself is still open.
  db.raw.prepare("INSERT INTO piece_pics (job_card_id, piece_no, pic1_id, pic1_name) VALUES (?, 1, 'w2', 'Siti')").run(card.id);
  db.raw.exec("UPDATE workers SET department_code = 'FAB_SEW'");
  onShift(db, "w1", "FAB_SEW");
  await open(db, call);
  await scan(call, "w1", po, "scan-complete-shared", { wipKey: card.wip_key, pieceNo: 1 });
  await openAgain(db, call, [5, 5, 0]);
});

t("many stickers in one list", async (db, call) => {
  const pos = [];
  for (const id of ["a", "b"]) pos.push((await order(db, id, "2027-01-01", [ARM]))[0]);
  for (const po of pos) finish(db, po, ["WOOD_CUT", "FRAMING"]);
  onShift(db, "w1", "WEBBING"); onShift(db, "w2", "WEBBING");
  const stickers = pos.map((poId, i) => ({ key: `k${i}`, poId, route: "scan-complete", body: { jobCardId: arms(db, poId, "WEBBING").id, pieceNo: 1 } }));
  const send = async (w) => {
    const r = await call("POST", "/api/worker/work-order/complete", { stickers }, token(w));
    assert.ok(r.status === 200 && r.body.data.every((x) => x.ok), JSON.stringify(r.body).slice(0, 800));
  };
  await open(db, call);
  await send("w1");
  await openAgain(db, call, [20, 0, 0]);
  later(db);
  await send("w2");
  await openAgain(db, call, [10, 10, 0]);
});

t("a production order barcode with a second person", async (db, call) => {
  for (const id of ["a", "b"]) await order(db, id, "2027-01-01", [ARM]);
  const doc = await make(call, "WEBBING", 2);
  await frames(call, db, doc);
  onShift(db, "w1", "WEBBING"); onShift(db, "w2", "WEBBING");
  await open(db, call);
  const r = await call("POST", "/api/worker/work-order/complete", { code: doc.barcode, requestId: "r1", pic2Id: "w2", lines: [{ lineNo: 1, qty: 2 }] }, token("w1"));
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 800));
  await openAgain(db, call, [10, 10, 0]);
});

t("a foam scan that also finishes the cutting card", async (db, call) => {
  const [po] = await order(db, "a", "2027-01-01", [ARM]);
  finish(db, po, ["WOOD_CUT", "FRAMING", "WEBBING"]);
  onShift(db, "w1", "FOAM");
  await open(db, call);
  await scan(call, "w1", po, "scan-complete", { jobCardId: arms(db, po, "FOAM").id, pieceNo: 1 });
  assert.equal(status(db, arms(db, po, "FOAM_CUTTING").id), "COMPLETED");
  await openAgain(db, call, [20, 0, 0]);
});

t("one packing scan of a pillow carton", async (db, call) => {
  const pillow = { code: "BOLSTER" };
  const pos = await order(db, "a", "2027-01-01", [pillow, pillow]);
  db.raw.exec("UPDATE production_orders SET product_code = 'LONG PILLOW', product_name = 'LONG PILLOW'");
  const packing = (po) => one(db, "SELECT * FROM job_cards WHERE production_order_id = ? AND department_code = 'PACKING'", po);
  for (const po of pos) finish(db, po, ["FAB_CUT", "FAB_SEW", "FIBRE"]);
  // Somebody was already put on the second pillow.
  db.raw.prepare("UPDATE job_cards SET pic2_id = 'w3', pic2_name = 'Third' WHERE id = ?").run(packing(pos[1]).id);
  onShift(db, "w1", "PACKING");
  await open(db, call);
  await scan(call, "w1", pos[0], "scan-complete", { jobCardId: packing(pos[0]).id, pieceNo: 1 });
  assert.equal(status(db, packing(pos[1]).id), "COMPLETED");
  const got = await open(db, call);
  assert.equal(got.w1.completed.length, 2, "both pillows are in the scanner's list");
  assert.ok(got.w3.completed.length === 1, "and the second one in the list of the person on it");
  db.raw.exec("DELETE FROM worker_history_snapshot");
  assert.deepEqual(got, await open(db, call));
});

t("cards left half scanned and completed later by the repair", async (db, call) => {
  const [po] = await order(db, "a", "2027-01-01", [ARM]);
  finish(db, po, ["WOOD_CUT", "FRAMING"]);
  const card = arms(db, po, "WEBBING").id;
  db.raw.prepare("UPDATE job_cards SET wip_qty = 2, status = 'IN_PROGRESS' WHERE id = ?").run(card);
  const now = new Date().toISOString();
  db.raw.prepare("INSERT INTO piece_pics (job_card_id, piece_no, pic1_id, pic1_name, pic2_id, pic2_name, completed_at, last_scan_at) VALUES (?, 1, 'w1', 'Ali', 'w2', 'Siti', ?, ?), (?, 2, NULL, NULL, NULL, NULL, NULL, NULL)").run(card, now, now, card);
  await open(db, call);
  await completePartialScans(db, "hookka", true);
  assert.equal(status(db, card), "COMPLETED");
  await openAgain(db, call, [10, 10, 0]);
});

t("a scan that breaks after the card is saved has still told everybody", async (db, call) => {
  const [po] = await order(db, "a", "2027-01-01", [ARM]);
  finish(db, po, ["WOOD_CUT", "FRAMING"]);
  onShift(db, "w1", "WEBBING");
  await open(db, call);
  // The order's own progress is rolled up late in the route.
  const prepare = db.prepare;
  db.prepare = (sql) => {
    if (/UPDATE production_orders/i.test(sql)) throw new Error("connection lost");
    return prepare(sql);
  };
  await call("POST", `/api/production-orders/${po}/scan-complete`, { workerId: "w1", jobCardId: arms(db, po, "WEBBING").id, pieceNo: 1 }, token("w1"));
  db.prepare = prepare;
  assert.equal(status(db, arms(db, po, "WEBBING").id), "COMPLETED", "the scan itself was saved");
  await openAgain(db, call, [10, 0, 0]);
});

t("one worker's scan leaves everybody else's stored copy alone", async (db, call) => {
  const [po] = await order(db, "a", "2027-01-01", [ARM, BED]);
  finish(db, po, ["WOOD_CUT", "FRAMING"]);
  onShift(db, "w1", "WEBBING"); onShift(db, "w3", "WEBBING");
  await open(db, call);
  await scan(call, "w1", po, "scan-complete", { jobCardId: arms(db, po, "WEBBING").id, pieceNo: 1 });
  await open(db, call);
  const worked = Object.fromEntries(all(db, "SELECT cache_key, refresh_count AS n FROM worker_history_snapshot").map((r) => [r.cache_key.split(":")[1], r.n]));
  assert.deepEqual(worked, { w1: 2, w2: 1, w3: 1 }, "worked out again for w1 only");
});
