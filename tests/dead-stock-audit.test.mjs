// The 2026-12-24 audit of dead stock: one test per finding, through the real
// endpoints (see _dead-stock-app.mjs). BUG-2026-12-24-870 to 881.
import assert from "node:assert/strict";
import { all, BED, confirm, heldBy, one, order, save, SOFA, t } from "./_dead-stock-app.mjs";
import { loadPreparedProduction } from "../src/api/lib/production-stock.ts";
import { productionStockAt } from "../src/lib/production-stock.ts";

const statusOf = (db, id) => one(db, "SELECT status FROM sales_orders WHERE id = ?", id).status;
const live = (db, id) => all(db, "SELECT id, status, is_stock, quantity FROM production_orders WHERE sales_order_id = ? AND status <> 'CANCELLED' ORDER BY id", id);
const made = (db, id) => live(db, id).filter((p) => !p.is_stock);
const put = (call, id, body) => call("PUT", `/so/${id}`, body);
const release = (call, id, quantity = 1, productCode = "1003-(K)") => call("POST", "/alloc/release", { productCode, salesOrderId: id, quantity });
const shelfQty = async (call) => (await call("GET", "/adj/fg-shelf")).body.data.reduce((s, r) => s + r.qty, 0);
const onDelivery = (db, poId, status = "DRAFT") => {
  db.raw.prepare("INSERT INTO delivery_orders (id, do_no, status) VALUES ('do1', 'DO-2612-001', ?)").run(status);
  db.raw.prepare("INSERT INTO delivery_order_items (production_order_id, delivery_order_id) VALUES (?, 'do1')").run(poId);
};
const ok = (r, status = 200) => assert.equal(r.status, status, JSON.stringify(r.body).slice(0, 500));

/** WIP dead stock of the 1003 K divan, the way the form sends it. */
async function wip(call, over = {}) {
  const o = (await call("GET", "/adj/spare-options?category=BEDFRAME&model=1003")).body.data;
  const part = o.parts.find((p) => p.wipType === "DIVAN");
  const line = { category: "BEDFRAME", model: "1003", partId: part.id, deptCode: "FRAMING", sizeCode: "K", divanHeightInches: 8, direction: "IN", qty: 2, reason: "FOUND", ...over };
  ok(await call("POST", "/adj/wip-bulk", { requestId: crypto.randomUUID(), lines: [line] }), 201);
}
const divanCards = (db, id) => all(db, "SELECT jc.* FROM job_cards jc JOIN production_orders po ON po.id = jc.production_order_id WHERE po.sales_order_id = ? AND jc.wip_type = 'DIVAN'", id);
const finish = (db, id) => db.raw.prepare("UPDATE job_cards SET status = 'COMPLETED', completed_date = '2026-12-24' WHERE id = ?").run(id);

// 1 ---------------------------------------------------------------------------
t("P&L: steps filled from dead stock add no WIP value; really made ones add their own share", async (db, call) => {
  const wipValue = async () => productionStockAt(await loadPreparedProduction(db, null), "2027-12-31").wipPriceSen;
  await wip(call);
  order(db, "a", { special: "" });
  ok(await confirm(call, "a"));
  assert.equal(all(db, "SELECT * FROM spare_wip_use_cards WHERE active = 1").length > 0, true, "the piece was used");
  assert.equal(await wipValue(), 0);
  const webbing = divanCards(db, "a").find((c) => c.department_code === "WEBBING");
  finish(db, webbing.id);
  const afterOne = await wipValue();
  const minutes = all(db, "SELECT production_time_minutes AS m FROM job_cards").reduce((s, c) => s + c.m, 0);
  assert.equal(Math.round(afterOne), Math.round((100000 * webbing.production_time_minutes) / minutes), "only the step that was made");
});

// 2 ---------------------------------------------------------------------------
t("cancel is refused with the delivery order number while a stock piece is on it", async (db, call) => {
  await save(call, [BED]);
  order(db, "a", { qty: 2 });
  ok(await confirm(call, "a"));
  onDelivery(db, heldBy(db, "a")[0]);
  const r = await put(call, "a", { status: "CANCELLED" });
  ok(r, 409);
  assert.match(r.body.error, /DO-2612-001/);
  assert.equal(heldBy(db, "a").length, 1);
  assert.equal(await shelfQty(call), 0);
  db.raw.exec("UPDATE delivery_orders SET status = 'CANCELLED'");
  ok(await put(call, "a", { status: "CANCELLED" }));
  assert.equal(await shelfQty(call), 1);
});

