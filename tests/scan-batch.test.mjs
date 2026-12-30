// "Scan many" on the worker phone (owner 2026-12-25): many stickers, one
// Complete. Lines are saved together where they can be (scan-bulk.ts); every
// line that cannot is answered by its own scan route, alone.
import assert from "node:assert/strict";
import test from "node:test";
import { all, appFor, ARM, arms, balance, count, frames, make, ok, order, punchIn, status, t, T1, webbing } from "./_work-order-db.mjs";
import { buildScanCall, scanKey } from "../src/pages/worker/scan-call.ts";

const URL_LIVE = "http://erp.hookka.com/api/worker/work-order/complete";

async function three(db, call) {
  const pos = [];
  for (let i = 1; i <= 3; i++) pos.push((await order(db, `o${i}`, `2027-01-0${i}`, [ARM]))[0]);
  const doc = await make(call, "WEBBING", 3);
  await frames(call, db, doc);
  punchIn(db, "w1", "WEBBING");
  db.raw.exec("ALTER TABLE workers ADD COLUMN department_codes TEXT"); // live has it
  return pos.map((poId, i) => ({ key: `k${i}`, poId, route: "scan-complete", body: { jobCardId: arms(db, poId, "WEBBING").id } }));
}
const send = (call, stickers) => call("POST", URL_LIVE, { stickers }, T1);
const savedTogether = (db) => {
  const seen = { n: 0 };
  const batch = db.batch;
  db.batch = (l) => {
    if (l.some((s) => /UPDATE job_cards SET sequence = sequence/.test(s.text ?? ""))) seen.n++;
    return batch(l);
  };
  return seen;
};

t("a list is saved together, also where production orders are not switched on", async (db, call) => {
  const stickers = await three(db, call);
  const seen = savedTogether(db);
  const data = ok(await send(call, stickers));
  assert.deepEqual(data.map((x) => [x.key, x.ok]), [["k0", true], ["k1", true], ["k2", true]]);
  assert.equal(seen.n, 1);
  for (const s of stickers) assert.equal(status(db, s.body.jobCardId), "COMPLETED");
  assert.equal(all(db, "SELECT * FROM piece_pics WHERE pic1_id = 'w1'").length, 3);
  assert.equal(webbing(db), 94);
  assert.deepEqual(await balance(db), []);
  // The same list again: nothing is counted twice.
  const again = ok(await send(call, stickers));
  assert.deepEqual(again.map((x) => [x.ok, !!x.already]), [[true, true], [true, true], [true, true]]);
  assert.equal(webbing(db), 94);
  assert.equal(count(db, "cost_ledger WHERE type = 'RM_ISSUE'"), 3);
  // A production order barcode still is switched off there.
  assert.equal((await call("POST", URL_LIVE, { code: "x", requestId: "r", lines: [] }, T1)).status, 404);
});

t("a refused line is named and the others are saved", async (db, call) => {
  const stickers = await three(db, call);
  db.raw.prepare("UPDATE job_cards SET status = 'WAITING' WHERE id = ?").run(arms(db, stickers[1].poId, "FRAMING").id);
  const data = ok(await send(call, stickers));
  assert.deepEqual(data.map((x) => x.ok), [true, false, true]);
  assert.ok(data[1].error, "the refusal says why");
  assert.equal(status(db, stickers[1].body.jobCardId), "WAITING");
  assert.equal(webbing(db), 96);
});

t("one sticker of a two-piece card completes the whole card; the blank piece stays blank", async (db, call) => {
  const [first] = await three(db, call);
  db.raw.prepare("UPDATE job_cards SET wip_qty = 2 WHERE id = ?").run(first.body.jobCardId);
  const seen = savedTogether(db);
  const data = ok(await send(call, [{ ...first, body: { ...first.body, pieceNo: 2 } }]));
  assert.equal(data[0].ok, true, JSON.stringify(data));
  assert.equal(seen.n, 1, "saved together with the others");
  assert.equal(status(db, first.body.jobCardId), "COMPLETED");
  // The piece nobody scanned gets no invented name.
  const names = all(db, "SELECT piece_no, pic1_id FROM piece_pics WHERE job_card_id = ? ORDER BY piece_no", first.body.jobCardId);
  assert.deepEqual(names.map((r) => [Number(r.piece_no), r.pic1_id || null]), [[1, null], [2, "w1"]]);
});

