// The planning lists and the finished goods count read only the orders they can show.
// The same rows as from every order, on real Postgres, over many made-up orders in
// every state (30 Dec 2026: each change of a card re-read all orders and all cards).
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { wholeApp } from "./_app.mjs";

register("../_alias-loader.mjs", import.meta.url);
const { db } = wholeApp();
const { fetchFilteredPOs } = await import("../../src/api/routes/production-orders/_helpers.ts");
const { ordersToDeliver, ordersToConsign, ordersStillHere } = await import("../../src/api/lib/orders-needed.ts");
const { buildReadyPlanning, buildCnReadyPlanning } = await import("../../src/lib/delivery-pipeline.ts");
const { deriveFGStock, goodsStates } = await import("../../src/lib/fg-stock.ts");

const pick = (list, n) => list[n % list.length];
const row = (table, o) => db.raw.prepare(`INSERT INTO ${table} (${Object.keys(o).join(", ")}) VALUES (${Object.keys(o).map(() => "?").join(", ")})`).run(...Object.values(o));

const PO = ["PENDING", "IN_PROGRESS", "COMPLETED", "ON_HOLD", "CANCELLED", "COMPLETED"];
const PAPER = [null, "DRAFT", "LOADED", "DISPATCHED", "IN_TRANSIT", "SIGNED", "DELIVERED", "INVOICED", "CANCELLED", null, null];
const NOTE = [null, null, "ACTIVE", "PARTIALLY_SOLD", "FULLY_SOLD", "RETURNED", "CLOSED"];
const GOODS = [["SOFA", "SO-X", "Sofa"], ["BEDFRAME", "BED-X", "Bed"], ["ACCESSORY", "PILLOW-X", "Square Pillow"]];
const N = 420;
db.raw.exec(`INSERT INTO sales_orders (id, company_so_id, customer_id, customer_name, status, org_id) SELECT 'so' || g, 'SO-' || g, 'c1', 'Shop', 'CONFIRMED', 'hookka' FROM generate_series(0, ${N}) g;
  INSERT INTO products (id, code, name, category, status) VALUES ('p0', 'SO-X', 'Sofa', 'SOFA', 'ACTIVE'), ('p1', 'BED-X', 'Bed', 'BEDFRAME', 'ACTIVE'), ('p2', 'PILLOW-X', 'Square Pillow', 'ACCESSORY', 'ACTIVE');`);
for (const s of PAPER) if (s) row("delivery_orders", { id: `do-${s}`, do_no: `DO-${s}`, status: s, org_id: "hookka", customer_id: "c1", customer_name: "Shop" });
for (const s of NOTE) if (s) row("consignment_notes", { id: `cn-${s}`, note_number: `CN-${s}`, status: s, org_id: "hookka", customer_id: "c1", customer_name: "Shop" });
for (let i = 0; i < N; i++) {
  const [category, code, name] = pick(GOODS, Math.floor(i / 2));
  const consigned = i % 11 === 0; // 11 shares no factor with the other cycles: every state is met
  const id = `po${i}`;
  row("production_orders", {
    id, po_no: `PRD-${i}`, org_id: "hookka", status: pick(PO, i), product_id: `p${Math.floor(i / 2) % 3}`, product_code: code, product_name: name, item_category: category, quantity: 1 + (i % 2),
    sales_order_id: consigned ? "" : `so${Math.floor(i / 4)}`, ...(consigned ? { consignment_order_id: `co${i}` } : {}), created_at: `2026-12-01T00:00:${String(i % 60).padStart(2, "0")}Z`,
  });
  const cards = category === "ACCESSORY" ? ["FAB_CUT", "PACKING"] : ["FAB_CUT", "UPHOLSTERY", "PACKING"];
  cards.forEach((dept, k) => row("job_cards", {
    id: `${id}-${k}`, production_order_id: id, org_id: "hookka", department_code: dept, sequence: k, wip_qty: 1,
    status: (i * 7 + k * 3) % 5 < 3 || pick(PO, i) === "COMPLETED" ? "COMPLETED" : "WAITING", completed_date: "2026-12-20",
  }));
  const paper = pick(PAPER, i);
  if (paper) row("delivery_order_items", { id: `di${i}`, delivery_order_id: `do-${paper}`, production_order_id: id, org_id: "hookka", po_no: `PRD-${i}`, product_code: code, quantity: 1 });
  if (i % 14 === 0) row("delivery_order_items", { id: `dj${i}`, delivery_order_id: "do-CANCELLED", production_order_id: id, org_id: "hookka", po_no: `PRD-${i}`, product_code: code, quantity: 1 });
  const note = consigned ? pick(NOTE, Math.floor(i / 11)) : null;
  if (note) row("consignment_items", { id: `ci${i}`, consignment_note_id: `cn-${note}`, production_order_id: id, org_id: "hookka", product_code: code });
}
row("consignment_items", { id: "odd", consignment_note_id: "cn-ACTIVE", production_order_id: "po1", org_id: "hookka", product_code: "SO-X" });