// 3 ---------------------------------------------------------------------------
t("release puts the released quantity into production and the order back to IN_PRODUCTION", async (db, call) => {
  await save(call, [{ ...BED, qty: 2 }]);
  order(db, "a", { qty: 2 });
  ok(await confirm(call, "a"));
  assert.equal(statusOf(db, "a"), "READY_TO_SHIP");
  const homes = new Map(all(db, "SELECT id, stock_origin_so_id AS o FROM production_orders").map((p) => [p.id, p.o]));
  const r = await release(call, "a");
  ok(r);
  assert.equal(r.body.produced.length, 1);
  assert.equal(statusOf(db, "a"), "IN_PRODUCTION");
  assert.deepEqual([heldBy(db, "a").length, made(db, "a").length], [1, 1]);
  assert.ok(all(db, "SELECT id FROM job_cards WHERE production_order_id = ?", made(db, "a")[0].id).length > 5);
  const history = one(db, "SELECT * FROM so_status_changes WHERE from_status = 'READY_TO_SHIP'");
  assert.deepEqual([history.to_status, history.changed_by], ["IN_PRODUCTION", "Office"]);
  ok(await release(call, "a"));
  assert.equal(new Set(made(db, "a").map((p) => p.id)).size, 2, "the second one gets its own number");
  for (const p of all(db, "SELECT id, sales_order_id AS o, company_so_id AS no FROM production_orders WHERE is_stock = 1")) {
    assert.equal(p.o, homes.get(p.id));
    assert.equal(p.no, one(db, "SELECT company_so_id AS no FROM sales_orders WHERE id = ?", p.o).no, "each piece carries its own stock order's number");
  }
});

t("release of a sofa module gives the new one its own Fab Cut card", async (db, call) => {
  await save(call, [SOFA]);
  order(db, "a", { code: "5531-1A(LHF)", cat: "SOFA", size: "", label: "28", gap: null, divan: null, leg: 4, special: "" });
  db.raw.exec("INSERT INTO sales_order_items (id, sales_order_id, line_no, product_id, product_code, product_name, item_category, size_code, size_label, fabric_code, quantity, leg_height_inches, special_order, unit_price_sen) VALUES ('i-a2','a',2,'p-5531-1A(RHF)','5531-1A(RHF)','5531-1A(RHF)','SOFA','','28','BF-1',1,4,'',100000)");
  ok(await confirm(call, "a"));
  assert.deepEqual([heldBy(db, "a").length, made(db, "a").length], [1, 1]);
  ok(await release(call, "a", 1, "5531-1A(LHF)"));
  const cuts = all(db, "SELECT jc.id, jc.wip_key, jc.production_order_id AS po FROM job_cards jc JOIN production_orders po ON po.id = jc.production_order_id WHERE po.sales_order_id = 'a' AND jc.department_code = 'FAB_CUT'");
  assert.equal(cuts.length, 2);
  assert.equal(new Set(cuts.map((c) => c.wip_key)).size, 2);
  assert.equal(new Set(cuts.map((c) => c.po)).size, 2);
});

t("release of a piece given on top of the order's own production builds nothing", async (db, call) => {
  order(db, "a");
  ok(await confirm(call, "a"));
  // Fabric Cutting is sent, so entering the piece does not give it to this order.
  db.raw.exec("UPDATE job_cards SET distributed_at = '2026-12-20' WHERE department_code = 'FAB_CUT'");
  await save(call, [BED]);
  ok(await call("POST", "/alloc", { productCode: "1003-(K)", salesOrderId: "a", soItemId: "i-a", quantity: 1 }));
  ok(await release(call, "a"));
  assert.equal(live(db, "a").length, 1);
});

