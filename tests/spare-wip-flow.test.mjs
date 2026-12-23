// Spare WIP against real SQL: adjust in and out, use on a new order, return.
import test from "node:test";
import assert from "node:assert/strict";
import { hasSqlite, openDb, seed, confirmOrder } from "./_spare-wip-db.mjs";
import {
  allocateSpareToOrder, applySpareAdjustments, describeAllocation, loadSpareHistory, loadSpareMarks, loadSpareRows,
  loadSpareCatalog, modelOptions, planSpareReturn, spareByCode, NOT_FROM_SPARE_SQL,
} from "../src/api/lib/spare-wip-store.ts";
import { reconcileWip } from "../src/api/lib/wip-expected.ts";
import { cascadeSOStatusToPOs } from "../src/api/routes/sales-orders/_helpers.ts";
import { applyWipInventoryChange } from "../src/api/routes/production-orders/_helpers.ts";
import { planWipReset } from "../src/api/lib/wip-reset.ts";

const org = "hookka";
const actor = { id: "u1", name: "Tester" };
const t = (name, fn) =>
  test(name, { skip: !hasSqlite && "needs node:sqlite" }, async () => {
    const db = openDb();
    seed(db);
    await fn(db);
  });

const all = (db, sql, ...a) => db.raw.prepare(sql).all(...a);
const one = (db, sql, ...a) => db.raw.prepare(sql).get(...a);
const stock = (db, code) => one(db, "SELECT stock_qty AS q FROM wip_items WHERE code = ?", code)?.q ?? 0;
const spareQty = (db, code) => one(db, "SELECT COALESCE(SUM(qty),0) AS q FROM spare_wip WHERE wip_code = ?", code).q;
const doneCards = (db, poId) =>
  all(db, "SELECT * FROM job_cards WHERE production_order_id = ? AND status = 'COMPLETED' ORDER BY id", poId);
const depts = (cards) => cards.map((c) => c.department_code).sort();

let seq = 0;
const save = (db, lines, extra = {}) =>
  applySpareAdjustments(db, { orgId: org, actor, requestId: `r${++seq}`, lines, ...extra });
async function line(db, category, model, partName, deptCode, extra = {}, product) {
  const o = modelOptions(await loadSpareCatalog(db, org), category, model, ["24", "28", "30"]);
  const part = o.parts.find((p) => p.partName === partName && (!product || p.products[0].code === product));
  assert.ok(part, `${model} ${partName}`);
  return { category, model, partId: part.id, deptCode, direction: "IN", qty: 1, reason: "FOUND", ...extra };
}
const allocate = (db, id, more = {}) => allocateSpareToOrder(db, { orgId: org, salesOrderId: id, actor, ...more });

/** stored = derived from the job cards + spare, for every code. */
async function assertBalanced(db) {
  const camel = (rows) => rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k.replace(/_([a-z])/g, (_, c) => c.toUpperCase()), v])));
  const pos = camel(all(db, "SELECT * FROM production_orders WHERE status <> 'CANCELLED'"));
  const cards = camel(all(db, "SELECT * FROM job_cards"));
  const stored = camel(all(db, "SELECT id, code, stock_qty FROM wip_items"));
  const r = reconcileWip(pos, cards, stored, spareByCode(await loadSpareRows(db, org)));
  assert.deepEqual(r.rows, [], "WIP stock must equal completions + spare");
  return r;
}