const read = (clause) => fetchFilteredPOs(db, "hookka", null, true, false, true, null, null, null, null, false, null, clause);
const all = await read(null);
const papers = (table, item, key) => db.raw.prepare(`SELECT i.production_order_id AS po, d.status AS st FROM ${item} i JOIN ${table} d ON d.id = i.${key}`).all();
const onDo = papers("delivery_orders", "delivery_order_items", "delivery_order_id");
const onCn = papers("consignment_notes", "consignment_items", "consignment_note_id");
const linked = (rows) => new Set(rows.filter((r) => r.st !== "CANCELLED").map((r) => r.po));

const same = async (clause, derive, name) => {
  const some = await read(clause);
  assert.ok(some.length < all.length, `${name}: fewer orders are read (${some.length} of ${all.length})`);
  const before = derive(all);
  assert.deepEqual(derive(some), before);
  return before;
};

test("Planning, Pending Delivery and the set figures", async () => {
  const maps = { soMap: new Map(), soRefMap: new Map(), poValMap: new Map(), soPriceByProduct: new Map(), productM3Map: new Map() };
  const told = await same(ordersToDeliver("hookka"), (allPOs) => buildReadyPlanning({ allPOs, linkedPOIds: linked(onDo), ...maps }), "delivery");
  assert.ok(told.ready.length > 20 && told.planning.length > 20, `${told.ready.length} ready, ${told.planning.length} planning`);
  assert.ok(told.ready.some((r) => r.setTotalSiblings > 1), "orders of more than one piece are in it");
});

test("the consignment page, and the orders its notes name", async () => {
  const clause = ordersToConsign("hookka");
  const told = await same(clause, (allPOs) => buildCnReadyPlanning({ allPOs, coMap: new Map(), cnLinkedPOIds: linked(onCn), cnLinkedCustomersLegacy: new Set(), productM3Map: new Map() }), "consignment");
  assert.ok(told.ready.length > 0 && told.planning.length > 0);
  const ids = new Set((await read(clause)).map((p) => p.id));
  for (const r of onCn) assert.ok(ids.has(r.po), `${r.po} is named by a note`);
});

test("finished goods: nothing that is here is missed", async () => {
  const states = goodsStates([...onDo.map((r) => ({ poId: r.po, status: r.st, waiting: "DRAFT" })), ...onCn.map((r) => ({ poId: r.po, status: r.st, waiting: "ACTIVE" }))]);
  const products = [0, 1, 2].map((k) => ({ id: `p${k}`, code: GOODS[k][1] }));
  const told = await same(ordersStillHere("hookka"), (pos) => deriveFGStock(products, pos, states, new Set(["po4"])), "finished goods");
  assert.ok(told.some((f) => f.stockQty > 0) && told.some((f) => f.reservedQty > 0));
});

test("a salesperson's own customers narrow it further", async () => {
  const mine = await read(ordersToDeliver("hookka", { clause: "salesOrderId IN (?, ?)", binds: ["so1", "so2"] }));
  assert.ok(mine.length > 0 && mine.every((p) => ["so1", "so2"].includes(p.salesOrderId)));
});