// 4 ---------------------------------------------------------------------------
t("undo cancel takes a finished piece again, and makes what is missing", async (db, call) => {
  await save(call, [{ ...BED, qty: 2 }]);
  order(db, "a", { qty: 3 });
  ok(await confirm(call, "a"));
  assert.deepEqual([heldBy(db, "a").length, made(db, "a").length], [2, 1]);
  ok(await put(call, "a", { status: "CANCELLED" }));
  order(db, "b");
  ok(await confirm(call, "b"));
  ok(await put(call, "a", { status: "IN_PRODUCTION" }));
  assert.deepEqual([heldBy(db, "a").length, made(db, "a").length], [1, 2], "one piece went to another order, so one more is made");
  assert.equal(live(db, "a").reduce((s, p) => s + p.quantity, 0), 3);
  assert.equal(statusOf(db, "a"), "IN_PRODUCTION");
});

t("undo cancel of an order filled wholly from dead stock: ready again, or made again", async (db, call) => {
  await save(call, [BED]);
  order(db, "a");
  ok(await confirm(call, "a"));
  ok(await put(call, "a", { status: "CANCELLED" }));
  assert.equal(await shelfQty(call), 1);
  ok(await put(call, "a", { status: "READY_TO_SHIP" }));
  assert.deepEqual([statusOf(db, "a"), heldBy(db, "a").length], ["READY_TO_SHIP", 1]);
  ok(await put(call, "a", { status: "CANCELLED" }));
  order(db, "b");
  ok(await confirm(call, "b"));
  const r = await put(call, "a", { status: "READY_TO_SHIP" });
  ok(r);
  assert.deepEqual([statusOf(db, "a"), made(db, "a").length], ["IN_PRODUCTION", 1]);
  assert.equal(all(db, "SELECT to_status AS s FROM so_status_changes WHERE so_id = 'a'").at(-1).s, "IN_PRODUCTION");
});

t("undo cancel does not remake a production order that was cancelled on its own", async (db, call) => {
  await save(call, [BED]);
  order(db, "a", { qty: 3 });
  ok(await confirm(call, "a"));
  db.raw.prepare("UPDATE production_orders SET status = 'CANCELLED' WHERE id = ?").run(made(db, "a")[0].id);
  ok(await put(call, "a", { status: "CANCELLED" }));
  ok(await put(call, "a", { status: "IN_PRODUCTION" }));
  assert.deepEqual([heldBy(db, "a").length, made(db, "a").length], [1, 1]);
});

// 5 ---------------------------------------------------------------------------
t("a ready order can be cancelled or held only when it is all dead stock and on no delivery order", async (db, call) => {
  const canStop = async (id) => (await call("GET", `/so/${id}/edit-eligibility`)).body.canStop;
  await save(call, [BED]);
  order(db, "a");
  ok(await confirm(call, "a"));
  assert.equal(await canStop("a"), true);
  onDelivery(db, heldBy(db, "a")[0]);
  assert.equal(await canStop("a"), false);
  ok(await put(call, "a", { status: "CANCELLED" }), 409);
  db.raw.exec("DELETE FROM delivery_order_items");
  ok(await put(call, "a", { status: "ON_HOLD", holdReason: "wait" }));
  ok(await put(call, "a", { status: "READY_TO_SHIP" }));
  ok(await put(call, "a", { status: "CANCELLED" }));
  assert.equal(await shelfQty(call), 1);
  // An ordinary finished order stays as it was.
  order(db, "b", { fabric: "BF-2" });
  ok(await confirm(call, "b"));
  db.raw.exec("UPDATE production_orders SET status = 'COMPLETED' WHERE sales_order_id = 'b'; UPDATE sales_orders SET status = 'READY_TO_SHIP' WHERE id = 'b'");
  assert.equal(await canStop("b"), false);
  ok(await put(call, "b", { status: "CANCELLED" }), 400);
});

// 6 ---------------------------------------------------------------------------
const shelf = async (call, kind) => (await call("GET", `/count/shelf?kind=${kind}`)).body.data;
const count = (call, kind, lines) => call("POST", "/count/shelf", { requestId: crypto.randomUUID(), kind, lines });

t("counting extra pieces keeps what they are: special and matching", async (db, call) => {
  await wip(call, { specials: ["Front Drawer"] });
  const [row] = await shelf(call, "WIP");
  const r = await count(call, "WIP", [{ id: row.id, counted: 4, systemQty: 2 }]);
  ok(r);
  assert.deepEqual(r.body.data.notes, []);
  const rows = all(db, "SELECT special, auto_match, qty FROM spare_wip").map((x) => ({ ...x }));
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].auto_match, rows[0].qty], [1, 4]);
  assert.match(rows[0].special, /FRONT DRAWER/i);
});

