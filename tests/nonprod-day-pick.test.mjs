// Non-production hours card: click a day on the chart and the tables show only
// that day's people; click it again, or "Show <period>", for the whole window.
import test from "node:test";
import assert from "node:assert/strict";

const { clickedDate, nextPickedDay, tableDates } = await import("../src/pages/dashboards/nonprod-day-lib.ts");
const win = new Set(["2026-12-17", "2026-12-18"]);

test("a click on a bar gives that bar's date; a click on empty space gives none", () => {
  assert.equal(clickedDate({ activePayload: [{ payload: { date: "2026-12-18" } }] }), "2026-12-18");
  assert.equal(clickedDate({}), "");
  assert.equal(clickedDate(null), "");
});

test("clicking a day picks it, clicking it again clears it, a miss keeps the pick", () => {
  assert.equal(nextPickedDay(null, "2026-12-18", win), "2026-12-18");
  assert.equal(nextPickedDay("2026-12-18", "2026-12-18", win), null);
  assert.equal(nextPickedDay("2026-12-18", "2026-12-17", win), "2026-12-17");
  assert.equal(nextPickedDay("2026-12-18", "", win), "2026-12-18");
  assert.equal(nextPickedDay(null, "2026-11-30", win), null);
});

test("the tables read the picked day alone, else the whole window", () => {
  assert.deepEqual([...tableDates("2026-12-18", win)], ["2026-12-18"]);
  assert.equal(tableDates(null, win), win);
  assert.equal(tableDates("2026-11-30", win), win);
});
