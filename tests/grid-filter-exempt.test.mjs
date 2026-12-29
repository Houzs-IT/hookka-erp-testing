// HK-0229: with a number in the sheet's Search box, ticking one Customer PO in
// the column filter left the other rows on screen.
import test from "node:test";
import assert from "node:assert/strict";
import { filterSkipsRow } from "../src/lib/grid-filter-exempt.ts";

const NONE = new Set();

test("a filter the operator set counts for every row, also while a search reveals finished ones", () => {
  const s = { setWith: NONE, forceShow: NONE, revealDefault: true };
  assert.equal(filterSkipsRow("b", s), false);
});

test("a search lifts the page's own default filter", () => {
  const s = { setWith: undefined, forceShow: NONE };
  assert.equal(filterSkipsRow("finished", { ...s, revealDefault: true }), true);
  assert.equal(filterSkipsRow("finished", { ...s, revealDefault: false }), false);
});

test("a row completed after the filter was set stays; one completed before it obeys the filter", () => {
  const forceShow = new Set(["early", "late"]);
  const s = { setWith: new Set(["early"]), forceShow, revealDefault: false };
  assert.equal(filterSkipsRow("late", s), true);
  assert.equal(filterSkipsRow("early", s), false);
  assert.equal(filterSkipsRow("early", { ...s, setWith: undefined }), true); // the default hide
});