t("one code with different specials is counted on one line per special", async (db, call) => {
  await wip(call, { specials: ["Front Drawer"] });
  await wip(call, { qty: 3 });
  const rows = await shelf(call, "WIP");
  assert.deepEqual(rows.map((r) => [r.systemQty, /front drawer/i.test(r.name)]).sort(), [[2, true], [3, false]]);
  assert.equal(new Set(rows.map((r) => r.id)).size, 2);
  assert.equal(new Set(rows.map((r) => r.code)).size, 1);
  const drawer = rows.find((r) => r.systemQty === 2);
  const plain = rows.find((r) => r.systemQty === 3);
  ok(await count(call, "WIP", [{ id: drawer.id, counted: 5, systemQty: 2 }, { id: plain.id, counted: 1, systemQty: 3 }]));
  assert.deepEqual(all(db, "SELECT special, qty FROM spare_wip ORDER BY qty").map((s) => [s.special !== "", s.qty]), [[false, 1], [true, 5]]);
  assert.equal(one(db, "SELECT SUM(stock_qty) AS n FROM wip_items").n, 6);
});

t("extras no order can ever use are said so", async (db, call) => {
  await wip(call, { deptCode: "UPHOLSTERY", fabricCode: "BF-1" });
  const [row] = await shelf(call, "WIP");
  const r = await count(call, "WIP", [{ id: row.id, counted: 3, systemQty: row.systemQty }]);
  ok(r);
  assert.equal(r.body.data.notes.length, 1);
  assert.match(r.body.data.notes[0], /1 extra went into dead stock, but no order will be given them automatically/);
});

// 7, 8 ------------------------------------------------------------------------
t("changing a dead stock step that is refused gives nothing back", async (db, call) => {
  await wip(call);
  order(db, "a", { special: "" });
  ok(await confirm(call, "a"));
  const po = made(db, "a")[0].id;
  const active = () => all(db, "SELECT * FROM spare_wip_use_cards WHERE active = 1").length;
  const framing = divanCards(db, "a").find((c) => c.department_code === "FRAMING");
  const before = active();
  // Its first step is open again once the piece is back, so Framing may not start.
  const r = await call("PATCH", `/po/${po}`, { jobCardId: framing.id, status: "IN_PROGRESS" });
  ok(r, 409);
  assert.equal(r.body.code, "UPSTREAM_INCOMPLETE");
  assert.equal(active(), before, "the piece is still used");
  assert.equal(one(db, "SELECT COALESCE(SUM(qty),0) AS n FROM spare_wip").n, 0);
  const first = divanCards(db, "a").find((c) => c.department_code === "WOOD_CUT");
  ok(await call("PATCH", `/po/${po}`, { jobCardId: first.id, status: "IN_PROGRESS" }));
  assert.equal(active(), 0);
  assert.deepEqual(["WOOD_CUT", "FRAMING"].map((d) => divanCards(db, "a").find((c) => c.department_code === d).status), ["IN_PROGRESS", "WAITING"]);
});

t("a dead stock step cannot be undone under a later step that used the piece", async (db, call) => {
  await wip(call);
  order(db, "a", { special: "" });
  ok(await confirm(call, "a"));
  const po = made(db, "a")[0].id;
  const card = (d) => divanCards(db, "a").find((c) => c.department_code === d);
  finish(db, card("WEBBING").id);
  const undo = () => call("PATCH", `/po/${po}`, { jobCardId: card("FRAMING").id, status: "WAITING", completedDate: "" });
  const r = await undo();
  ok(r, 409);
  assert.equal(r.body.code, "UNDO_LATER_STEP_FIRST");
  assert.match(r.body.error, /Undo the later step/);
  assert.equal(card("FRAMING").status, "COMPLETED");
  db.raw.prepare("UPDATE job_cards SET status = 'WAITING', completed_date = NULL WHERE id = ?").run(card("WEBBING").id);
  ok(await undo());
  assert.equal(one(db, "SELECT SUM(qty) AS n FROM spare_wip").n, 2, "the piece is back");
});

// 9 ---------------------------------------------------------------------------
const lines = (qty, over = {}) => [{ id: "i-a", productId: "p-1003-(K)", productCode: "1003-(K)", productName: "1003-(K)", itemCategory: "BEDFRAME", sizeCode: "K", sizeLabel: "6FT", fabricCode: "BF-1", quantity: qty, gapInches: 12, divanHeightInches: 8, legHeightInches: 2, specialOrder: "Front Drawer", basePriceSen: 100000, ...over }];

