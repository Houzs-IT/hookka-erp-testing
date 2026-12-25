// A worker's scan of a step that was finished from WIP stock is refused with a
// reason: nobody is written on it and no minutes are earned.
import assert from "node:assert/strict";
import { all, appFor, balance, count, one, openWorkOrderDb, order, punchIn, rid, T1, T2, t as base } from "./_work-order-db.mjs";
import { allocateSpareToOrder, cardsFilledFromSpare, planSpareReturn, STEP_FROM_STOCK, stockFilledAmong } from "../src/api/lib/spare-wip-store.ts";
import { recomputePoStatusAndProgress } from "../src/api/routes/production-orders/_helpers.ts";
import { computeMonthlyEfficiencyByWorker } from "../src/api/lib/efficiency-allowance.ts";
import { todayYmdMalaysia } from "../src/api/lib/worker-penalties.ts";

const SOFA = { code: "5531-1A(LHF)", size: "28", fabric: "BF-1" };
const PILLOW = { code: "5543-LONG PILLOW", fabric: "BF-1" };
const ARM = { category: "SOFA", model: "5531", part: "Left Arm" };
const COVER = { category: "BEDFRAME", model: "5543", part: "Main" };

/** An order with one part's steps, up to `dept`, finished from WIP stock. */
async function filled(db, call, item, part, dept, beforeFill) {
  db.raw.exec("ALTER TABLE workers ADD COLUMN department_codes TEXT; ALTER TABLE departments ADD COLUMN is_production INTEGER DEFAULT 1");
  db.raw.exec("CREATE TABLE working_hour_entries (worker_id TEXT, department_code TEXT, date TEXT, hours REAL, category TEXT)");
  const o = (await call("GET", `/adj/spare-options?category=${part.category}&model=${part.model}`)).body.data;
  const saved = await call("POST", "/adj/wip-bulk", { requestId: rid(), lines: [{
    category: part.category, model: part.model, partId: o.parts.find((p) => p.partName === part.part).id,
    direction: "IN", reason: "FOUND", qty: 1, deptCode: dept, fabricCode: "BF-1",
  }] });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const [po] = await order(db, "a", "2027-01-01", [item]);
  beforeFill?.(po);
  const r = await allocateSpareToOrder(db, {
    orgId: "hookka", salesOrderId: "a", actor: { id: "u1", name: "Office" }, afterPo: (id) => recomputePoStatusAndProgress(db, id),
  });
  assert.equal(r.used.length, 1, JSON.stringify(r));
  const ids = all(db, "SELECT id FROM job_cards WHERE production_order_id = ?", po).map((c) => c.id);
  const marked = await cardsFilledFromSpare(db, ids);
  const cards = all(db, "SELECT * FROM job_cards WHERE production_order_id = ?", po).filter((c) => marked.has(c.id));
  assert.ok(cards.every((c) => c.status === "COMPLETED" && !c.pic1_id), "filled steps start done with nobody on them");
  assert.ok(cards.every((c) => count(db, "piece_pics WHERE job_card_id = ?", c.id) === 0));
  return { po, card: (d) => cards.find((c) => c.department_code === d) };
}
const stock = (db) => JSON.stringify([all(db, "SELECT code, stock_qty FROM wip_items ORDER BY code"), all(db, "SELECT id, qty FROM spare_wip ORDER BY id"),
  all(db, "SELECT id, balance_qty FROM raw_materials ORDER BY id"), one(db, "SELECT COUNT(*) AS n, SUM(total_cost_sen) AS s FROM cost_ledger")]);