// --- adjustments -------------------------------------------------------------
t("in and out: creates the WIP row, keeps history, posts no cost", async (db) => {
  const cushion = await line(db, "SOFA", "5531", "Back Cushion", "FRAMING", { sizeCode: "28", qty: 5, notes: "shelf 2" });
  const r = await save(db, [cushion]);
  assert.equal(r.ok, true);
  assert.equal(r.saved[0].wipCode, "5531 -Back Cushion 28 (Frame)");
  assert.match(r.saved[0].adjNo, /^ADJ-\d{4}-001$/);
  assert.equal(stock(db, "5531 -Back Cushion 28 (Frame)"), 5);
  await save(db, [{ ...cushion, direction: "OUT", qty: 2, reason: "DAMAGED" }]);
  assert.equal(stock(db, "5531 -Back Cushion 28 (Frame)"), 3);
  assert.equal(spareQty(db, "5531 -Back Cushion 28 (Frame)"), 3);
  const h = await loadSpareHistory(db, org, "5531 -Back Cushion 28 (Frame)");
  assert.deepEqual(h.map((m) => [m.kind, m.qty, m.by]).sort(), [["IN", 5, "Tester"], ["OUT", 2, "Tester"]]);
  assert.deepEqual(all(db, "SELECT DISTINCT total_cost_sen AS c, type FROM stock_adjustments").map((x) => [x.c, x.type]), [[0, "WIP"]]);
  await assertBalanced(db);
});

t("taking off more than the spare is refused and says who owns the rest", async (db) => {
  const l = await line(db, "SOFA", "5531", "Left Arm", "FRAMING", { qty: 2 });
  await save(db, [l]);
  db.raw.exec("UPDATE wip_items SET stock_qty = 7");
  const id = one(db, "SELECT id FROM wip_items").id;
  const r = await save(db, [{ wipItemId: id, direction: "OUT", qty: 3, reason: "COUNT_CORRECTION" }]);
  assert.equal(r.ok, false);
  assert.match(r.errors[0].message, /Only 2 spare 5531 -Left Arm \(Frame\) can be taken off\. The other 5 belong to open orders/);
  assert.equal(stock(db, "5531 -Left Arm (Frame)"), 7);
  assert.equal(spareQty(db, "5531 -Left Arm (Frame)"), 2);
});

t("50+ lines: one bad line stops them all and each error names its line", async (db) => {
  const ok = await line(db, "SOFA", "5530", "Base", "FRAMING", { sizeCode: "28" }, "5530-2A(LHF)");
  const lines = Array.from({ length: 60 }, () => ({ ...ok }));
  lines[7] = { ...ok, sizeCode: "" };
  lines[30] = { ...ok, qty: 1.5 };
  const r = await save(db, lines);
  assert.equal(r.ok, false);
  assert.deepEqual(r.errors.map((e) => [e.line, e.field]), [[8, "size"], [31, "qty"]]);
  assert.equal(all(db, "SELECT * FROM stock_adjustments").length, 0);
  assert.equal(all(db, "SELECT * FROM spare_wip").length, 0);
  const good = await save(db, lines.map(() => ({ ...ok })));
  assert.equal(good.saved.length, 60);
  assert.equal(new Set(good.saved.map((s) => s.adjNo)).size, 60);
  assert.equal(spareQty(db, "5530-2A(LHF) -Base 28 (Frame)"), 60);
  assert.equal(all(db, "SELECT * FROM spare_wip").length, 1, "same piece, one record");
});

t("a retry or double click of one save posts once", async (db) => {
  const lines = [await line(db, "SOFA", "5531", "Left Arm", "FOAM", { qty: 4 })];
  const input = { orgId: org, actor, requestId: "same", lines };
  const first = await applySpareAdjustments(db, input);
  const again = await applySpareAdjustments(db, input);
  assert.equal(again.replayed, true);
  assert.deepEqual(again.saved, first.saved);
  // Both past the first check, then the other one commits.
  const race = { ...input, requestId: "race" };
  db.beforeBatch = async () => { await applySpareAdjustments(db, race); };
  assert.equal((await applySpareAdjustments(db, race)).replayed, true);
  assert.equal(spareQty(db, "5531 -Left Arm (Foam)"), 8);
  const changed = await applySpareAdjustments(db, { ...input, lines: [{ ...lines[0], qty: 9 }] });
  assert.equal(changed.status, 409);
  assert.equal(spareQty(db, "5531 -Left Arm (Foam)"), 8);
});

