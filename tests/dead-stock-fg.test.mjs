// Finished dead stock through the real endpoints: in, on the shelf, used by a
// confirmed order, given back, taken off. Real SQL (see _spare-wip-db.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { all, BED, confirm, heldBy, one, order, save, SOFA, t } from "./_dead-stock-app.mjs";
import { cascadeSOStatusToPOs } from "../src/api/routes/sales-orders/_helpers.ts";
import {
  attachCustomerSO, fetchPO, recomputePoStatusAndProgress,
} from "../src/api/routes/production-orders/_helpers.ts";
import { postProductionOrderCompletion } from "../src/api/lib/fg-completion.ts";
import { buildReadyPlanning } from "../src/lib/delivery-pipeline.ts";
import { loadPreparedProduction } from "../src/api/lib/production-stock.ts";
import { completedPriceSen, costRatio, productionStockAt } from "../src/lib/production-stock.ts";
import { loadStockMatches } from "../src/api/lib/stock-allocations.ts";
import { loadSoLinePriceIndex, priceForItem } from "../src/api/lib/do-value.ts";

t("lists: products with a BOM say what they vary by", async (db, call) => {
  const o = (await call("GET", "/adj/fg-options")).body.data;
  const find = (c) => o.products.find((p) => p.productCode === c);
  assert.deepEqual(find("1003-(K)").asks, { fabric: true, seatSize: false, divan: true, totalHeight: true, leg: true });
  assert.deepEqual(find("5531-1A(LHF)").asks, { fabric: true, seatSize: true, divan: false, totalHeight: false, leg: true });
  assert.equal(find("NOSTEPS"), undefined);
  assert.deepEqual([o.fabrics, o.gaps, o.legHeights, o.sofaLegHeights], [["BF-1", "BF-2"], [12, 14], [2, 4], [4]]);
});

t("in: one finished order per piece, every step complete, no date, worker, pay or material", async (db, call) => {
  const r = await save(call, [{ ...BED, qty: 2 }, SOFA]);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.data[0].poNos.length, 2);
  const pos = all(db, "SELECT * FROM production_orders");
  assert.equal(pos.length, 3);
  assert.ok(pos.every((p) => p.status === "COMPLETED" && p.progress === 100 && p.is_stock === 1 && p.sales_order_id === p.stock_origin_so_id));
  const cards = all(db, "SELECT * FROM job_cards");
  assert.ok(cards.every((c) => c.status === "COMPLETED" && c.completed_date === null && !c.pic1_id && c.actual_minutes === 0));
  for (const p of pos) assert.ok(cards.some((c) => c.production_order_id === p.id && c.department_code === "FAB_CUT"), "each piece has its own Fab Cut card");
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM labor_post_marks").n, cards.length);
  assert.deepEqual(all(db, "SELECT type, total_cost_sen, qty_delta FROM stock_adjustments ORDER BY adj_no").map((a) => ({ ...a })), [
    { type: "FG", total_cost_sen: 0, qty_delta: 2 }, { type: "FG", total_cost_sen: 0, qty_delta: 1 },
  ]);
  // Boxes on hand, stock events and the lots agree.
  const boxes = one(db, "SELECT COUNT(*) AS n FROM fg_units WHERE status = 'PACKED' AND batch_id IS NOT NULL").n;
  assert.equal(boxes, 7, "two beds of three boxes and one sofa");
  assert.equal(one(db, "SELECT SUM(direction) AS n FROM fg_stock_events").n, boxes);
  assert.equal(one(db, "SELECT SUM(remaining_qty) AS n FROM fg_batches").n, boxes);
  assert.equal(one(db, "SELECT SUM(unit_cost_sen) AS n FROM fg_batches").n, 0);
  const shelf = (await call("GET", "/adj/fg-shelf")).body.data;
  assert.deepEqual(shelf.map((s) => [s.productCode, s.qty]), [["1003-(K)", 2], ["5531-1A(LHF)", 1]]);
});