/** Minutes the payslip's efficiency gives each worker today. */
async function minutes(db) {
  const day = todayYmdMalaysia(new Date());
  const m = await computeMonthlyEfficiencyByWorker(db, day, day);
  return [m.get("w1")?.prodMinutes ?? 0, m.get("w2")?.prodMinutes ?? 0];
}
/** Scan, then read the filled card back. */
async function scan(db, call, name, card, path, body, want, headers = T1) {
  const before = { stock: stock(db), min: await minutes(db) };
  const res = await call("POST", `/api/production-orders/${card.production_order_id}/${path}`, { workerId: headers === T1 ? "w1" : "w2", ...body }, headers);
  const now = one(db, "SELECT * FROM job_cards WHERE id = ?", card.id);
  const min = await minutes(db);
  const out = {
    case: name, http: res.status, code: res.body.code ?? (res.body.error ? String(res.body.error).slice(0, 200) : ""),
    pic1: now.pic1_name ?? "", pic2: now.pic2_name ?? "", card: now.status,
    piecePics: all(db, "SELECT piece_no, pic1_name, pic2_name FROM piece_pics WHERE job_card_id = ?", card.id).map((p) => `${p.piece_no}:${p.pic1_name || "-"}/${p.pic2_name || "-"}`).join(" "),
    stockMoved: stock(db) !== before.stock, minutes: `${before.min.join("/")} -> ${min.join("/")}`,
    stillMarked: (await cardsFilledFromSpare(db, [card.id])).has(card.id), reply: JSON.stringify({ a: res.body.data?.alreadyComplete, n: res.body.data?.completedCount ?? res.body.data?.completedJcIds?.length }),
  };
  assert.deepEqual([out.http, out.code, out.pic1, out.pic2, out.minutes], want, name);
  assert.deepEqual([out.card, out.stockMoved, out.stillMarked], ["COMPLETED", false, true], name);
  if (out.code === "STEP_FROM_STOCK") assert.equal(res.body.error, STEP_FROM_STOCK.error);
  return res;
}

const t = (name, fn) => base(name, async (_db, _call) => {
  const db = openWorkOrderDb();
  await fn(db, appFor(db));
});

const REFUSED = [409, "STEP_FROM_STOCK", "", "", "0/0 -> 0/0"];
/** Scan a card the normal way and read it back. */
async function work(db, call, card, path, body, who = "w1", headers = T1) {
  const res = await call("POST", `/api/production-orders/${card.production_order_id}/${path}`, { workerId: who, ...body }, headers);
  return { res, card: one(db, "SELECT * FROM job_cards WHERE id = ?", card.id) };
}