t("two people taking the last piece: one is refused, spare never goes below zero", async (db) => {
  const l = await line(db, "SOFA", "5531", "Left Arm", "FOAM");
  await save(db, [l]);
  const out = { ...l, direction: "OUT", reason: "DAMAGED" };
  db.beforeBatch = async () => { assert.equal((await save(db, [out])).ok, true); };
  const second = await save(db, [out]);
  assert.equal(second.status, 409);
  assert.equal(spareQty(db, "5531 -Left Arm (Foam)"), 0);
  assert.equal(stock(db, "5531 -Left Arm (Foam)"), 0);
});

t("out in the same save can use what an earlier line put in", async (db) => {
  const l = await line(db, "SOFA", "5531", "Left Arm", "FOAM", { qty: 2 });
  const r = await save(db, [l, { ...l, direction: "OUT", qty: 1, reason: "OTHER" }]);
  assert.equal(r.ok, true);
  assert.equal(spareQty(db, "5531 -Left Arm (Foam)"), 1);
});

t("a row picked from the WIP list becomes the same record as the picker's", async (db) => {
  await confirmOrder(db, "a", [{ code: "5531-2A(LHF)", size: "28" }]);
  db.raw.exec("INSERT INTO wip_items (id, code, type, dept_status, stock_qty, status) VALUES ('w1','5531 -Back Cushion 28 (Frame)','CUSHION','FRAMING',0,'COMPLETED'), ('w2','OLD THING','BASE','FRAMING',1,'COMPLETED')");
  await save(db, [await line(db, "SOFA", "5531", "Back Cushion", "FRAMING", { sizeCode: "28" })]);
  const r = await save(db, [
    { wipItemId: "w1", direction: "IN", qty: 2, reason: "FOUND" },
    { wipItemId: "w2", direction: "IN", qty: 1, reason: "FOUND" },
  ]);
  assert.deepEqual(r.saved.map((s) => s.autoMatch), [true, false], "the unknown one is adjustable but never matched");
  assert.equal(all(db, "SELECT * FROM spare_wip WHERE wip_code LIKE '5531%'").length, 1);
  assert.equal(spareQty(db, "5531 -Back Cushion 28 (Frame)"), 3);
});

t("a special that is not on the owner's list is refused; the source is kept", async (db) => {
  const l = await line(db, "SOFA", "5531", "Left Arm", "FOAM", { specials: ["Made up"] });
  assert.match((await save(db, [l])).errors[0].message, /not on the special order list/);
  await save(db, [{ ...l, specials: ['Back Aligned 5"'] }], { source: { type: "STOCK_TAKE", ref: "ST-1" } });
  assert.deepEqual({ ...one(db, "SELECT source_type, source_ref FROM spare_wip_moves") }, { source_type: "STOCK_TAKE", source_ref: "ST-1" });
});

// --- reset -------------------------------------------------------------------
t("reset keeps spare, and drift stays visible instead of hiding in it", async (db) => {
  await save(db, [await line(db, "SOFA", "5531", "Left Arm", "FRAMING", { qty: 4 })]);
  db.raw.exec("UPDATE wip_items SET stock_qty = 9");
  const stored = [{ id: one(db, "SELECT id FROM wip_items").id, code: "5531 -Left Arm (Frame)", stockQty: 9 }];
  const spare = spareByCode(await loadSpareRows(db, org));
  const r = reconcileWip([], [], stored, spare);
  assert.deepEqual(r.rows, [{ code: "5531 -Left Arm (Frame)", storedQty: 9, expectedQty: 4, spareQty: 4, diff: 5 }]);
  assert.deepEqual(planWipReset(r, stored).updates.map((u) => u.delta), [-5], "reset lands on 4, the spare");
});