t("the same save twice is one save; a wrong line saves nothing", async (db, call) => {
  await save(call, [BED], "same");
  const again = await save(call, [BED], "same");
  assert.deepEqual([again.status, again.body.replayed], [200, true]);
  assert.equal((await save(call, [SOFA], "same")).status, 409);
  const bad = await save(call, [BED, { ...BED, gapInches: null }, { ...SOFA, seatSize: "99" }, { ...BED, specials: ["typed"] }, { ...BED, fabricCode: "SCREW" }]);
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.body.errors.map((e) => [e.line, e.field]), [[2, "gap"], [3, "seatSize"], [4, "special"], [5, "fabric"]]);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM production_orders").n, 1);
});

t("confirm uses the exact piece by itself: nothing is produced, order is ready, history says so", async (db, call) => {
  await save(call, [BED]);
  order(db, "a", { special: "front drawer" });
  const r = await confirm(call, "a");
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 600));
  const pos = all(db, "SELECT * FROM production_orders WHERE sales_order_id = 'a'");
  assert.equal(pos.length, 1);
  assert.equal(one(db, "SELECT status FROM sales_orders WHERE id = 'a'").status, "READY_TO_SHIP");
  assert.match(one(db, "SELECT auto_actions AS a FROM so_status_changes").a, /Used 1 finished dead stock 1003-\(K\): SOH-/);
  assert.equal(one(db, "SELECT action FROM stock_allocations").action, "ALLOCATE");
  assert.deepEqual((await call("GET", "/adj/fg-shelf")).body.data, []);
  const out = await fetchPO(db, pos[0].id);
  await attachCustomerSO(db, [out]).catch(() => {});
  assert.ok(out.jobCards.length > 5 && out.jobCards.every((j) => j.status === "COMPLETED" && j.fromSpare === "1003-(K)"));
  // The screen shows the day the order took it; the stored date stays empty (pay, output, P&L).
  assert.ok(out.jobCards.every((j) => /^\d{4}-\d\d-\d\d$/.test(j.fromSpareOn) && !j.completedDate), "BUG-2026-12-24-987");
  assert.equal(one(db, "SELECT COUNT(completed_date) AS n FROM job_cards WHERE production_order_id = '" + pos[0].id + "'").n, 0);
  const so = (await call("GET", "/so/a")).body;
  assert.ok(so.linkedPOs[0].jobCards.every((j) => j.status === "COMPLETED" && j.fromSpare === "Finished"), "the order screen says it too");
  assert.ok(so.linkedPOs[0].jobCards.every((j) => j.completedDate === out.jobCards[0].fromSpareOn));
});

t("an order for two takes one and produces one", async (db, call) => {
  await save(call, [BED]);
  order(db, "a", { qty: 2 });
  await confirm(call, "a");
  assert.deepEqual(all(db, "SELECT is_stock, status FROM production_orders WHERE sales_order_id = 'a' ORDER BY is_stock").map((p) => ({ ...p })), [
    { is_stock: 0, status: "PENDING" }, { is_stock: 1, status: "COMPLETED" },
  ]);
  assert.equal(one(db, "SELECT status FROM sales_orders WHERE id = 'a'").status, "IN_PRODUCTION");
});

t("any difference, a repair or a service order leaves the piece on the shelf", async (db, call) => {
  await save(call, [BED, SOFA]);
  const sofa = { code: "5531-1A(LHF)", cat: "SOFA", size: "28", label: '28"', gap: null, divan: null, leg: 4, special: "" };
  const cases = [
    { fabric: "BF-2" }, { gap: 14 }, { divan: 10 }, { leg: 4 }, { special: "" }, { special: "Front Drawer; Bottom Fully Cover" },
    { ...sofa, size: "24", label: '24"' }, { ...sofa, code: "5531-1A(RHF)" },
    { scope: JSON.stringify({ preset: "CUSTOM", depts: ["UPHOLSTERY", "PACKING"] }) },
  ];
  for (const [i, line] of cases.entries()) {
    order(db, `d${i}`, line);
    const r = await confirm(call, `d${i}`);
    assert.equal(r.status, 200, `${i} ${JSON.stringify(r.body).slice(0, 300)}`);
    assert.deepEqual(heldBy(db, `d${i}`), [], JSON.stringify(line));
  }
  order(db, "svc", {}, { service: true });
  await confirm(call, "svc");
  assert.deepEqual(heldBy(db, "svc"), []);
  order(db, "fit", sofa);
  await confirm(call, "fit");
  assert.equal(heldBy(db, "fit").length, 1);
});

