// The Order column of the Adjustment History: which order took the pieces one
// adjustment put in (owner 2026-12-26). Real routes on an in-memory database.
import test from "node:test";
import assert from "node:assert/strict";
import { t, BED, save, order, confirm, one } from "./_dead-stock-app.mjs";
import { applySpareAdjustments, loadSpareCatalog, modelOptions } from "../src/api/lib/spare-wip-store.ts";
import { wentToLines } from "../src/lib/adjustment-orders.ts";

const actor = { id: "u1", name: "Tester" };
let seq = 0;
async function arm(db, extra = {}) {
  const o = modelOptions(await loadSpareCatalog(db, "hookka"), "SOFA", "5531", ["24", "28", "30"]);
  const part = o.parts.find((p) => p.partName === "Left Arm");
  const out = await applySpareAdjustments(db, {
    orgId: "hookka", actor, requestId: `w${++seq}`,
    lines: [{ category: "SOFA", model: "5531", partId: part.id, deptCode: "FRAMING", direction: "IN", qty: 1, reason: "FOUND", ...extra }],
  });
  assert.equal(out.ok, true, JSON.stringify(out));
  return out.saved[0].adjNo;
}
const SEAT = { code: "5531-1A(LHF)", cat: "SOFA", size: "28", label: '28"', gap: null, divan: null, leg: 4, special: null };
/** A customer order that needs one 5531 left arm. */
async function sofaOrder(db, call, id) {
  order(db, id, SEAT);
  const res = await confirm(call, id);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return `SO-${id}-01`;
}
const cancel = async (call, id) => assert.equal((await call("PUT", `/so/${id}`, { status: "CANCELLED" })).status, 200);
const history = async (call) => new Map((await call("GET", "/adj")).body.data.map((r) => [r.adjNo, r]));
const shown = async (call, adjNo) => wentToLines((await history(call)).get(adjNo).wentTo).map((l) => l.text);

t("WIP: dead stock first, then the order that took it, then dead stock again when the order gives it back", async (db, call) => {
  const adj = await arm(db, { qty: 2 });
  assert.deepEqual(await shown(call, adj), ["Dead stock x2"]);

  const no = await sofaOrder(db, call, "a");
  const row = (await history(call)).get(adj);
  assert.deepEqual(await shown(call, adj), [`${no} x1`, "Dead stock x1"]);
  assert.equal(row.wentTo.orders[0].salesOrderId, "a");
  assert.match(row.wentTo.orders[0].at, /^\d{4}-\d{2}-\d{2}/);

  await cancel(call, "a");
  assert.deepEqual(await shown(call, adj), ["Dead stock x2"]);
});

t("WIP: first in, first out over two entries, and a piece taken out says by which adjustment", async (db, call) => {
  const first = await arm(db);
  const second = await arm(db);
  const no = await sofaOrder(db, call, "a");
  assert.deepEqual([await shown(call, first), await shown(call, second)], [[no], ["Dead stock"]]);

  const wip = one(db, "SELECT id FROM wip_items WHERE stock_qty > 0").id;
  const off = await applySpareAdjustments(db, {
    orgId: "hookka", actor, requestId: `w${++seq}`, lines: [{ wipItemId: wip, direction: "OUT", qty: 1, reason: "DAMAGED" }],
  });
  assert.equal(off.ok, true, JSON.stringify(off));
  assert.deepEqual(await shown(call, second), [`Taken out by ${off.saved[0].adjNo}`]);
  assert.equal((await history(call)).get(off.saved[0].adjNo).wentTo, undefined, "a line that took pieces off has no order of its own");
});

t("finished goods: dead stock, then the order line that holds it, then dead stock after the cancel", async (db, call) => {
  assert.equal((await save(call, [{ ...BED, qty: 2 }])).body.success, true);
  const adj = one(db, "SELECT adj_no FROM stock_adjustments").adj_no;
  assert.deepEqual(await shown(call, adj), ["Dead stock x2"]);
  order(db, "so1");
  assert.equal((await confirm(call, "so1")).status, 200);
  assert.deepEqual(await shown(call, adj), ["SO-so1-01 x1", "Dead stock x1"]);
  assert.equal((await history(call)).get(adj).wentTo.orders[0].salesOrderId, "so1");
  await cancel(call, "so1");
  assert.deepEqual(await shown(call, adj), ["Dead stock x2"]);
});

t("raw material lines carry nothing, and old lines read Dead stock instead of Spare", async (db, call) => {
  db.raw.exec("INSERT INTO stock_adjustments (id, adj_no, type, item_id, item_code, item_name, qty_delta, direction, reason, adjusted_at) VALUES ('rm1','ADJ-1','RM','x','SCREW','Screw',5,'IN','FOUND','2026-12-01'),('old','ADJ-2','WIP','w','5531 -Left Arm (Frame)','Spare, Framing done',1,'IN','FOUND','2026-12-01')");
  const h = await history(call);
  assert.equal(h.get("ADJ-1").wentTo, undefined);
  assert.equal(h.get("ADJ-1").itemName, "Screw");
  assert.equal(h.get("ADJ-2").itemName, "Dead stock, Framing done");
});

test("one line per place; a single piece needs no count", () => {
  const at = "2026-12-26T10:00:00.000Z";
  assert.deepEqual(wentToLines(undefined), []);
  assert.deepEqual(wentToLines({ orders: [{ no: "SO-1-01", salesOrderId: "s", qty: 1, at }], onShelf: 0, takenOut: [] }).map((l) => l.text), ["SO-1-01"]);
  assert.deepEqual(
    wentToLines({ orders: [{ no: "SO-1-01", salesOrderId: "s", qty: 1, at }], onShelf: 1, takenOut: [{ adjNo: "ADJ-9", qty: 2 }] }).map((l) => l.text),
    ["SO-1-01 x1", "Dead stock x1", "Taken out x2 by ADJ-9"],
  );
});