// --- use ---------------------------------------------------------------------
t("Webbing-done cushion: frame steps are done, Foam Cutting is not, stock moves over", async (db) => {
  await save(db, [await line(db, "SOFA", "5531", "Back Cushion", "WEBBING", { sizeCode: "28", qty: 2 })]);
  const [po] = await confirmOrder(db, "a", [{ code: "5530-1A(LHF)", size: "28" }]);
  const seen = [];
  const r = await allocate(db, "a", { afterPo: async (id) => seen.push(id) });
  assert.equal(r.used.length, 1);
  assert.deepEqual(r.failures, []);
  assert.deepEqual(seen, [po]);
  const done = doneCards(db, po);
  assert.deepEqual(depts(done), ["FRAMING", "WEBBING", "WOOD_CUT"]);
  assert.ok(done.every((c) => c.pic1_name === "" && c.pic1_id === null), "no worker is invented");
  assert.ok(done.every((c) => c.actual_minutes === 0 && c.completed_date), "no minutes of output");
  assert.equal(stock(db, "5531 -Back Cushion 28 (Webbing)"), 1);
  assert.equal(stock(db, "5530 -Back Cushion 28 (Webbing)"), 1);
  assert.equal(all(db, "SELECT * FROM labor_post_marks").length, 3);
  assert.equal(all(db, "SELECT * FROM rm_consume_marks").length, 3);
  assert.match(describeAllocation(r)[0], /Used spare 5531 -Back Cushion 28 \(Webbing\) x1 on SO-a-01: done up to Webbing/);
  const marks = await loadSpareMarks(db, org, { salesOrderId: "a" });
  assert.equal(marks.size, 3);
  assert.equal(marks.get(done[0].id).wipCode, "5531 -Back Cushion 28 (Webbing)");
  await assertBalanced(db);
});

t("Foam-Bonding-done piece finishes Foam Cutting too, never the fabric steps", async (db) => {
  await save(db, [await line(db, "SOFA", "5531", "Left Arm", "FOAM")]);
  const [po] = await confirmOrder(db, "a", [{ code: "5531-1A(LHF)", size: "28" }]);
  await allocate(db, "a");
  assert.deepEqual(depts(doneCards(db, po)), ["FOAM", "FOAM_CUTTING", "FRAMING", "WEBBING", "WOOD_CUT"]);
  await assertBalanced(db);
});

t("furthest finished piece goes first; a cut-foam piece can join a webbed one", async (db) => {
  await save(db, [
    await line(db, "SOFA", "5531", "Left Arm", "WOOD_CUT"),
    await line(db, "SOFA", "5531", "Left Arm", "WEBBING"),
    await line(db, "SOFA", "5531", "Left Arm", "FOAM_CUTTING"),
  ]);
  const [po] = await confirmOrder(db, "a", [{ code: "5531-1A(LHF)", size: "28" }]);
  const r = await allocate(db, "a");
  // The cut arm is left over from the left side, so it becomes the right arm.
  assert.deepEqual(r.used.map((u) => u.deptCode), ["WEBBING", "FOAM_CUTTING", "WOOD_CUT"]);
  assert.deepEqual(depts(doneCards(db, po)), ["FOAM_CUTTING", "FRAMING", "WEBBING", "WOOD_CUT", "WOOD_CUT"]);
  assert.equal(spareQty(db, "5531 -Left Arm (WC)"), 0);
  await assertBalanced(db);
});

t("any-size Wood Cut cushion fits an order of any size", async (db) => {
  await save(db, [await line(db, "SOFA", "5531", "Back Cushion", "WOOD_CUT", { anySize: true, qty: 2 })]);
  const [po] = await confirmOrder(db, "a", [{ code: "5531-2A(LHF)", size: "30" }]);
  await allocate(db, "a");
  assert.equal(stock(db, "5531 -Back Cushion (WC)"), 0);
  assert.equal(stock(db, "5531 -Back Cushion 30 (WC)"), 2);
  assert.deepEqual(depts(doneCards(db, po)), ["WOOD_CUT"]);
  await assertBalanced(db);
});