t("other stock orders still need the tick, and dead stock is not in the tick list", async (db, call) => {
  await save(call, [BED]);
  const line = { id: "i-a", productCode: "1003-(K)", quantity: 1, fabricCode: "BF-1", gapInches: 12, divanHeightInches: 8, legHeightInches: 2, specialOrder: "Front Drawer" };
  assert.deepEqual(await loadStockMatches(db, [line]), []);
  db.raw.exec("DELETE FROM dead_stock_orders");
  assert.equal((await loadStockMatches(db, [line])).length, 1, "without the mark it is ordinary stock");
  order(db, "a");
  await confirm(call, "a");
  assert.deepEqual(heldBy(db, "a"), []);
});

t("two orders confirmed at the same moment: one gets the piece, the other saves nothing", async (db, call) => {
  await save(call, [BED]);
  order(db, "a"); order(db, "b");
  let second;
  db.beforeBatch = async () => { second = await confirm(call, "b"); };
  const first = await confirm(call, "a");
  assert.equal(second.status, 200, JSON.stringify(second.body).slice(0, 300));
  assert.equal(first.status, 409, JSON.stringify(first.body).slice(0, 300));
  assert.equal(heldBy(db, "b").length, 1);
  assert.equal(one(db, "SELECT status FROM sales_orders WHERE id = 'a'").status, "DRAFT");
  assert.equal((await confirm(call, "a")).status, 200, "trying again produces it instead");
});

t("a bed with a fully covered bottom is not a plain bed", async (db, call) => {
  await save(call, [{ ...BED, specials: ["Bottom Fully Cover"] }]);
  order(db, "plain", { special: "" });
  await confirm(call, "plain");
  assert.deepEqual(heldBy(db, "plain"), []);
  order(db, "same", { special: "bottom fully cover" });
  await confirm(call, "same");
  assert.equal(heldBy(db, "same").length, 1);
});

t("cancel puts it back once, and the next order gets it", async (db, call) => {
  await save(call, [BED]);
  order(db, "a"); order(db, "b");
  await confirm(call, "a");
  const cascade = await cascadeSOStatusToPOs(db, "a", "CANCELLED", "READY_TO_SHIP", "2026-12-24T00:00:00Z", { orgId: "hookka", actor: { id: "u1", name: "Office" } });
  await db.batch(cascade.statements);
  assert.equal((await call("GET", "/adj/fg-shelf")).body.data[0].qty, 1);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM job_cards WHERE status <> 'COMPLETED'").n, 0);
  await confirm(call, "b");
  assert.equal(heldBy(db, "b").length, 1);
});

t("out: only what is on the shelf; the piece, its boxes and its lot go together", async (db, call) => {
  await save(call, [{ ...BED, qty: 2 }]);
  order(db, "a");
  await confirm(call, "a");
  const { shelfKey } = (await call("GET", "/adj/fg-shelf")).body.data[0];
  const over = await save(call, [{ direction: "OUT", shelfKey, qty: 2, reason: "DAMAGED" }]);
  assert.equal(over.status, 400);
  assert.match(over.body.errors[0].message, /Only 1 /);
  const r = await save(call, [{ direction: "OUT", shelfKey, qty: 1, reason: "DAMAGED" }]);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.deepEqual((await call("GET", "/adj/fg-shelf")).body.data, []);
  assert.equal(heldBy(db, "a").length, 1, "the order keeps its piece");
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM fg_units").n, 3);
  assert.equal(one(db, "SELECT SUM(remaining_qty) AS n FROM fg_batches").n, 3);
  assert.equal((await save(call, [{ direction: "OUT", shelfKey, qty: 1, reason: "DAMAGED" }])).status, 400);
});

