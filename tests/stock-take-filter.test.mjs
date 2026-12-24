// Owner, 2026-12-24: narrow the Stock Take by category and part.
import test from "node:test";
import assert from "node:assert/strict";
import { narrowShelf } from "../src/pages/inventory/shelf-filter.ts";
import { buildSched } from "../src/pages/production/baserows-core.ts";

const L = (category, wipType) => ({ category, wipType });
const lines = [L("SOFA", "Base"), L("SOFA", "Cushion"), L("BEDFRAME", "Divan"), L("BEDFRAME", "Headboard"), L("SOFA", "Base")];

test("a category and a part narrow the list, and only parts of that category are offered", () => {
  const r = narrowShelf(lines, "SOFA", "Base");
  assert.equal(r.shown.length, 2);
  assert.deepEqual(r.categories, [["", "All", 5], ["BEDFRAME", "Bedframe", 2], ["SOFA", "Sofa", 3]]);
  assert.deepEqual(r.parts, [["", "All", 3], ["Base", "Base", 2], ["Cushion", "Cushion", 1]]);
});

test("a part this department does not have never empties the list", () => {
  assert.equal(narrowShelf(lines, "ACCESSORY", "").shown.length, 5);
  assert.equal(narrowShelf(lines, "BEDFRAME", "Base").shown.length, 2);
});

test("a step filled by a finished piece from stock shows the day it was taken (BUG-2026-12-24-987)", () => {
  const card = { id: "j", departmentCode: "WEBBING", status: "COMPLETED", completedDate: null, fromSpare: "X", fromSpareOn: "2026-12-24", dueDate: "" };
  assert.equal(buildSched(card, "2026-12-25", "p").completed, "2026-12-24");
  assert.equal(buildSched({ ...card, completedDate: "2026-12-20" }, "2026-12-25", "p").completed, "2026-12-20");
});