t("a divan set needs both pieces; one piece is not used", async (db) => {
  const divan = await line(db, "BEDFRAME", "1007", "Divan", "FRAMING", { sizeCode: "K", divanHeightInches: 8 });
  await save(db, [divan]);
  await confirmOrder(db, "a", [{ code: "1003-(K)", divan: 8, gap: 40, leg: 6 }]);
  assert.equal((await allocate(db, "a")).used.length, 0);
  await save(db, [divan]);
  const r = await allocate(db, "a");
  assert.deepEqual(r.used.map((u) => u.qty), [2]);
  await assertBalanced(db);
});

t("same order run twice, or two orders at once: a piece is used once", async (db) => {
  await save(db, [await line(db, "SOFA", "5531", "Left Arm", "FOAM")]);
  await confirmOrder(db, "a", [{ code: "5531-1A(LHF)", size: "28" }]);
  await confirmOrder(db, "b", [{ code: "5531-1A(LHF)", size: "28" }]);
  let other;
  db.beforeBatch = async () => { other = await allocate(db, "b"); };
  const mine = await allocate(db, "a");
  assert.equal(other.used.length + mine.used.length, 1);
  assert.equal((await allocate(db, "b")).used.length, 0, "a retry takes nothing more");
  assert.equal(spareQty(db, "5531 -Left Arm (Foam)"), 0);
  await assertBalanced(db);
});

t("a step started in between is left alone and the piece stays spare", async (db) => {
  await save(db, [await line(db, "SOFA", "5531", "Left Arm", "FOAM")]);
  const [po] = await confirmOrder(db, "a", [{ code: "5531-1A(LHF)", size: "28" }]);
  db.beforeBatch = () => db.raw.exec("UPDATE job_cards SET status = 'IN_PROGRESS' WHERE department_code = 'WOOD_CUT' AND wip_label LIKE '%Left Arm%'");
  assert.equal((await allocate(db, "a")).used.length, 0);
  assert.equal(doneCards(db, po).length, 0);
  assert.equal(spareQty(db, "5531 -Left Arm (Foam)"), 1);
});

t("a part whose Upholstery is already done takes no spare", async (db) => {
  await save(db, [await line(db, "BEDFRAME", "1003", "Divan", "WEBBING", { sizeCode: "K", divanHeightInches: 8, qty: 2 })]);
  await confirmOrder(db, "a", [{ code: "1003-(K)", divan: 8, gap: 40, leg: 6 }]);
  db.raw.exec("UPDATE job_cards SET status = 'COMPLETED' WHERE department_code = 'UPHOLSTERY' AND wip_type = 'DIVAN'");
  assert.equal((await allocate(db, "a")).used.length, 0);
});

t("consignment, cancelled, service and repair orders take nothing", async (db) => {
  await save(db, [await line(db, "SOFA", "5531", "Left Arm", "FOAM", { qty: 9 })]);
  const item = [{ code: "5531-1A(LHF)", size: "28" }];
  await confirmOrder(db, "co", item, { source: "CO" });
  await confirmOrder(db, "x", item, { status: "CANCELLED" });
  await confirmOrder(db, "s", item, { service: true });
  await confirmOrder(db, "r", item);
  db.raw.exec("UPDATE production_orders SET repairscope = '{\"depts\":[\"FOAM\"]}' WHERE sales_order_id = 'r'");
  for (const id of ["co", "x", "s", "r"]) assert.equal((await allocate(db, id)).used.length, 0, id);
});

