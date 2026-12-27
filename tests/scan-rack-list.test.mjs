// Rack after rack without opening anything again (owner 2026-12-27): the list the
// worker's Scan page and the public rack page (/r/…) both keep.
import test from "node:test";
import assert from "node:assert/strict";
import { boxesToSend, createRackList, isForRack } from "../src/lib/scan/rack-list.ts";
import { RACK_STOCK_IN_MAX } from "../src/lib/rack-stock-in-limit.ts";

const A = { id: "r1", name: "A1" };
const B = { id: "r2", name: "B2" };
const sticker = (n) => `https://erp.hookka.com/p/${String(n).padStart(64, "0")}`;
const LOOSE = "HKITEM:Bolster|BOL";
const found = (n, more = {}) => ({
  productionOrderId: `po${n}`, jobCardId: `jc${n}`, pieceNo: null, totalPieces: null,
  description: `Box ${n}`, salesOrderNo: `SO-${n}`, poNo: null, currentRackId: null, currentRackLabel: null, ...more,
});
const settle = () => new Promise((done) => setTimeout(done, 5));

/** A list whose server knows the boxes of `known`, and keeps what is put on racks. */
function open(known = {}, { store, post } = {}) {
  const put = [];
  const list = createRackList({
    store,
    ask: async (rackId, raw) => {
      const answer = known[raw];
      if (answer instanceof Error) throw answer;
      return typeof answer === "function" ? answer(rackId) : (answer ?? null);
    },
    post: post ?? (async (rackId, boxes) => {
      put.push([rackId, boxes.map((b) => b.name)]);
      return { ok: true };
    }),
  });
  return { list, put, names: () => list.state().boxes.map((b) => b.name) };
}
const memory = (text = null) => ({ text, read() { return this.text; }, write(t) { this.text = t; } });

test("box after box, then the next rack: nothing is opened again", async () => {
  const { list, put, names } = open({ [sticker(1)]: found(1), [sticker(2)]: found(2), [sticker(3)]: found(3) });
  assert.equal(list.open(A), "more", "the camera stays on");
  assert.equal(list.read(sticker(1)), "more", "taken before the server answered");
  assert.equal(list.read(sticker(2)), "more");
  await settle();
  assert.deepEqual(names(), ["Box 1", "Box 2"]);
  assert.equal(await list.save(), true);
  assert.deepEqual(list.state().last, { what: "saved", n: 2, rack: "A1" });
  assert.equal(list.open(B), "more", "nothing waits: the next rack opens at once");
  list.read(sticker(3));
  await list.save();
  assert.deepEqual(put, [["r1", ["Box 1", "Box 2"]], ["r2", ["Box 3"]]]);
});

test("the next rack is scanned before the boxes were saved: the person decides", async () => {
  const known = { [sticker(1)]: found(1, { currentRackId: "r2", currentRackLabel: "B2" }), [sticker(2)]: found(2) };
  const first = open(known);
  first.list.open(A);
  first.list.read(sticker(1));
  await settle();
  assert.equal(first.list.open(B), "done", "the camera makes room for the question");
  assert.equal(first.list.state().rack.id, "r1", "the boxes do not change racks by themselves");
  await first.list.saveThenNext();
  assert.deepEqual(first.put, [["r1", ["Box 1"]]]);
  assert.deepEqual([first.list.state().rack.id, first.list.state().next, first.names()], ["r2", null, []]);

  const second = open(known);
  second.list.open(A);
  second.list.read(sticker(1));
  second.list.read(sticker(2));
  await settle();
  assert.equal(second.list.state().boxes[0].from, "B2", "it stands on another rack: it will move");
  second.list.open(B);
  second.list.moveToNext();
  assert.equal(second.list.state().boxes[0].from, "", "it stands there already");
  await second.list.save();
  assert.deepEqual(second.put, [["r2", ["Box 1", "Box 2"]]]);
});

test("a save that fails keeps the boxes on their own rack", async () => {
  const { list, names } = open({ [sticker(1)]: found(1) }, { post: async () => ({ ok: false, error: "No" }) });
  list.open(A);
  list.read(sticker(1));
  await settle();
  list.open(B);
  await list.saveThenNext();
  assert.deepEqual([list.state().rack.id, list.state().next.id, names()], ["r1", "r2", ["Box 1"]]);
  assert.deepEqual(list.state().last, { what: "failed", error: "No" });
});

/** A save that is answered when `finish` is called. */
function slowSave(known) {
  const put = [];
  let finish;
  const opened = open(known, {
    post: (rackId, boxes) => {
      put.push([rackId, boxes.map((b) => b.name)]);
      return new Promise((done) => { finish = () => done({ ok: true }); });
    },
  });
  return { ...opened, put, finish: () => finish() };
}