t("an order holding dead stock can be edited: pieces go back and are matched again", async (db, call) => {
  await save(call, [BED]);
  order(db, "a", { qty: 2 });
  ok(await confirm(call, "a"));
  const piece = heldBy(db, "a")[0];
  assert.equal((await call("GET", "/so/a/edit-eligibility")).body.editable, true);
  assert.equal((await call("GET", "/so/a")).body.lockReason, null);
  ok(await put(call, "a", { items: lines(3) }));
  assert.deepEqual([heldBy(db, "a"), made(db, "a").length], [[piece], 2]);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM fg_units WHERE po_id = ?", piece).n, 3, "its boxes are untouched");
  ok(await put(call, "a", { items: lines(3, { fabricCode: "BF-2" }) }));
  assert.deepEqual([heldBy(db, "a").length, made(db, "a").length, await shelfQty(call)], [0, 3, 1], "another fabric: the piece is back on the shelf");
  ok(await put(call, "a", { items: lines(1) }));
  assert.deepEqual([heldBy(db, "a"), made(db, "a").length, statusOf(db, "a")], [[piece], 0, "READY_TO_SHIP"]);
});

t("an edit that loses the piece to another order looks again instead of failing", async (db, call) => {
  order(db, "a"); order(db, "b");
  ok(await confirm(call, "a"));
  // Fabric Cutting is sent, so entering the piece does not give it to this order.
  db.raw.exec("UPDATE job_cards SET distributed_at = '2026-12-20' WHERE department_code = 'FAB_CUT'");
  await save(call, [BED]);
  // The first batch saves the items; b takes the piece just before the second.
  db.beforeBatch = () => { db.beforeBatch = () => confirm(call, "b"); };
  ok(await put(call, "a", { items: lines(2) }));
  assert.equal(heldBy(db, "b").length, 1);
  assert.deepEqual([heldBy(db, "a").length, made(db, "a").length], [0, 2]);
});

t("an order whose dead stock is on a delivery order stays locked, with the number", async (db, call) => {
  await save(call, [BED]);
  order(db, "a", { qty: 2 });
  ok(await confirm(call, "a"));
  onDelivery(db, heldBy(db, "a")[0]);
  const r = await put(call, "a", { items: lines(3) });
  ok(r, 403);
  assert.match(JSON.stringify(r.body), /DO-2612-001/);
});

// 10 --------------------------------------------------------------------------
t("a finished product without Upholstery tallies between Inventory and Stock Take", async (db, call) => {
  ok(await save(call, [{ direction: "IN", productCode: "5543-LONG PILLOW", fabricCode: "BF-1", qty: 2, reason: "FOUND" }]), 201);
  const inv = async () => (await call("GET", "/inv/fg-stock")).body.data.counts.find((c) => c.id === "p-5543-LONG PILLOW")?.stockQty ?? 0;
  const take = async () => (await shelf(call, "FG")).filter((r) => r.code.startsWith("5543-LONG")).reduce((s, r) => s + r.systemQty, 0);
  assert.deepEqual([await inv(), await take()], [2, 2]);
  order(db, "a", { code: "5543-LONG PILLOW", cat: "BEDFRAME", size: "", label: "", gap: null, divan: null, leg: null, special: "" });
  ok(await confirm(call, "a"));
  assert.equal(heldBy(db, "a").length, 1);
  assert.deepEqual([await inv(), await take()], [2, 2], "the ordered one is still in the building");
});

// 11 --------------------------------------------------------------------------
t("a finished sofa without a seat size can be counted up and down", async (db, call) => {
  ok(await save(call, [{ ...SOFA, seatSize: "DEFAULT", qty: 1 }]), 201);
  const onShelf = async () => (await shelf(call, "FG")).find((r) => r.code.startsWith("5531-1A(LHF)")) ?? { systemQty: 0 };
  const row = await onShelf();
  ok(await count(call, "FG", [{ id: row.id, counted: 3, systemQty: 1 }]));
  assert.equal((await onShelf()).systemQty, 3);
  ok(await count(call, "FG", [{ id: row.id, counted: 1, systemQty: 3 }]));
  assert.equal((await onShelf()).systemQty, 1);
});

