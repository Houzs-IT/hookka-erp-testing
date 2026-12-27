// Stock in to a rack: the box's name and order come from its own record, only that
// box is moved, its rack is written on its card, and one request is bounded. The
// public rack page and the worker's Scan page through their real routes over SQLite.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Hono } from "hono";
import { sqliteD1, needsSqlite } from "./_sqlite-d1.mjs";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* Node 22.6+ strips types natively */
}
const load = (path) => import(pathToFileURL(resolve(process.cwd(), path)).href);
const route = (await load("src/api/routes/public-rack-qr.ts")).default;
const { applyPackingRack } = await load("src/api/lib/packing-rack-write.ts");

const DDL = `
CREATE TABLE rack_locations (id TEXT, rack TEXT, status TEXT, position TEXT, reserved INTEGER DEFAULT 0, productCode TEXT);
CREATE TABLE production_orders (id TEXT, poNo TEXT, productName TEXT, productCode TEXT, sizeLabel TEXT, salesOrderNo TEXT, salesOrderId TEXT, consignmentOrderId TEXT, status TEXT, rackingNumber TEXT, updated_at TEXT);
CREATE TABLE job_cards (id TEXT, productionOrderId TEXT, departmentCode TEXT, wipLabel TEXT, rackingNumber TEXT, qr_token TEXT, status TEXT, updated_at TEXT);
CREATE TABLE piece_pics (id INTEGER PRIMARY KEY AUTOINCREMENT, jobCardId TEXT, pieceNo INTEGER, racking_number TEXT);
CREATE TABLE rack_items (id INTEGER PRIMARY KEY AUTOINCREMENT, rackLocationId TEXT, productionOrderId TEXT, productCode TEXT, productName TEXT, sizeLabel TEXT, customerName TEXT, qty INTEGER, stockedInDate TEXT, notes TEXT);
CREATE TABLE users (id TEXT, email TEXT, displayName TEXT);
CREATE TABLE stock_movements (id TEXT, type TEXT, rackLocationId TEXT, rackLabel TEXT, productionOrderId TEXT, productCode TEXT, productName TEXT, quantity INTEGER, reason TEXT, performedBy TEXT, created_at TEXT);
`;
const packing = (id, po, wipLabel) => ({ id, productionOrderId: po, departmentCode: "PACKING", wipLabel });
const order = (id, no, so) => ({ id, poNo: no, productName: "Frame", salesOrderNo: so });
const racks = [{ id: "r1", rack: "A1", status: "OCCUPIED" }, { id: "r2", rack: "A2", status: "EMPTY" }];
const seed = (more = {}) =>
  sqliteD1(DDL, {
    rack_locations: racks,
    production_orders: [order("po1", "PO-1", "SO-1"), order("po9", "PO-9", "SO-9")],
    job_cards: [packing("jc1", "po1", "Divan")],
    rack_items: [
      { rackLocationId: "r1", productionOrderId: "po1", productName: "Divan", notes: "SO SO-1" },
      { rackLocationId: "r1", productionOrderId: "po9", productName: "Other piece", notes: "SO SO-9" },
    ],
    ...more,
  });