test("the next rack is scanned while the save still runs: the boxes after it go on that one", async () => {
  const { list, put, finish } = slowSave({ [sticker(1)]: found(1), [sticker(2)]: found(2) });
  list.open(A);
  list.read(sticker(1));
  await settle();
  const saving = list.save();
  await settle();
  assert.equal(list.open(B), "done");
  finish();
  await saving;
  assert.deepEqual([list.state().rack, list.state().next, list.state().last.what], [B, null, "saved"], "nothing left to ask about");
  list.read(sticker(2));
  await settle();
  const second = list.save();
  await settle();
  finish();
  await second;
  assert.deepEqual(put, [["r1", ["Box 1"]], ["r2", ["Box 2"]]]);
});

test("a box scanned during the save stays with its rack, also when the next rack was scanned after it", async () => {
  const { list, put, finish, names } = slowSave({ [sticker(1)]: found(1), [sticker(2)]: found(2) });
  list.open(A);
  list.read(sticker(1));
  await settle();
  const saving = list.save();
  await settle();
  list.read(sticker(2));
  list.open(B);
  finish();
  await saving;
  await settle();
  assert.deepEqual([list.state().rack.id, list.state().next.id, names()], ["r1", "r2", ["Box 2"]]);
  const rest = list.saveThenNext();
  await settle();
  finish();
  assert.equal(await rest, true);
  assert.deepEqual([put[1], list.state().rack.id], [["r1", ["Box 2"]], "r2"]);
});

test("nothing left to put on the first rack: its button goes on with the next one", async () => {
  const { list } = open({ [sticker(1)]: found(1) });
  list.open(A);
  list.read(sticker(1));
  await settle();
  list.open(B);
  list.remove(sticker(1));
  assert.equal(await list.saveThenNext(), true);
  assert.deepEqual([list.state().rack.id, list.state().next], ["r2", null]);
});

test("a save that waits for look-ups takes the boxes scanned meanwhile along, and never ends in silence", async () => {
  const slow = (n) => () => new Promise((done) => setTimeout(() => done(found(n)), 15));
  const { list, put } = open({ [sticker(1)]: slow(1), [sticker(2)]: slow(2) });
  list.open(A);
  list.read(sticker(1));
  const saving = list.save();
  await settle();
  list.read(sticker(2));
  assert.equal(await saving, true);
  assert.deepEqual(put, [["r1", ["Box 1", "Box 2"]]]);

  // One look-up finds no line, another one is answered after it: not a green tick.
  const down = open({ [sticker(1)]: () => { throw new Error("down"); }, [sticker(2)]: slow(2) });
  down.list.open(A);
  down.list.read(sticker(1));
  down.list.read(sticker(2));
  assert.equal(await down.list.save(), false);
  assert.deepEqual([down.put, down.list.state().last.what, down.names()], [[], "noLine", ["", "Box 2"]]);
});

test("a box that is no longer in the system is named and taken out, the others stay", async () => {
  let gone = [1];
  const put = [];
  const { list, names } = open(
    { [sticker(1)]: found(1), [sticker(2)]: found(2) },
    { post: async (_rack, boxes) => { put.push(boxes.map((b) => b.name)); return gone ? { ok: false, error: "BOX_GONE", gone } : { ok: true }; } },
  );
  list.open(A);
  list.read(sticker(1));
  list.read(sticker(2));
  await settle();
  assert.equal(await list.save(), false);
  assert.deepEqual(list.state().last, { what: "boxGone", names: ["Box 2 · SO-2"] });
  assert.deepEqual(names(), ["Box 1"]);
  gone = undefined;
  assert.equal(await list.save(), true);
  assert.deepEqual(put.at(-1), ["Box 1"]);
});

test("a box counts once, a loose item every time", async () => {
  const again = "https://erp.hookka.com/worker/scan?op=FG-PACKING&jc=jc1";
  const { list, names } = open({ [sticker(1)]: found(1), [again]: found(1) });
  list.open(A);
  list.read(sticker(1));
  assert.equal(list.read(sticker(1)), "again");
  await settle();
  list.read(again); // the same box with a sticker printed again
  await settle();
  assert.deepEqual(names(), ["Box 1"]);
  assert.equal(list.state().last.what, "already");

  assert.equal(list.read(LOOSE), "more");
  await settle();
  assert.equal(list.read(LOOSE), "more");
  assert.deepEqual(names(), ["Box 1", "Bolster", "Bolster"]);
  assert.deepEqual(boxesToSend(list.state().boxes).at(-1), { productionOrderId: null, jobCardId: null, pieceNo: null, totalPieces: null, description: "Bolster", productCode: "BOL", qty: 1 });
});