// 12 --------------------------------------------------------------------------
t("setting the status to CONFIRMED matches finished dead stock like Confirm does", async (db, call) => {
  await save(call, [BED]);
  order(db, "a", { qty: 2 });
  ok(await put(call, "a", { status: "CONFIRMED" }));
  assert.deepEqual([heldBy(db, "a").length, made(db, "a").length], [1, 1]);
  // Fabric Cutting is sent, so entering the piece does not give it to this order.
  db.raw.exec("UPDATE job_cards SET distributed_at = '2026-12-20' WHERE department_code = 'FAB_CUT'");
  await save(call, [BED]);
  order(db, "b");
  ok(await put(call, "b", { status: "CONFIRMED" }));
  assert.deepEqual([heldBy(db, "b").length, made(db, "b").length, statusOf(db, "b")], [1, 0, "READY_TO_SHIP"]);
  order(db, "s", {}, { service: true });
  await save(call, [BED]);
  ok(await put(call, "s", { status: "CONFIRMED" }));
  assert.equal(heldBy(db, "s").length, 0, "a service order never takes one");
});

// 13 --------------------------------------------------------------------------
t("reads right after a write are never the cached ones (C29)", async (db, call) => {
  db.readCache = new Map();
  const inventoryQty = async () => (await call("GET", "/inv/fg-stock")).body.data.counts.find((c) => c.id === "p-1003-(K)")?.stockQty ?? 0;
  const seen = async () => [await shelfQty(call), await inventoryQty(), (await shelf(call, "FG")).reduce((s, r) => s + r.systemQty, 0)];
  assert.deepEqual(await seen(), [0, 0, 0]);
  ok(await save(call, [{ ...BED, qty: 2 }]), 201);
  assert.deepEqual(await seen(), [2, 2, 2]);
  order(db, "a"); order(db, "b"); order(db, "x");
  ok(await confirm(call, "a"));
  assert.equal(await shelfQty(call), 1);
  ok(await confirm(call, "b"));
  assert.deepEqual([heldBy(db, "a").length, heldBy(db, "b").length], [1, 1]);
  ok(await confirm(call, "x"));
  assert.deepEqual([heldBy(db, "x").length, made(db, "x").length], [0, 1], "both are taken");
  ok(await release(call, "a"));
  assert.deepEqual([heldBy(db, "a").length, made(db, "a").length, await shelfQty(call)], [0, 1, 1]);

  ok(await put(call, "b", { status: "CANCELLED" }));
  assert.equal(await shelfQty(call), 2);
  ok(await put(call, "b", { status: "READY_TO_SHIP" }));
  assert.deepEqual([heldBy(db, "b").length, statusOf(db, "b"), await shelfQty(call)], [1, "READY_TO_SHIP", 1]);
  ok(await release(call, "b"));
  assert.equal((await call("GET", "/so/b/edit-eligibility")).body.status, "IN_PRODUCTION");
  ok(await put(call, "b", { items: lines(1, { id: "i-b" }) }));
  assert.deepEqual([heldBy(db, "b").length, made(db, "b").length], [1, 0]);

  const onHand = async () => (await call("GET", "/adj/spare-on-hand")).body.data.reduce((s, r) => s + r.qty, 0);
  const list = async () => (await call("GET", "/wip")).body.data.reduce((s, r) => s + r.totalQty, 0);
  assert.deepEqual([await onHand(), await list()], [0, 0]);
  await wip(call);
  assert.deepEqual([await onHand(), await list()], [2, 2]);
  const [row] = await shelf(call, "WIP");
  const history = async () => (await call("GET", `/wip/spare-history?code=${encodeURIComponent(row.code)}`)).body.data.length;
  assert.equal(await history(), 1);
  ok(await count(call, "WIP", [{ id: row.id, counted: 5, systemQty: 2 }]));
  assert.equal((await shelf(call, "WIP"))[0].systemQty, 5);
  assert.equal(await history(), 2);
  ok(await count(call, "WIP", [{ id: row.id, counted: 1, systemQty: 2 }]), 409);
  order(db, "c", { special: "", fabric: "BF-2" });
  ok(await confirm(call, "c"));
  assert.equal(await onHand(), 3, "the new order got its two");
});