function ask(d, path, body) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", d.DB);
    c.set("userId", "u1");
    c.set("userRole", "SUPER_ADMIN");
    await next();
  });
  app.route("/", route);
  return app.request(path, body && { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
}
const stockIn = (d, items, rack = "r2") => ask(d, `/${rack}/stock-in`, { items });
const rows = (d) => d.all("SELECT rackLocationId AS r, productionOrderId AS po, productName AS n, notes FROM rack_items ORDER BY id");
const said = (d) => rows(d).map((x) => `${x.r}|${x.n}|${x.notes}`);

test("the record names the piece; only that piece moves", needsSqlite, async () => {
  const d = seed();
  const res = await stockIn(d, [{ productionOrderId: "po1", jobCardId: "jc1", description: "Other piece", salesOrderNo: "SO-9" }]);
  assert.equal(res.status, 200);
  assert.deepEqual(said(d), ["r1|Other piece|SO SO-9", "r2|Divan|SO SO-1"]);
  assert.equal(d.all("SELECT rackingNumber AS r FROM job_cards")[0].r, "A2", "the Packing card shows the rack");
  const [move] = d.all("SELECT rackLabel AS l, performedBy AS w, productName AS n FROM stock_movements");
  assert.deepEqual({ ...move }, { l: "A2", w: "u1", n: "Divan" });
});

test("an unknown order, a card from another order, or too many items writes nothing", needsSqlite, async () => {
  for (const items of [
    [{ productionOrderId: "nope", description: "Divan" }],
    [{ productionOrderId: "po1", jobCardId: "zz" }],
    Array.from({ length: 201 }, () => ({ description: "loose" })),
  ]) {
    const d = seed();
    const res = await stockIn(d, items);
    assert.equal(res.status, 400);
    assert.equal(rows(d).length, 2);
  }
});

// Two equal beds of one sales order have the same name and the same "SO" note. The
// second box was refused as "already in this rack", or took the first one's place.
const twins = () =>
  seed({
    production_orders: [order("po1", "SO-1-01", "SO-1"), order("po2", "SO-1-02", "SO-1")],
    job_cards: [packing("jc1", "po1", "Divan"), packing("jc2", "po2", "Divan")],
    rack_items: [{ rackLocationId: "r1", productionOrderId: "po1", productName: "Divan", notes: "SO SO-1" }],
  });

test("two equal beds of one sales order each have their own place", needsSqlite, async () => {
  const d = twins();
  const first = await (await ask(d, "/r1/item?code=jc1")).json();
  const second = await (await ask(d, "/r1/item?code=jc2")).json();
  assert.deepEqual([first.found, first.currentRackId], [true, "r1"]);
  assert.deepEqual([second.found, second.currentRackId], [true, null], "the other bed's place is not this one's");

  await stockIn(d, [{ productionOrderId: "po2", jobCardId: "jc2" }], "r1");
  assert.deepEqual(rows(d).map((x) => `${x.r}|${x.po}`), ["r1|po1", "r1|po2"]);
  await stockIn(d, [{ productionOrderId: "po2", jobCardId: "jc2" }], "r2");
  assert.deepEqual(rows(d).map((x) => `${x.r}|${x.po}`), ["r1|po1", "r2|po2"]);
});

test("the box that is no longer in the system is named, and nothing is written", needsSqlite, async () => {
  const d = seed();
  const res = await stockIn(d, [{ productionOrderId: "po1", jobCardId: "jc1" }, { description: "Cushion" }, { productionOrderId: "po1", jobCardId: "zz" }]);
  const body = await res.json();
  assert.deepEqual([res.status, body.code, body.gone], [400, "BOX_GONE", [2]]);
  assert.equal(rows(d).length, 2);
});

// The Scan page wrote the product's name and no notes until 2026-12-27, one row for
// all boxes of an order that were scanned together.
const oldRow = (more = {}) => ({ rackLocationId: "r1", productionOrderId: "po1", productCode: "F1", productName: "Frame", qty: 1, notes: "", ...more });

test("a box the Scan page put on a rack before moves too", needsSqlite, async () => {
  const d = seed({ rack_items: [oldRow(), oldRow({ productionOrderId: "po9" })] });
  await stockIn(d, [{ productionOrderId: "po1", jobCardId: "jc1" }]);
  assert.deepEqual(rows(d).map((x) => `${x.r}|${x.po}|${x.n}`), ["r1|po9|Frame", "r2|po1|Divan"]);
  assert.equal(d.all("SELECT status AS s FROM rack_locations WHERE id = 'r1'")[0].s, "OCCUPIED");
});

test("an old row stands for as many boxes as it counted, never for more", needsSqlite, async () => {
  const cards = { job_cards: [packing("jc1", "po1", "Divan"), packing("jc2", "po1", "Headboard")] };
  const left = (d) => d.all("SELECT rackLocationId AS r, productName AS n, qty AS q FROM rack_items ORDER BY id").map((x) => `${x.r}|${x.n}|${x.q}`);
  const two = seed({ ...cards, rack_items: [oldRow({ qty: 2 })] });
  await stockIn(two, [{ productionOrderId: "po1", jobCardId: "jc1" }]);
  assert.deepEqual(left(two), ["r1|Frame|1", "r2|Divan|1"], "the headboard still stands there");
  await stockIn(two, [{ productionOrderId: "po1", jobCardId: "jc1" }]);
  assert.deepEqual(left(two), ["r1|Frame|1", "r2|Divan|1"], "a second tap takes nothing more");
  await stockIn(two, [{ productionOrderId: "po1", jobCardId: "jc2" }]);
  assert.deepEqual(left(two), ["r2|Divan|1", "r2|Headboard|1"]);

  const one = seed({ ...cards, rack_items: [oldRow(), oldRow()] });
  await stockIn(one, [{ productionOrderId: "po1", jobCardId: "jc1" }]);
  assert.deepEqual(left(one), ["r1|Frame|1", "r2|Divan|1"], "one box, one row");
});

test("a box that got two rows from two phones has one again after the next move", needsSqlite, async () => {
  const twice = (r, po = "po1") => ({ rackLocationId: r, productionOrderId: po, productName: "Divan", notes: "SO SO-1" });
  const d = seed({ production_orders: [order("po1", "SO-1-01", "SO-1"), order("po2", "SO-1-02", "SO-1")], rack_items: [twice("r1"), twice("r2"), twice("r1", "po2")] });
  await stockIn(d, [{ productionOrderId: "po1", jobCardId: "jc1" }], "r1");
  assert.deepEqual(rows(d).map((x) => `${x.r}|${x.po}`), ["r1|po1", "r1|po2"], "the equal bed of the other order stays");
});

test("picking a rack for one of two equal beds leaves the other where it stands", needsSqlite, async () => {
  const d = twins();
  assert.equal((await applyPackingRack(d.DB, "jc2", "A2")).ok, true);
  assert.deepEqual(rows(d).map((x) => `${x.r}|${x.po}`), ["r1|po1", "r2|po2"]);
  assert.equal((await applyPackingRack(d.DB, "jc2", "")).ok, true);
  assert.deepEqual(rows(d).map((x) => `${x.r}|${x.po}`), ["r1|po1"]);
});

test("a row without an order, or of an order made again since, is still the same box", needsSqlite, async () => {
  for (const po of [null, "", "gone"]) {
    const d = seed({ rack_items: [{ rackLocationId: "r1", productionOrderId: po, productName: "Divan", notes: "SO SO-1" }] });
    assert.equal((await (await ask(d, "/r2/item?code=jc1")).json()).currentRackLabel, "A1");
    await stockIn(d, [{ productionOrderId: "po1", jobCardId: "jc1" }]);
    assert.deepEqual(said(d), ["r2|Divan|SO SO-1"]);
  }
});

test("a second tap after a lost answer adds nothing twice; a loose item is always added", needsSqlite, async () => {
  const d = seed({ rack_items: [] });
  const items = [{ productionOrderId: "po1", jobCardId: "jc1" }, { description: "Cushion" }];
  assert.equal((await (await stockIn(d, items)).json()).count, 2);
  await stockIn(d, items);
  assert.deepEqual(said(d), ["r2|Divan|SO SO-1", "r2|Cushion|", "r2|Cushion|"]);
  assert.equal(rows(d)[1].po, null, "no order is stored as nothing, never as an empty text");
});

test("a card of two boxes keeps a rack for each box, and an emptied rack is free again", needsSqlite, async () => {
  const box = (pieceNo) => ({ productionOrderId: "po1", jobCardId: "jc1", pieceNo, totalPieces: 2 });
  const d = seed({
    rack_items: [],
    piece_pics: [{ jobCardId: "jc1", pieceNo: 1 }, { jobCardId: "jc1", pieceNo: 2 }],
  });
  await stockIn(d, [box(1), box(2)], "r1");
  await stockIn(d, [box(2)], "r2");
  assert.deepEqual(said(d), ["r1|Divan|SO SO-1 · pc 1 of 2", "r2|Divan|SO SO-1 · pc 2 of 2"]);
  assert.deepEqual(d.all("SELECT racking_number AS r FROM piece_pics ORDER BY pieceNo").map((x) => x.r), ["A1", "A2"]);
  assert.equal(d.all("SELECT rackingNumber AS r FROM job_cards")[0].r, null, "one column cannot hold two racks");
  await stockIn(d, [box(1)], "r2");
  assert.deepEqual(d.all("SELECT rack, status FROM rack_locations ORDER BY id").map((x) => `${x.rack} ${x.status}`), ["A1 EMPTY", "A2 OCCUPIED"]);
});

test("each box of a card is asked after by its own number", needsSqlite, async () => {
  const token = "ab".repeat(32);
  const d = seed({
    job_cards: [{ ...packing("jc1", "po1", "Divan"), qr_token: token }],
    piece_pics: [{ jobCardId: "jc1", pieceNo: 1 }, { jobCardId: "jc1", pieceNo: 2 }],
    rack_items: [{ rackLocationId: "r1", productionOrderId: "po1", productName: "Divan", notes: "SO SO-1 · pc 1 of 2" }],
  });
  const at = async (piece) => (await ask(d, `/r2/item?code=${encodeURIComponent(`https://erp.example/p/${token}?p=${piece}`)}`)).json();
  const [one, two] = [await at(1), await at(2)];
  assert.deepEqual([one.pieceNo, one.totalPieces, one.currentRackLabel], [1, 2, "A1"]);
  assert.deepEqual([two.pieceNo, two.totalPieces, two.currentRackLabel], [2, 2, null]);
});

test("a Packing sticker's own card number decides, not a guess by its label", needsSqlite, async () => {
  const d = seed({
    rack_items: [],
    job_cards: [packing("jc1", "po1", "Divan 6FT"), packing("jc2", "po1", "1003 -HB 22"), packing("jc9", "po9", "Divan 6FT")],
  });
  const sticker = async (more) =>
    (await ask(d, `/r2/item?code=${encodeURIComponent(`https://erp.example.com/worker/scan?op=FG-PACKING&po=PO-1&p=1&t=1${more}`)}`)).json();
  // The label is spelled another way than the card: it alone finds nothing.
  assert.equal((await sticker("&pn=Headboard")).jobCardId, null);
  const headboard = await sticker("&pn=Headboard&jc=jc2");
  assert.deepEqual([headboard.jobCardId, headboard.description, headboard.productionOrderId], ["jc2", "1003 -HB 22", "po1"]);
  // The order number printed was given to another order since: the card knows its own.
  assert.deepEqual([(await sticker("&pn=Divan&jc=jc9")).productionOrderId], ["po9"]);
  // A card made again since: by order and label, as before.
  assert.equal((await sticker("&pn=Divan&jc=gone")).jobCardId, "jc1");
});

test("the order's other pillows go with their carton, not one that has a sticker of its own", needsSqlite, async () => {
  const pillow = (id) => ({ ...order(id, id, "SO-1"), productName: "Pillow", productCode: "PILLOW", salesOrderId: "so1", status: "IN_PROGRESS" });
  const d = seed({
    production_orders: [pillow("p1"), pillow("p2"), pillow("p3")],
    job_cards: [packing("c1", "p1", "Pillow A"), packing("c2", "p2", "Pillow B"), { ...packing("c3", "p3", "Pillow C"), qr_token: "own" }],
    rack_items: [],
  });
  await stockIn(d, [{ productionOrderId: "p1", jobCardId: "c1" }]);
  assert.deepEqual(d.all("SELECT rackingNumber AS r FROM job_cards ORDER BY id").map((x) => x.r), ["A2", "A2", null]);
});

test("many boxes cost no more questions than one", needsSqlite, async () => {
  const asked = async (n) => {
    const ids = Array.from({ length: n }, (_, i) => i);
    const d = seed({
      production_orders: ids.map((i) => order(`po${i}`, `PO-${i}`, `SO-${i}`)),
      job_cards: ids.map((i) => packing(`jc${i}`, `po${i}`, "Divan")),
      rack_items: ids.map((i) => ({ rackLocationId: "r1", productionOrderId: `po${i}`, productName: "Divan", notes: `SO SO-${i}` })),
    });
    let count = 0;
    const { prepare } = d.DB;
    d.DB.prepare = (sql) => (count++, prepare(sql));
    const res = await stockIn(d, ids.map((i) => ({ productionOrderId: `po${i}`, jobCardId: `jc${i}` })));
    assert.equal((await res.json()).count, n);
    assert.equal(rows(d).filter((x) => x.r === "r2").length, n);
    return count;
  };
  const one = await asked(1);
  assert.equal(await asked(60), one);
});
