// Finished dead stock entered now goes to the orders already open (owner
// 2026-12-24), as spare WIP does.
import assert from "node:assert/strict";
import test from "node:test";
import { fgStickerFromUnit } from "../src/lib/fg-stickers.ts";
import { all, BED, confirm, one, order, save, SOFA, t } from "./_dead-stock-app.mjs";

const pos = (db, so) => all(db, "SELECT * FROM production_orders WHERE sales_order_id = ? ORDER BY created_at, id", so);
const open = async (db, call, id, due, line) => {
  order(db, id, line);
  db.raw.prepare("UPDATE sales_orders SET hookka_expected_dd = ?, customer_delivery_date = ? WHERE id = ?").run(due, due, id);
  const r = await confirm(call, id);
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 500));
  db.raw.prepare("UPDATE production_orders SET target_end_date = ? WHERE sales_order_id = ?").run(due, id);
};
const live = (db, so) => pos(db, so).filter((p) => p.status !== "CANCELLED");

t("the open order with the earliest date gets it; its own production stops; the order is ready", async (db, call) => {
  await open(db, call, "late", "2027-02-01");
  await open(db, call, "soon", "2027-01-01");
  const r = await save(call, [BED]);
  assert.equal(r.status, 201);
  assert.deepEqual(r.body.given.map((g) => g.salesOrderId), ["soon"]);
  assert.deepEqual([live(db, "soon").length, live(db, "soon")[0].is_stock, live(db, "late")[0].is_stock], [1, 1, 0]);
  const old = pos(db, "soon").find((p) => p.status === "CANCELLED");
  assert.equal(old.pre_cancel_status, null);
  assert.ok(all(db, "SELECT status FROM job_cards WHERE production_order_id = ?", old.id).every((c) => c.status === "CANCELLED"));
  assert.equal(one(db, "SELECT status FROM sales_orders WHERE id = 'soon'").status, "READY_TO_SHIP");
  assert.match(one(db, "SELECT auto_actions AS a FROM so_status_changes WHERE notes = 'Finished dead stock used'").a, /1003-\(K\): SOH-.*Cancelled PO/);
  assert.deepEqual((await call("GET", "/adj/fg-shelf")).body.data, []);
});

t("released again: the piece is back on the shelf and the order is made", async (db, call) => {
  await open(db, call, "a", "2027-01-01");
  await save(call, [BED]);
  const r = await call("POST", "/alloc/release", { productCode: "1003-(K)", salesOrderId: "a", quantity: 1 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([live(db, "a").length, live(db, "a")[0].status, live(db, "a")[0].is_stock], [1, "PENDING", 0]);
  assert.equal((await call("GET", "/adj/fg-shelf")).body.data[0].qty, 1);
});

t("cancel and undo cancel never leave the order with two", async (db, call) => {
  await open(db, call, "a", "2027-01-01");
  await save(call, [BED]);
  const put = (status) => call("PUT", "/so/a", { status });
  assert.equal((await put("CANCELLED")).status, 200);
  assert.equal((await call("GET", "/adj/fg-shelf")).body.data[0].qty, 1);
  const r = await put("CONFIRMED");
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 400));
  assert.equal(live(db, "a").reduce((n, p) => n + p.quantity, 0), 1);
});

t("anything made, or Fabric Cutting sent, keeps the order's own production; other departments' Sent does not", async (db, call) => {
  for (const [id, sql] of [
    ["made", "UPDATE job_cards SET status = 'COMPLETED' WHERE department_code = 'WOOD_CUT' AND production_order_id = ?"],
    ["cut", "UPDATE job_cards SET distributed_at = '2026-12-20' WHERE department_code = 'FAB_CUT' AND production_order_id = ?"],
    ["wood", "UPDATE job_cards SET distributed_at = '2026-12-20' WHERE department_code = 'WOOD_CUT' AND production_order_id = ?"],
  ]) {
    await open(db, call, id, id === "wood" ? "2027-03-01" : "2027-01-01");
    db.raw.prepare(sql).run(pos(db, id)[0].id);
  }
  const r = await save(call, [{ ...BED, qty: 2 }]);
  assert.deepEqual(r.body.given.map((g) => g.salesOrderId), ["wood"]);
});

t("any difference in the build, or a held order, stays without it", async (db, call) => {
  await open(db, call, "gap", "2027-01-01", { gap: 14 });
  await open(db, call, "hold", "2027-01-01");
  db.raw.exec("UPDATE sales_orders SET status = 'ON_HOLD' WHERE id = 'hold'");
  assert.deepEqual((await save(call, [BED])).body.given, []);
});

t("a sofa set is given whole: one module alone waits on the shelf", async (db, call) => {
  const line = { code: "5531-1A(LHF)", cat: "SOFA", size: "28", label: "28", gap: null, divan: null, leg: 4, special: "" };
  order(db, "s", line);
  db.raw.exec("INSERT INTO sales_order_items (id, sales_order_id, line_no, product_id, product_code, product_name, item_category, size_code, size_label, fabric_code, quantity, leg_height_inches, special_order, unit_price_sen) VALUES ('i-s2','s',2,'p-5531-1A(RHF)','5531-1A(RHF)','5531-1A(RHF)','SOFA','28','28','BF-1',1,4,'',1)");
  const r = await confirm(call, "s");
  assert.equal(r.status, 200, JSON.stringify(r.body).slice(0, 400));
  const modules = live(db, "s").map((p) => p.product_code).sort();
  assert.deepEqual((await save(call, [SOFA])).body.given, []);
  if (modules.length === 2) {
    const got = await save(call, [{ ...SOFA, productCode: "5531-1A(RHF)" }]);
    assert.equal(got.status, 201, JSON.stringify(got.body));
    assert.equal(got.body.given.length, 2);
    assert.ok(live(db, "s").every((p) => p.is_stock === 1));
  }
});