t("fabric pieces: used when their Fab Cut card is theirs alone, else left", async (db) => {
  const cover = await line(db, "BEDFRAME", "5543", "Main", "FAB_SEW", { fabricCode: "BF-1" });
  await save(db, [cover]);
  const [po] = await confirmOrder(db, "a", [{ code: "5543-LONG PILLOW", fabric: "BF-1" }]);
  assert.equal((await allocate(db, "a")).used.length, 1);
  assert.deepEqual(depts(doneCards(db, po)), ["FAB_CUT", "FAB_SEW"]);
  await assertBalanced(db);
  await save(db, [await line(db, "BEDFRAME", "1003", "HB", "FAB_SEW", { fabricCode: "BF-1", sizeCode: "K", totalHeightInches: 54 })]);
  await confirmOrder(db, "b", [{ code: "1003-(K)", fabric: "BF-1", divan: 8, gap: 40, leg: 6 }]);
  assert.equal((await allocate(db, "b")).used.length, 0, "that Fab Cut also cuts the divan");
});

t("a failure never throws and is reported in words", async (db) => {
  await save(db, [await line(db, "SOFA", "5531", "Left Arm", "FOAM")]);
  await confirmOrder(db, "a", [{ code: "5531-1A(LHF)", size: "28" }]);
  db.failBatch = new Error("connection reset");
  const r = await allocate(db, "a");
  assert.equal(r.used.length, 0);
  assert.match(r.failures[0], /could not be checked.*The order itself is confirmed/);
  db.failBatch = null;
  assert.equal(spareQty(db, "5531 -Left Arm (Foam)"), 1);
});

// --- return ------------------------------------------------------------------
async function usedArm(db) {
  await save(db, [await line(db, "SOFA", "5531", "Left Arm", "FOAM")]);
  const [po] = await confirmOrder(db, "a", [{ code: "5531-1A(LHF)", size: "28" }]);
  assert.equal((await allocate(db, "a")).used.length, 1);
  return po;
}

t("a cancel returns the piece once, and only once", async (db) => {
  const po = await usedArm(db);
  const plan = await planSpareReturn(db, org, { salesOrderId: "a" }, "Order cancelled", actor);
  const twin = await planSpareReturn(db, org, { salesOrderId: "a" }, "Order cancelled", actor);
  await db.batch(plan.statements);
  assert.equal(doneCards(db, po).length, 0);
  assert.equal(spareQty(db, "5531 -Left Arm (Foam)"), 1);
  for (const [table, col] of [["labor_post_marks", "job_card_id"], ["rm_consume_marks", "po_id"]]) {
    assert.ok(all(db, `SELECT ${col} AS k FROM ${table}`).every((m) => m.k.startsWith("returned:")), "the steps are charged again when really made");
  }
  await assert.rejects(db.batch(twin.statements), "a second return of the same use cannot commit");
  assert.equal((await planSpareReturn(db, org, { salesOrderId: "a" }, "again", actor)).statements.length, 0);
  assert.equal(spareQty(db, "5531 -Left Arm (Foam)"), 1);
  await assertBalanced(db);
  assert.equal((await allocate(db, "a")).used.length, 1, "an un-cancelled order may take it again");
  await assertBalanced(db);
});

t("undoing any one of the cards returns the whole piece", async (db) => {
  const po = await usedArm(db);
  const middle = doneCards(db, po).find((c) => c.department_code === "FRAMING");
  await db.batch((await planSpareReturn(db, org, { jobCardId: middle.id }, "Completion undone", actor)).statements);
  assert.equal(doneCards(db, po).length, 0);
  assert.equal(spareQty(db, "5531 -Left Arm (Foam)"), 1);
  await assertBalanced(db);
});

t("a piece Upholstery has taken is not returned, and that is written down", async (db) => {
  await usedArm(db);
  db.raw.exec("UPDATE job_cards SET status = 'IN_PROGRESS' WHERE department_code = 'UPHOLSTERY' AND wip_label LIKE '%Left Arm%'");
  const plan = await planSpareReturn(db, org, { salesOrderId: "a" }, "Order cancelled", actor);
  assert.equal(plan.returned.length, 0);
  assert.equal(plan.notReturned.length, 1);
  await db.batch(plan.statements);
  assert.equal(spareQty(db, "5531 -Left Arm (Foam)"), 0);
  assert.equal((await loadSpareHistory(db, org, "5531 -Left Arm (Foam)")).filter((m) => m.kind === "NOT_RETURNED").length, 1);
});