t("out and confirm at the same moment: the piece goes to one of them", async (db, call) => {
  await save(call, [BED]);
  const { shelfKey } = (await call("GET", "/adj/fg-shelf")).body.data[0];
  order(db, "a");
  db.beforeBatch = async () => { await confirm(call, "a"); };
  const r = await save(call, [{ direction: "OUT", shelfKey, qty: 1, reason: "DAMAGED" }]);
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(heldBy(db, "a").length, 1);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM fg_units").n, 3);
});

t("its steps cannot be changed, and replaying the completion posts nothing", async (db, call) => {
  await save(call, [BED]);
  const po = one(db, "SELECT id FROM production_orders").id;
  const card = one(db, "SELECT id FROM job_cards LIMIT 1").id;
  for (const change of [{ status: "WAITING", completedDate: "" }, { completedDate: "2026-12-24" }, { pic1Id: "w1" }]) {
    const r = await call("PATCH", `/po/${po}`, { jobCardId: card, ...change });
    assert.deepEqual([r.status, r.body.code], [409, "DEAD_STOCK"], JSON.stringify(r.body));
  }
  assert.equal((await call("POST", `/po/${po}/CANCELLED`, {})).status, 409);
  const before = JSON.stringify([all(db, "SELECT * FROM fg_batches"), all(db, "SELECT * FROM fg_units"), all(db, "SELECT * FROM production_orders")]);
  // Replaying the completion must change nothing (the snapshot compare below is the proof).
  await postProductionOrderCompletion(db, po);
  await recomputePoStatusAndProgress(db, po);
  assert.equal(JSON.stringify([all(db, "SELECT * FROM fg_batches"), all(db, "SELECT * FROM fg_units"), all(db, "SELECT * FROM production_orders")]), before);
});

test("the ready-to-deliver row carries the mark, others do not have the field", () => {
  const po = (id) => ({ id, poNo: id, status: "COMPLETED", itemCategory: "BEDFRAME", quantity: 1, salesOrderId: "s",
    jobCards: ["UPHOLSTERY", "PACKING"].map((departmentCode) => ({ departmentCode, status: "COMPLETED", completedDate: null })) });
  const { ready } = buildReadyPlanning({
    allPOs: [po("found"), po("made")], linkedPOIds: new Set(), deadStockPOIds: new Set(["found"]),
    soMap: new Map(), soRefMap: new Map(), poValMap: new Map(), soPriceByProduct: new Map(), productM3Map: new Map(),
  });
  assert.deepEqual(ready.map((r) => [r.id, r.fromDeadStock]), [["found", true], ["made", undefined]]);
});

t("WIP stock is untouched by a finished piece", async (db, call) => {
  await save(call, [BED, SOFA]);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM wip_items WHERE stock_qty <> 0").n, 0);
});

// --- on hand and stock take --------------------------------------------------
const shelfOf = async (call, kind) => (await call("GET", `/count/shelf?kind=${kind}`)).body.data;
const count = (call, kind, lines, requestId = crypto.randomUUID()) => call("POST", "/count/shelf", { requestId, kind, lines });
const spareLine = async (call, over = {}) => {
  const { models } = (await call("GET", "/adj/spare-options")).body.data;
  const m = models.find((x) => x.category === "BEDFRAME" && x.model === "1003");
  const o = (await call("GET", `/adj/spare-options?category=BEDFRAME&model=${m.model}`)).body.data;
  const part = o.parts.find((p) => p.wipType === "DIVAN");
  return { category: "BEDFRAME", model: "1003", partId: part.id, deptCode: "FRAMING", sizeCode: "K", divanHeightInches: 8, direction: "IN", qty: 4, reason: "FOUND", ...over };
};

t("finished stock counts each piece once and says how many are dead stock", async (db, call) => {
  await save(call, [{ ...BED, qty: 2 }]);
  const row = async () => (await call("GET", "/inv/fg-stock")).body.data.counts.find((c) => c.id === "p-1003-(K)");
  assert.deepEqual([(await row()).stockQty, (await row()).deadStockQty], [2, 2]);
  order(db, "a");
  await confirm(call, "a");
  assert.deepEqual([(await row()).stockQty, (await row()).deadStockQty], [2, 1], "the ordered piece is still in the building");
  const { shelfKey } = (await call("GET", "/adj/fg-shelf")).body.data[0];
  await save(call, [{ direction: "OUT", shelfKey, qty: 1, reason: "DAMAGED" }]);
  assert.deepEqual([(await row()).stockQty, (await row()).deadStockQty], [1, 0], "a piece taken off is not finished stock");
});