t("two entries at once: an order is given one piece", async (db, call) => {
  await open(db, call, "a", "2027-01-01");
  await Promise.all([save(call, [BED]), save(call, [BED])]);
  assert.equal(live(db, "a").length, 1);
  assert.equal((await call("GET", "/adj/fg-shelf")).body.data[0].qty, 1);
});

t("the packing sticker names the customer who got the piece, not the stock order", async (db, call) => {
  await open(db, call, "a", "2027-01-01");
  db.raw.exec("UPDATE sales_orders SET hub_name = 'Cust KL' WHERE id = 'a'");
  await save(call, [BED]);
  const piece = live(db, "a")[0];
  db.raw.exec("CREATE TABLE IF NOT EXISTS consignment_orders (id TEXT, hub_name TEXT, customer_name TEXT, customer_id TEXT)");
  if (!all(db, "PRAGMA table_info(fg_units)").some((c) => c.name === "org_id")) db.raw.exec("ALTER TABLE fg_units ADD COLUMN org_id TEXT DEFAULT 'hookka'");
  const { Hono } = await import("hono");
  const { default: units } = await import("../src/api/routes/fg-units.ts");
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("DB", db); c.set("orgId", "hookka"); c.set("userId", "u1"); c.set("userRole", "SUPER_ADMIN"); await next(); });
  app.route("/fg", units);
  app.onError((e, c) => c.text(String(e.stack), 500));
  const res = await app.request(`/fg?poId=${piece.id}`);
  assert.equal(res.status, 200, await res.clone().text());
  const { data } = await res.json();
  assert.ok(data.length > 0);
  // The print page asks for the units through "generate", which returns the ones there are.
  const made = await (await app.request(`/fg/generate/${piece.id}`, { method: "POST" })).json();
  assert.equal(made.data.length, data.length, JSON.stringify(made));
  for (const units of [data, made.data]) assert.deepEqual([...new Set(units.map((u) => `${u.customerName}|${u.customerHub}`))], ["Cust|Cust KL"]);
});

test("a seat size saved with its inch mark is not printed with two", () => {
  const s = fgStickerFromUnit({ id: "u", customerName: "C" }, { itemCategory: "SOFA", sizeLabel: '26"' }, undefined);
  assert.equal(s.seatSize, "26");
});

test("a bed from stock is labelled with the order that has it; on the shelf, with its stock order", () => {
  const unit = { id: "u", poNo: "SOH-2612-020-01" };
  assert.equal(fgStickerFromUnit(unit, { itemCategory: "BEDFRAME", salesOrderNo: "SO-1" }).salesOrderNo, "SO-1");
  assert.equal(fgStickerFromUnit(unit, { itemCategory: "BEDFRAME" }).salesOrderNo, "SOH-2612-020-01");
  assert.equal(fgStickerFromUnit({ id: "u", poNo: "SO-2-03" }, { itemCategory: "BEDFRAME", salesOrderNo: "SO-2" }).salesOrderNo, "SO-2-03");
});

t("on a production order but not made: the pieces come off it, and an empty one is over", async (db, call) => {
  const { ensureWorkOrderTables } = await import("../src/api/lib/work-order-tables.ts");
  await open(db, call, "a", "2027-01-01");
  await open(db, call, "other", "2027-05-01", { gap: 14 });
  await ensureWorkOrderTables(db);
  const cards = (so) => all(db, "SELECT jc.id, jc.production_order_id AS po FROM job_cards jc JOIN production_orders p ON p.id = jc.production_order_id WHERE p.sales_order_id = ? AND jc.department_code = 'WOOD_CUT'", so);
  const put = (wo, no, list) => {
    db.raw.prepare("INSERT INTO work_orders (id, org_id, order_no, barcode_token, dept_code, source, request_id, request_json, result_json, created_at) VALUES (?, 'hookka', ?, ?, 'WOOD_CUT', 'MRP', ?, '{}', '{}', '2026-12-24')").run(wo, no, wo, wo);
    for (const c of list) db.raw.prepare("INSERT INTO work_order_cards (work_order_id, job_card_id, line_no, production_order_id, qty, added_status) VALUES (?, ?, 1, ?, 1, 'WAITING')").run(wo, c.id, c.po);
  };
  const [first, ...rest] = cards("a");
  put("w1", "PRD-1", [first, ...cards("other")]);
  if (rest.length) put("w2", "PRD-2", rest);
  const r = await save(call, [BED]);
  assert.equal(r.body.given.length, 1);
  assert.match(r.body.notes[0], /PRD-1/);
  assert.equal(one(db, "SELECT cancelled_at AS c FROM work_orders WHERE id = 'w1'").c, null);
  if (rest.length) assert.ok(one(db, "SELECT cancelled_at AS c FROM work_orders WHERE id = 'w2'").c);
  assert.equal(one(db, "SELECT COUNT(*) AS n FROM work_order_cards WHERE active = 1 AND production_order_id = ?", first.po).n, 0);
});