t("cards finished from spare do not count as production started", async (db) => {
  await usedArm(db);
  const started = () =>
    all(db, `SELECT jc.id FROM job_cards jc WHERE jc.status NOT IN ('WAITING','CANCELLED') AND ${NOT_FROM_SPARE_SQL}`).length;
  assert.equal(started(), 0);
  db.raw.exec("UPDATE job_cards SET status = 'IN_PROGRESS' WHERE department_code = 'FAB_SEW'");
  assert.ok(started() > 0);
});

// --- the same answer as the floor's own completions ---------------------------
t("stock after using a spare = stock after the floor finishes the same steps", async (db) => {
  await usedArm(db);
  const bySpare = all(db, "SELECT code, stock_qty FROM wip_items WHERE stock_qty <> 0 ORDER BY code").map((r) => ({ ...r }));

  const other = openDb();
  seed(other);
  const [po] = await confirmOrder(other, "a", [{ code: "5531-1A(LHF)", size: "28" }]);
  const camel = (r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k.replace(/_([a-z])/g, (_, c) => c.toUpperCase()), v]));
  for (const dept of ["WOOD_CUT", "FRAMING", "WEBBING", "FOAM_CUTTING", "FOAM"]) {
    const cards = all(other, "SELECT * FROM job_cards WHERE production_order_id = ?", po).map(camel);
    const card = cards.find((c) => c.departmentCode === dept && c.wipLabel.includes("Left Arm"));
    const done = { ...card, status: "COMPLETED" };
    other.raw.prepare("UPDATE job_cards SET status = 'COMPLETED' WHERE id = ?").run(card.id);
    await applyWipInventoryChange(other, camel(one(other, "SELECT * FROM production_orders WHERE id = ?", po)), done, "COMPLETED",
      cards.map((c) => (c.id === card.id ? done : c)), card.status);
  }
  const byFloor = all(other, "SELECT code, stock_qty FROM wip_items WHERE stock_qty <> 0 ORDER BY code").map((r) => ({ ...r }));
  assert.ok(byFloor.length > 0);
  assert.deepEqual(bySpare, byFloor);
});

t("the real order cancel: piece back, every card cancelled, undo leaves them open", async (db) => {
  db.raw.exec("ALTER TABLE production_orders ADD COLUMN pre_cancel_status TEXT");
  db.raw.exec("ALTER TABLE production_orders ADD COLUMN is_stock INTEGER");
  db.raw.exec("ALTER TABLE production_orders ADD COLUMN stock_origin_so_id TEXT");
  db.raw.exec("CREATE TABLE cost_ledger (id TEXT, type TEXT, item_type TEXT, item_id TEXT, batch_id TEXT, qty REAL, direction TEXT, unit_cost_sen INTEGER, total_cost_sen INTEGER, ref_type TEXT, ref_id TEXT, notes TEXT)");
  const po = await usedArm(db);
  const by = { orgId: org, actor };
  const cancel = await cascadeSOStatusToPOs(db, "a", "CANCELLED", "IN_PRODUCTION", "2026-12-23T00:00:00Z", by);
  assert.ok(cancel.actions.some((a) => /Returned to spare: 5531 -Left Arm \(Foam\) x1/.test(a)));
  await db.batch(cancel.statements);
  assert.equal(spareQty(db, "5531 -Left Arm (Foam)"), 1);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM job_cards WHERE production_order_id = ? AND status <> 'CANCELLED'", po).n, 0);
  await assertBalanced(db);
  const undo = await cascadeSOStatusToPOs(db, "a", "IN_PRODUCTION", "CANCELLED", "2026-12-23T00:00:00Z", by);
  await db.batch(undo.statements);
  assert.equal(doneCards(db, po).length, 0);
  assert.equal((await allocate(db, "a")).used.length, 1);
  await assertBalanced(db);
});