test("two pieces of one carton are two boxes", async () => {
  const { list, names } = open({
    [`${sticker(1)}?p=1`]: found(1, { pieceNo: 1, totalPieces: 2 }),
    [`${sticker(1)}?p=2`]: found(1, { pieceNo: 2, totalPieces: 2 }),
  });
  list.open(A);
  list.read(`${sticker(1)}?p=1`);
  list.read(`${sticker(1)}?p=2`);
  await settle();
  assert.equal(names().length, 2);
  assert.deepEqual(boxesToSend(list.state().boxes).map((b) => [b.pieceNo, b.totalPieces]), [[1, 2], [2, 2]]);
});

test("unknown, or on this rack already: said so, and not in the list", async () => {
  const { list, names } = open({ [sticker(2)]: found(2, { currentRackId: "r1", currentRackLabel: "A1" }) });
  list.open(A);
  list.read(sticker(1));
  await settle();
  assert.deepEqual([list.state().last.what, names()], ["unknown", []]);
  list.read(sticker(2));
  await settle();
  assert.deepEqual([list.state().last.what, list.state().last.from, names()], ["here", "A1", []]);
});

test("no internet: the box stays, is asked for again with the save, and nothing is sent before", async () => {
  let line = false;
  const { list, put, names } = open({ [sticker(1)]: () => { if (!line) throw new Error("down"); return found(1); } });
  list.open(A);
  list.read(sticker(1));
  await settle();
  assert.deepEqual([list.state().last.what, names()], ["noLine", [""]]);
  assert.equal(await list.save(), false);
  assert.deepEqual(put, []);
  line = true;
  assert.equal(await list.save(), true);
  assert.deepEqual(put, [["r1", ["Box 1"]]]);
});

test("what is scanned during a save waits for the next tap", async () => {
  let finish;
  const sent = [];
  const { list, names } = open(
    { [sticker(1)]: found(1), [sticker(2)]: found(2) },
    { post: (_rack, boxes) => { sent.push(boxes.length); return new Promise((done) => { finish = () => done({ ok: true }); }); } },
  );
  list.open(A);
  list.read(sticker(1));
  await settle();
  const saving = list.save();
  await settle();
  assert.equal(await list.save(), false, "a second tap sends nothing twice");
  list.read(sticker(2));
  finish();
  await saving;
  await settle();
  assert.deepEqual([sent, names()], [[1], ["Box 2"]]);
});

test("a rack that is not in the system: back to the one before", async () => {
  const { list } = open();
  list.open(A);
  list.open({ id: "gone", name: "" });
  list.gone("gone");
  assert.deepEqual([list.state().rack, list.state().last.what], [A, "noRack"]);
});

test("moved to a rack that is not in the system: the boxes are back on their own rack", async () => {
  const { list, names } = open({ [sticker(1)]: found(1), [sticker(2)]: found(2) });
  list.open(A);
  list.read(sticker(1));
  await settle();
  list.open({ id: "gone", name: "" });
  list.moveToNext();
  list.read(sticker(2)); // scanned for the rack that does not exist: not put on A1 unasked
  await settle();
  list.gone("gone");
  assert.deepEqual([list.state().rack, names(), list.state().last.what], [A, ["Box 1"], "noRack"]);
});

test("the list survives a closed page for a day, and one phone has one list", async () => {
  const store = memory();
  const one = open({ [sticker(1)]: found(1) }, { store });
  one.list.open(A);
  one.list.read(sticker(1));
  await settle();
  const two = open({}, { store });
  assert.deepEqual([two.list.state().rack.name, two.names()], ["A1", ["Box 1"]]);
  two.list.open(B);
  assert.equal(two.list.state().next.id, "r2", "opened by another rack: the boxes are asked about");
  await two.list.saveThenNext();
  one.list.sync();
  assert.deepEqual([one.list.state().rack.name, one.names()], ["A1", []], "nothing left to be saved twice");

  const old = memory(JSON.stringify({ at: Date.now() - 13 * 3600_000, rack: A, boxes: [{ key: "x", raw: "x", name: "Old" }] }));
  assert.deepEqual(open({}, { store: old }).names(), []);
  assert.deepEqual(open({}, { store: memory("{broken") }).names(), []);
});

test("the list has the server's limit", async () => {
  const { list } = open();
  list.open(A);
  for (let i = 0; i < RACK_STOCK_IN_MAX; i++) list.read(`${LOOSE}#${i}`);
  assert.equal(list.read(LOOSE), "no");
  assert.equal(list.state().last.what, "full");
});

test("only boxes and loose items go on a rack; any other sticker keeps its own meaning", () => {
  const op = (dept) => `https://erp.hookka.com/worker/scan?op=FG-${dept}&po=SO-1-01&dept=${dept}&jc=x`;
  assert.deepEqual([sticker(1), `${sticker(1)}?p=2`, LOOSE, op("PACKING")].map(isForRack), [true, true, true, true]);
  assert.deepEqual([op("FAB_CUT"), op("FAB_SEW"), "0712345678", "https://erp.hookka.com/worker/scan?deptscan=PACKING", "SO-2612-001"].map(isForRack), [false, false, false, false, false]);
});
