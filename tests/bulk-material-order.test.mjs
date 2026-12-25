// ---------------------------------------------------------------------------
// bulk-material-order.test.mjs — in which turn the orders of one bulk completion
// take material. FIFO: whoever comes first gets the older, cheaper batch.
// No database, so it also runs on CI's Node 20.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { materialDraws } = await import("../src/api/routes/production-orders/_helpers.ts");

const card = (id, po, status, completedDate = null) => ({ id, productionOrderId: po, departmentCode: "PACKING", status, completedDate, wipQty: 1 });
const saving = (po, salesOrderId, updated) => ({
  body: { status: updated.status },
  existing: { id: po, salesOrderId, status: "PENDING", completedDate: null },
  change: { jcRow: { ...updated, status: "WAITING", completedDate: null }, updated },
});

test("finished cards take first, then the orders they finish, sales order by sales order", () => {
  const cards = new Map([
    ["a", [card("a1", "a", "WAITING")]],
    ["b", [card("b1", "b", "WAITING"), card("b2", "b", "WAITING")]],
    ["c", [card("c1", "c", "COMPLETED", "2026-12-05"), card("c2", "c", "WAITING")]],
    ["d", [card("d1", "d", "WAITING")]],
  ]);
  const saved = [card("a1", "a", "COMPLETED", "2026-12-01"), card("b1", "b", "COMPLETED", "2026-12-01"), card("d1", "d", "WAITING"), card("c2", "c", "COMPLETED", "2026-12-01")];
  const rows = [saving("a", "s1", saved[0]), saving("b", "s2", saved[1]), saving("d", "s2", saved[2]), saving("c", "s1", saved[3])];
  const draws = materialDraws({ cards, newer: new Map(saved.map((c) => [c.id, c])) }, rows);
  assert.deepEqual(
    draws.map(({ poId, jobCard, completedDate }) => [poId, jobCard?.id ?? "the rest", completedDate]),
    [
      ["a", "a1", undefined],
      ["b", "b1", undefined],
      ["c", "c2", undefined],
      ["a", "the rest", "2026-12-01"],
      // b still has an open card. c is dated by its latest card.
      ["c", "the rest", "2026-12-05"],
    ],
  );
  assert.equal(draws[4].row, rows[3], "a shortage is reported on the card that finished the order");
});

test("applied again after a crash, the cards take material in the turn they had the first time", () => {
  // Sent in two chunks: x1 y1, then x2. Order x is finished by x2, order y by y1.
  const done = (id, po) => card(id, po, "COMPLETED", "2026-12-01");
  const cards = new Map([["x", [done("x1", "x"), done("x2", "x")]], ["y", [done("y1", "y")]]]);
  const row = (index, po, id, wasDone) => {
    const base = saving(po, `s-${po}`, done(id, po));
    return { ...base, index, change: { ...base.change, ...(wasDone && { jcRow: done(id, po) }) } };
  };
  const turnOf = new Map([[0, 0], [1, 0], [2, 1]]);
  const turn = (rows) =>
    materialDraws({ cards, newer: new Map() }, rows, turnOf).map(({ poId, jobCard }) => `${poId} ${jobCard?.id ?? "the rest"}`);
  const asFirstSaved = ["x x1", "y y1", "y the rest", "x x2", "x the rest"];
  assert.deepEqual(turn([row(0, "x", "x1", false), row(1, "y", "y1", false), row(2, "x", "x2", false)]), asFirstSaved);
  // Every card is COMPLETED already, and written in another order (rows already held go last).
  assert.deepEqual(turn([row(1, "y", "y1", true), row(0, "x", "x1", true), row(2, "x", "x2", true)]), asFirstSaved);
  // x2 was finished long ago: x is finished by x1.
  assert.deepEqual(
    turn([row(0, "x", "x1", false), row(1, "y", "y1", false), row(2, "x", "x2", true)]),
    ["x x1", "y y1", "x the rest", "y the rest", "x x2"],
  );
});