t("scan-complete, piece sticker", async (db, call) => {
  const o = await filled(db, call, SOFA, ARM, "WEBBING");
  punchIn(db, "w1", "WEBBING"); punchIn(db, "w2", "WEBBING");
  const c = o.card("WEBBING");
  await scan(db, call, "piece", c, "scan-complete", { jobCardId: c.id, pieceNo: 1 }, REFUSED);
  await scan(db, call, "piece, 2nd worker", c, "scan-complete", { jobCardId: c.id, pieceNo: 1 }, REFUSED, T2);
  assert.equal(count(db, "piece_pics WHERE job_card_id = ?", c.id), 0);
  assert.deepEqual(await balance(db), []);
});
t("scan-complete, whole card barcode", async (db, call) => {
  const o = await filled(db, call, SOFA, ARM, "WEBBING");
  punchIn(db, "w1", "WEBBING");
  const c = o.card("WEBBING");
  await scan(db, call, "barcode", c, "scan-complete", { jobCardId: c.id, completeWholeCard: true }, REFUSED);
  assert.equal(count(db, "piece_pics WHERE job_card_id = ?", c.id), 0);
});
// A sewn piece fills Fab Cut and Fab Sew of its part.
t("scan-complete-dept, the only card of the department", async (db, call) => {
  const o = await filled(db, call, PILLOW, COVER, "FAB_SEW");
  punchIn(db, "w1", "FAB_CUT"); punchIn(db, "w2", "FAB_CUT");
  const c = o.card("FAB_CUT");
  await scan(db, call, "dept", c, "scan-complete-dept", { deptCode: "FAB_CUT" }, REFUSED);
  await scan(db, call, "dept, 2nd worker", c, "scan-complete-dept", { deptCode: "FAB_CUT" }, REFUSED, T2);
  assert.equal(count(db, "piece_pics WHERE job_card_id = ?", c.id), 0);
  assert.deepEqual(await balance(db), []);
});
t("scan-complete-dept, only some cards of the department filled", async (db, call) => {
  const o = await filled(db, call, PILLOW, COVER, "FAB_SEW");
  punchIn(db, "w1", "FAB_CUT");
  const c = o.card("FAB_CUT");
  // A second part of the same order that stock did not fill.
  const open = { ...c, id: "jc-open", wip_key: "OTHER", wip_label: "OTHER PART", status: "WAITING", completed_date: null, completed_at: null };
  const cols = Object.keys(open);
  db.raw.prepare(`INSERT INTO job_cards (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).run(...cols.map((k) => open[k]));
  const { res, card } = await work(db, call, open, "scan-complete-dept", { deptCode: "FAB_CUT" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.data.completedJcIds, ["jc-open"]);
  assert.equal(card.pic1_name, "Ali");
  assert.equal(one(db, "SELECT pic1_id FROM job_cards WHERE id = ?", c.id).pic1_id || "", "");
  assert.equal(count(db, "piece_pics WHERE job_card_id = ?", c.id), 0);
});
t("scan-complete-shared, the only card of the department", async (db, call) => {
  const o = await filled(db, call, PILLOW, COVER, "FAB_SEW");
  db.raw.exec("UPDATE workers SET department_code = 'FAB_SEW'");
  punchIn(db, "w1", "FAB_SEW");
  const c = o.card("FAB_SEW");
  for (const [name, body] of [["shared", {}], ["shared, part sticker", { wipKey: c.wip_key, pieceNo: 1 }]]) {
    const res = await scan(db, call, name, c, "scan-complete-shared", body, [200, "", "", "", "0/0 -> 0/0"]);
    assert.deepEqual([res.body.data.alreadyComplete, res.body.data.fromStock, res.body.data.message], [true, true, STEP_FROM_STOCK.error], name);
  }
});
t("given back, the step is scanned as usual and a second worker still joins", async (db, call) => {
  const o = await filled(db, call, SOFA, ARM, "WEBBING");
  punchIn(db, "w1", "WEBBING"); punchIn(db, "w2", "WEBBING");
  const c = o.card("WEBBING");
  const back = await planSpareReturn(db, "hookka", { salesOrderId: "a" }, "Order cancelled", { id: "u1", name: "Office" });
  await db.batch(back.statements);
  // Ticked done with no PIC after the piece went back: not from stock.
  assert.equal((await stockFilledAmong(db, [{ id: c.id, status: "COMPLETED" }])).size, 0);
  // The sequence lock is not what is tested here: the earlier steps are done.
  db.raw.exec("UPDATE job_cards SET status = 'COMPLETED' WHERE department_code IN ('WOOD_CUT', 'FRAMING')");
  const first = await work(db, call, c, "scan-complete", { jobCardId: c.id, pieceNo: 1 });
  assert.equal(first.res.status, 200, JSON.stringify(first.res.body));
  assert.deepEqual([first.card.status, first.card.pic1_name], ["COMPLETED", "Ali"]);
  db.raw.exec("UPDATE piece_pics SET last_scan_at = NULL");
  const second = await work(db, call, c, "scan-complete", { jobCardId: c.id, pieceNo: 1 }, "w2", T2);
  assert.equal(second.res.status, 200, JSON.stringify(second.res.body));
  assert.deepEqual([second.card.pic1_name, second.card.pic2_name], ["Ali", "Siti"]);
});
t("a finished step someone worked on is not called filled from stock", async (db, call) => {
  const o = await filled(db, call, PILLOW, COVER, "FAB_SEW");
  db.raw.exec("UPDATE workers SET department_code = 'FAB_SEW'");
  punchIn(db, "w1", "FAB_SEW");
  const c = o.card("FAB_SEW");
  const back = await planSpareReturn(db, "hookka", { salesOrderId: "a" }, "Order cancelled", { id: "u1", name: "Office" });
  await db.batch(back.statements);
  db.raw.exec("UPDATE job_cards SET status = 'COMPLETED' WHERE department_code = 'FAB_CUT'");
  const first = await work(db, call, c, "scan-complete-shared", {});
  assert.equal(first.card.status, "COMPLETED", JSON.stringify(first.res.body));
  const again = await work(db, call, c, "scan-complete-shared", {});
  assert.deepEqual([again.res.status, again.res.body.data.alreadyComplete, again.res.body.data.fromStock], [200, true, undefined]);
});

/** Cancel and un-cancel the order by its real routes. */
async function cancelAndUncancel(db, call, po) {
  for (const step of ["cancel", "uncancel"]) {
    const res = await call("POST", `/api/production-orders/${po}/${step}`, {});
    assert.equal(res.status, 200, step + " " + JSON.stringify(res.body));
  }
}
t("cancelled and un-cancelled after a later step was done, the step is still from stock", async (db, call) => {
  const o = await filled(db, call, SOFA, ARM, "WEBBING");
  punchIn(db, "w1", "WEBBING");
  const c = o.card("WEBBING");
  db.raw.prepare("UPDATE job_cards SET status = 'COMPLETED', pic1_id = 'w2' WHERE production_order_id = ? AND wip_key = ? AND status <> 'COMPLETED'").run(o.po, c.wip_key);
  await cancelAndUncancel(db, call, o.po);
  assert.equal((await cardsFilledFromSpare(db, [c.id])).size, 0, "the mark is closed");
  const { res, card } = await work(db, call, c, "scan-complete", { jobCardId: c.id, pieceNo: 1 });
  assert.deepEqual([res.status, res.body.code, card.pic1_id || ""], [409, "STEP_FROM_STOCK", ""]);
  assert.equal(count(db, "piece_pics WHERE job_card_id = ? AND pic1_id <> ''", c.id), 0);
  assert.deepEqual(await minutes(db), [0, 0]);
});
t("a piece taken out as damaged leaves a step that is not from stock", async (db, call) => {
  const o = await filled(db, call, SOFA, ARM, "WEBBING");
  const c = o.card("WEBBING");
  const use = one(db, "SELECT use_id FROM spare_wip_use_cards WHERE job_card_id = ?", c.id).use_id;
  db.raw.prepare("INSERT INTO spare_wip_moves (id, org_id, spare_id, kind, qty, use_id, reason, created_at) VALUES (?, 'hookka', 'x', 'NOT_RETURNED', 1, ?, 'Taken out by ADJ-1', '2026-12-25')").run(`spr-${use}`, use);
  db.raw.prepare("UPDATE spare_wip_use_cards SET active = 0 WHERE use_id = ?").run(use);
  // Made again and ticked done by the office, with no PIC: a scan is a normal one.
  assert.equal((await stockFilledAmong(db, [{ id: c.id, status: "COMPLETED" }])).size, 0);
});

t("a name picked for the waiting step comes off when stock fills it: no minutes without a scan", async (db, call) => {
  const o = await filled(db, call, SOFA, ARM, "WEBBING", (po) =>
    db.raw.prepare("UPDATE job_cards SET pic1_id = 'w1', pic1_name = 'Ali', pic2_id = 'w2', pic2_name = 'Siti' WHERE production_order_id = ?").run(po));
  const c = one(db, "SELECT * FROM job_cards WHERE id = ?", o.card("WEBBING").id);
  assert.deepEqual([c.pic1_id || "", c.pic1_name || "", c.pic2_id || "", c.pic2_name || ""], ["", "", "", ""]);
  // A step stock did not fill keeps the name the office picked.
  const waiting = all(db, "SELECT pic1_name FROM job_cards WHERE production_order_id = ? AND status <> 'COMPLETED'", o.po);
  assert.ok(waiting.length > 0 && waiting.every((w) => w.pic1_name === "Ali"));
  assert.deepEqual(await minutes(db), [0, 0]);
});
t("the production sheet may not put a name on a step filled from stock; the other rows save", async (db, call) => {
  const o = await filled(db, call, SOFA, ARM, "WEBBING");
  const c = o.card("WEBBING");
  const read = (id) => one(db, "SELECT status, pic1_id, pic2_id, due_date FROM job_cards WHERE id = ?", id);
  for (const body of [{ pic1Id: "w1", pic1Name: "Ali" }, { pic2Id: "w2", pic2Name: "Siti" }]) {
    const res = await call("PUT", `/api/production-orders/${o.po}`, { jobCardId: c.id, ...body });
    assert.deepEqual([res.status, res.body.code], [409, "NO_WORKER_ON_STOCK_STEP"], JSON.stringify(res.body));
  }
  assert.deepEqual([read(c.id).pic1_id || "", read(c.id).pic2_id || ""], ["", ""]);
  assert.deepEqual(await minutes(db), [0, 0]);

  const open = one(db, "SELECT id FROM job_cards WHERE production_order_id = ? AND status <> 'COMPLETED'", o.po);
  const bulk = await call("POST", "/api/production-orders/bulk-patch", { patches: [c.id, open.id].map((jobCardId) => ({ poId: o.po, jobCardId, pic1Id: "w1" })) });
  assert.match(JSON.stringify(bulk.body), /filled from stock/);
  assert.deepEqual([read(c.id).pic1_id || "", read(open.id).pic1_id], ["", "w1"]);

  // A date still saves, and clearing the (empty) name is no reason to refuse.
  const date = await call("PUT", `/api/production-orders/${o.po}`, { jobCardId: c.id, dueDate: "2027-01-02", pic1Id: null });
  assert.equal(date.status, 200, JSON.stringify(date.body));
  assert.equal(read(c.id).due_date, "2027-01-02");
});