t("a sticker for a piece the card no longer has is refused, the others are saved", async (db, call) => {
  const stickers = await three(db, call);
  db.raw.prepare("UPDATE job_cards SET wip_qty = 2 WHERE id = ?").run(stickers[1].body.jobCardId);
  const data = ok(await send(call, stickers.map((s, i) => (i === 1 ? { ...s, body: { ...s.body, pieceNo: 3 } } : s))));
  assert.deepEqual(data.map((x) => x.ok), [true, false, true]);
  assert.match(data[1].error, /isn't on this job card/);
  assert.notEqual(status(db, stickers[1].body.jobCardId), "COMPLETED");
});

t("both pieces in one list finish the card", async (db, call) => {
  const [first] = await three(db, call);
  db.raw.prepare("UPDATE job_cards SET wip_qty = 2 WHERE id = ?").run(first.body.jobCardId);
  const data = ok(await send(call, [1, 2].map((pieceNo) => ({ ...first, key: `p${pieceNo}`, body: { ...first.body, pieceNo } }))));
  assert.deepEqual(data.map((x) => x.ok), [true, true], JSON.stringify(data));
  assert.equal(status(db, first.body.jobCardId), "COMPLETED");
});

t("no sign-in, no save", async (db) => {
  const res = await appFor(db)("POST", URL_LIVE, { stickers: [{ key: "a", poId: "p", route: "scan-complete", body: {} }] });
  assert.equal(res.status, 401);
});

test("one rule for what a sticker posts, single scan and list", () => {
  const ctx = (departmentCode, more = {}) => ({ order: { id: "po1" }, jobCard: { id: "jc1", departmentCode, wipKey: "A::B::DIVAN" }, ...more });
  const piece = { pieceNo: 2, totalPieces: 2 };
  assert.deepEqual(buildScanCall(ctx("WEBBING", { piece })), { route: "scan-complete", body: { jobCardId: "jc1", pieceNo: 2 } });
  assert.deepEqual(buildScanCall(ctx("FAB_CUT")), { route: "scan-complete-dept", body: { deptCode: "FAB_CUT" } });
  assert.deepEqual(buildScanCall(ctx("UPHOLSTERY", { piece })), { route: "scan-complete-shared", body: { wipKey: "A::B::DIVAN", pieceNo: 2 } });
  assert.deepEqual(buildScanCall(ctx("FRAMING", { wholeCard: true })), { route: "scan-complete", body: { jobCardId: "jc1", completeWholeCard: true } });
  // One scan finishes the row, so its second sticker is the same line; Packing
  // racks every box, and an outsource worker hands back every sticker.
  const other = { piece: { pieceNo: 1, totalPieces: 2 } };
  const same = (dept, more = {}) => scanKey(ctx(dept, { piece, ...more })) === scanKey(ctx(dept, { ...other, ...more }));
  assert.deepEqual([same("WEBBING"), same("FIBRE"), same("UPHOLSTERY"), same("PACKING"), same("FIBRE", { outsource: true })], [true, true, true, false, false]);
  assert.notEqual(scanKey(ctx("WEBBING")), scanKey({ ...ctx("WEBBING"), jobCard: { id: "jc2", departmentCode: "WEBBING" } }));
  // A finished row takes one more name per piece, so there each sticker counts.
  const done = (more) => { const c = ctx("FIBRE", more); return { ...c, jobCard: { ...c.jobCard, status: "COMPLETED" } }; };
  assert.notEqual(scanKey(done({ piece })), scanKey(done(other)));
});