t("spare on hand names the piece the way the form does", async (db, call) => {
  const line = await spareLine(call);
  assert.equal((await call("POST", "/adj/wip-bulk", { requestId: "s1", lines: [line] })).status, 201);
  const [row] = (await call("GET", "/adj/spare-on-hand")).body.data;
  assert.deepEqual([row.model, row.partId, row.deptCode, row.sizeCode, row.divanHeightInches, row.qty], ["1003", line.partId, "FRAMING", "K", 8, 4]);
  db.raw.exec("DELETE FROM bom_templates");
  assert.equal((await call("GET", "/adj/spare-on-hand")).body.data[0].partId, null, "the part is gone from the BOM");
});

t("WIP count: more adds dead stock, fewer takes it off, pieces of an order are refused", async (db, call) => {
  await call("POST", "/adj/wip-bulk", { requestId: "s1", lines: [await spareLine(call)] });
  // The same piece made for an order: its Framing step is done.
  order(db, "a", { special: "", fabric: "BF-2" });
  db.raw.exec("UPDATE spare_wip SET auto_match = 0");
  await confirm(call, "a");
  const { wip_code: code } = one(db, "SELECT wip_code FROM spare_wip");
  db.raw.prepare("UPDATE job_cards SET status = 'COMPLETED', completed_date = '2026-12-24' WHERE wip_label = ?").run(code);
  db.raw.prepare("UPDATE wip_items SET stock_qty = stock_qty + 2 WHERE code = ?").run(code);
  const [row] = await shelfOf(call, "WIP");
  assert.deepEqual([row.code, row.dept, row.forOrdersQty, row.deadStockQty, row.systemQty, row.orders, row.step], [code, "FRAMING", 2, 4, 6, ["SO-a"], 2]);
  const at = (counted, systemQty = row.systemQty) => [{ id: row.id, counted, systemQty }];
  const stock = () => [one(db, "SELECT stock_qty AS n FROM wip_items WHERE code = ?", code).n, one(db, "SELECT SUM(qty) AS n FROM spare_wip").n];

  const over = await count(call, "WIP", at(1));
  assert.equal(over.status, 400);
  assert.match(over.body.errors[0].message, /5 fewer than the system, but only 4 are dead stock\. 1 belong to orders \(SO-a\)/);
  assert.deepEqual(stock(), [6, 4]);

  const down = await count(call, "WIP", at(3), "same");
  assert.deepEqual([down.status, down.body.data.adjusted, down.body.data.reopened], [200, 1, []], JSON.stringify(down.body));
  assert.deepEqual(stock(), [3, 1]);
  assert.equal((await count(call, "WIP", at(3), "same")).status, 200, "a retry is not a second count");
  assert.deepEqual(stock(), [3, 1]);
  const stale = await count(call, "WIP", at(8));
  assert.equal(stale.status, 409);
  assert.match(stale.body.errors[0].message, /now says 3, not 6/);
  await count(call, "WIP", at(8, 3));
  assert.deepEqual(stock(), [8, 6]);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM spare_wip_moves WHERE source_type = 'STOCK_TAKE'").n, 2);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM job_cards WHERE status = 'COMPLETED'").n, 1, "no step was touched");
});

t("finished goods count: only dead stock moves, an order's piece is refused, one bad line stops all", async (db, call) => {
  await save(call, [{ ...BED, qty: 2 }, SOFA]);
  order(db, "a");
  await confirm(call, "a");
  const rows = await shelfOf(call, "FG");
  const bed = rows.find((r) => r.code === "1003-(K)"), sofa = rows.find((r) => r.code === "5531-1A(LHF)");
  assert.deepEqual([bed.forOrdersQty, bed.deadStockQty, bed.systemQty, bed.orders], [1, 1, 2, ["SO-a"]]);
  const refused = await count(call, "FG", [{ id: sofa.id, counted: 3, systemQty: 1 }, { id: bed.id, counted: 0, systemQty: 2 }]);
  assert.equal(refused.status, 400);
  assert.deepEqual(refused.body.errors.map((e) => e.id), [bed.id]);
  assert.match(refused.body.errors[0].message, /cannot be taken off by a count/);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM production_orders").n, 3, "nothing was saved");
  const ok = await count(call, "FG", [{ id: sofa.id, counted: 3, systemQty: 1 }, { id: bed.id, counted: 1, systemQty: 2 }]);
  assert.deepEqual([ok.status, ok.body.data?.adjusted], [200, 2], JSON.stringify(ok.body));
  const now = await shelfOf(call, "FG");
  assert.deepEqual(now.map((r) => [r.code, r.forOrdersQty, r.deadStockQty]), [["1003-(K)", 1, 0], ["5531-1A(LHF)", 0, 3]]);
  assert.equal((await count(call, "FG", now.map((r) => ({ id: r.id, counted: r.systemQty, systemQty: r.systemQty })))).body.data.adjusted, 0);
});

t("a finished piece is no source and no cost on the WIP list", async (db, call) => {
  await call("POST", "/adj/wip-bulk", { requestId: "s1", lines: [await spareLine(call)] });
  await save(call, [BED]);
  const [row] = (await call("GET", "/wip")).body.data;
  assert.deepEqual([row.totalQty, row.sources, row.estTotalValueSen], [4, [], 0]);
});

// --- P&L: a found piece was not made here ------------------------------------
t("entering and using a found piece moves no P&L figure", async (db, call) => {
  // One order finished in November, one half made: the figures to protect.
  for (const [id, status, date] of [["done", "COMPLETED", "2026-11-20"], ["half", "IN_PROGRESS", null]]) {
    order(db, id);
    db.raw.prepare("INSERT INTO production_orders (id, po_no, sales_order_id, line_no, product_id, product_code, product_name, item_category, quantity, status, completed_date) VALUES (?, ?, ?, 1, 'p-1003-(K)', '1003-(K)', 'Bed', 'BEDFRAME', 1, ?, ?)").run(`po-${id}`, id, id, status, date);
    for (const [k, dept] of ["FRAMING", "UPHOLSTERY"].entries()) {
      const done = id === "done" || k === 0;
      db.raw.prepare("INSERT INTO job_cards (id, production_order_id, department_code, status, completed_date, production_time_minutes) VALUES (?, ?, ?, ?, ?, 10)").run(`jc-${id}-${k}`, `po-${id}`, dept, done ? "COMPLETED" : "WAITING", done ? "2026-11-20" : null);
    }
  }
  db.raw.exec("INSERT INTO fg_batches (id, product_id, production_order_id, completed_date, original_qty, remaining_qty, unit_cost_sen) VALUES ('b1', 'p-1003-(K)', 'po-done', '2026-11-20', 3, 3, 5000)");
  const figures = async () => {
    const p = await loadPreparedProduction(db, null);
    const completed = completedPriceSen(p, "2026-01-01", "2027-12-31");
    return {
      atMonthEnd: productionStockAt(p, "2026-11-30"), later: productionStockAt(p, "2027-12-31"), completed,
      ratio: costRatio({ prevMaterialsSen: 40000, prevCompletedSen: completed, prevLabourSen: 9000, labourSen: 9000, completedSen: completed }),
      unitsMade: one(db, "SELECT SUM(original_qty) AS n FROM fg_batches").n,
      lotValue: one(db, "SELECT SUM(remaining_qty * unit_cost_sen) AS n FROM fg_batches").n,
      cardsDone: one(db, "SELECT COUNT(*) AS n FROM job_cards WHERE completed_date IS NOT NULL").n,
    };
  };
  const before = await figures();
  assert.deepEqual([before.later.fgPriceSen, before.later.wipPriceSen, before.completed, before.unitsMade], [100000, 50000, 100000, 3], "the test really has figures");

  assert.equal((await save(call, [{ ...BED, qty: 2 }, SOFA])).status, 201);
  assert.deepEqual(await figures(), before, "after entering");

  order(db, "a");
  await confirm(call, "a");
  const held = heldBy(db, "a");
  assert.equal(held.length, 1);
  assert.deepEqual(await figures(), before, "after an order used one");

  // Every path that re-derives an order must leave it without a date.
  await recomputePoStatusAndProgress(db, held[0]);
  await postProductionOrderCompletion(db, held[0]);
  assert.equal(one(db, "SELECT completed_date AS d FROM production_orders WHERE id = ?", held[0]).d, null);
  assert.deepEqual(await figures(), before, "after a recompute");

  const { shelfKey } = (await call("GET", "/adj/fg-shelf")).body.data.find((r) => r.productCode === "1003-(K)");
  assert.equal((await save(call, [{ direction: "OUT", shelfKey, qty: 1, reason: "DAMAGED" }])).status, 201);
  assert.deepEqual(await figures(), before, "after taking one off");
});

t("a sofa without a seat size: No seat size fits an order saved with none and one saved with DEFAULT", async (db, call) => {
  const plain = { code: SOFA.productCode, cat: "SOFA", gap: null, divan: null, leg: 4, special: null };
  const none = { ...SOFA, seatSize: "DEFAULT", qty: 2 };
  assert.equal((await save(call, [{ ...none, seatSize: undefined }])).status, 400, "it has to be picked");
  assert.equal((await save(call, [none])).status, 201);
  assert.deepEqual(all(db, "SELECT DISTINCT size_code, size_label FROM production_orders WHERE is_stock = 1").map((r) => [r.size_code, r.size_label]), [["", ""]]);
  order(db, "s28", { ...plain, size: "28", label: '28"' });
  await confirm(call, "s28");
  assert.equal(heldBy(db, "s28").length, 0, "a 28 inch order is another sofa");
  for (const [id, size] of [["blank", ""], ["named", "DEFAULT"]]) {
    order(db, id, { ...plain, size, label: size });
    assert.equal((await confirm(call, id)).status, 200);
    assert.equal(heldBy(db, id).length, 1, id);
  }
});

// Two lines of one bed, size and fabric at two prices; the piece on the shelf fits one of them.
const twoPrices = (db, id, { first, second, qty = 1, firstPrice = 120000, secondPrice = 100000 }) => {
  order(db, id, { special: first, qty });
  db.raw.prepare("UPDATE sales_order_items SET unit_price_sen = ? WHERE sales_order_id = ?").run(firstPrice, id);
  db.raw.prepare("INSERT INTO sales_order_items (id, sales_order_id, line_no, product_id, product_code, product_name, item_category, size_code, size_label, fabric_code, quantity, gap_inches, divan_height_inches, leg_height_inches, special_order, unit_price_sen) VALUES (?,?,2,'p-1003-(K)','1003-(K)','1003-(K)','BEDFRAME','K','6FT','BF-1',1,12,8,2,?,?)")
    .run(`i2-${id}`, id, second, secondPrice);
};
/** What each live piece of the order is billed at; the piece from stock is named. */
const billed = async (db, id) => {
  const idx = await loadSoLinePriceIndex(db, "hookka");
  return all(db, "SELECT id, is_stock FROM production_orders WHERE sales_order_id = ? AND status <> 'CANCELLED'", id)
    .map((p) => `${p.is_stock ? "stock" : "made"} ${priceForItem(idx, p.id, id, "1003-(K)")}`).sort();
};
const DRAWER = "Front Drawer";

t("two lines at two prices, one filled from the shelf: every piece has the price of its own line", async (db, call) => {
  await save(call, [{ ...BED, qty: 3 }]);
  twoPrices(db, "a", { first: DRAWER, second: "" });
  twoPrices(db, "b", { first: "", second: DRAWER, firstPrice: 100000, secondPrice: 120000 });
  await confirm(call, "a");
  await confirm(call, "b");
  assert.deepEqual(await billed(db, "a"), ["made 100000", "stock 120000"]);
  assert.deepEqual(await billed(db, "b"), ["made 100000", "stock 120000"]);
  // Line 1 is for two: one from the shelf, one made.
  twoPrices(db, "c", { first: DRAWER, second: "", qty: 2 });
  await confirm(call, "c");
  assert.deepEqual(await billed(db, "c"), ["made 100000", "made 120000", "stock 120000"]);
});

t("the piece comes after the order was opened: still the price of the line it fills", async (db, call) => {
  twoPrices(db, "a", { first: "", second: DRAWER, qty: 2, firstPrice: 100000, secondPrice: 120000 });
  await confirm(call, "a");
  assert.deepEqual(await billed(db, "a"), ["made 100000", "made 100000", "made 120000"]);
  assert.equal((await save(call, [BED])).body.given.length, 1);
  assert.deepEqual(await billed(db, "a"), ["made 100000", "made 100000", "stock 120000"]);
});

t("given by hand to a named line: the price of that line", async (db, call) => {
  order(db, "a", { special: "" });
  await confirm(call, "a");
  db.raw.exec("INSERT INTO sales_order_items (id, sales_order_id, line_no, product_id, product_code, product_name, item_category, size_code, size_label, fabric_code, quantity, gap_inches, divan_height_inches, leg_height_inches, special_order, unit_price_sen) VALUES ('i2','a',2,'p-1003-(K)','1003-(K)','1003-(K)','BEDFRAME','K','6FT','BF-1',1,12,8,2,'Front Drawer',120000)");
  db.raw.exec("UPDATE sales_orders SET status = 'ON_HOLD' WHERE id = 'a'"); // so the shelf is not offered to it
  await save(call, [BED]);
  const r = await call("POST", "/alloc", { productCode: "1003-(K)", salesOrderId: "a", soItemId: "i2", quantity: 1 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(await billed(db, "a"), ["made 100000", "stock 120000"]);
});

t("a piece given before its line was written down: the order is priced as it was", async (db, call) => {
  await save(call, [BED]);
  twoPrices(db, "a", { first: DRAWER, second: "" });
  await confirm(call, "a");
  db.raw.exec("UPDATE production_orders SET stock_line_no = NULL");
  assert.deepEqual(await billed(db, "a"), ["made 120000", "stock 120000"]);
});

t("an open order from before the line was written on its production orders: still the price of the line it fills", async (db, call) => {
  twoPrices(db, "a", { first: "", second: DRAWER, qty: 2, firstPrice: 100000, secondPrice: 120000 });
  await confirm(call, "a");
  db.raw.exec("UPDATE production_orders SET source_line_no = NULL");
  assert.equal((await save(call, [BED])).body.given.length, 1);
  assert.deepEqual(await billed(db, "a"), ["made 100000", "made 100000", "stock 120000"]);
});

t("the piece from stock is not on this delivery: the invoice still gives the made piece its own price", async (db, call) => {
  await save(call, [BED]);
  twoPrices(db, "a", { first: DRAWER, second: "" });
  await confirm(call, "a");
  const made = one(db, "SELECT id FROM production_orders WHERE sales_order_id = 'a' AND COALESCE(CAST(is_stock AS INTEGER), 0) <> 1").id;
  db.raw.prepare("INSERT INTO delivery_order_items (delivery_order_id, production_order_id) VALUES ('do-a', ?)").run(made);
  const only = await loadSoLinePriceIndex(db, "hookka", { doId: "do-a", soId: "a" });
  assert.equal(priceForItem(only, made, "a", "1003-(K)"), 100000);
  assert.equal(priceForItem(await loadSoLinePriceIndex(db, "hookka"), made, "a", "1003-(K)"), 100000);
});

t("the piece goes back to the shelf: the line it was given to goes with it", async (db, call) => {
  await save(call, [BED]);
  twoPrices(db, "a", { first: "", second: DRAWER });
  await confirm(call, "a");
  const line = () => one(db, "SELECT stock_line_no AS n FROM production_orders WHERE is_stock = 1").n;
  assert.equal(line(), 2);
  const cascade = await cascadeSOStatusToPOs(db, "a", "CANCELLED", "IN_PRODUCTION", "2026-12-29T00:00:00Z", { orgId: "hookka", actor: { id: "u1", name: "Office" } });
  await db.batch(cascade.statements);
  assert.equal(line(), null);
});
