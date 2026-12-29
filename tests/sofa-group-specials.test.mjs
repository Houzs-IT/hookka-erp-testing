// Owner 2026-12-08: SO-2611-442's console "Rubber Wood Top" showed on its own
// sticker but not on the Fab Cut schedule print — the merged Fab Cut card
// lives on the first module's PO and only that PO's special was read.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { combineSofaGroupSpecials, sofaGroupKey } from "../src/lib/sofa-group-specials.ts";

test("SO-2611-442: shared special plain, module-only special tagged", () => {
  const out = combineSofaGroupSpecials([
    { productCode: "5562-1A(LHF)", specialOrder: "Nylon Fabric" },
    { productCode: "5562-CSL", specialOrder: "Rubber Wood Top" },
    { productCode: "5562-1A(RHF)", specialOrder: "Nylon Fabric" },
  ]);
  assert.equal(out, "1A(LHF)/1A(RHF): Nylon Fabric · CSL: Rubber Wood Top");
});

test("a special every module has prints once, untagged", () => {
  assert.equal(
    combineSofaGroupSpecials([
      { productCode: "5531-2A(LHF)", specialOrder: "Bottom Fully Cover (2s); OTHER: Latex Seat" },
      { productCode: "5531-L(RHF)", specialOrder: "Bottom Fully Cover (2s); OTHER: Latex Seat" },
    ]),
    "Bottom Fully Cover (2s) · OTHER: Latex Seat",
  );
});

test("no specials → empty; blanks ignored", () => {
  assert.equal(combineSofaGroupSpecials([{ productCode: "5562-1A", specialOrder: "" }, { productCode: "5562-CSL", specialOrder: null }]), "");
  assert.equal(
    combineSofaGroupSpecials([{ productCode: "5562-1A", specialOrder: "" }, { productCode: "5562-CSL", specialOrder: "Rubber Wood Top" }]),
    "CSL: Rubber Wood Top",
  );
});

test("group key = parent doc + base model + fabric", () => {
  assert.equal(sofaGroupKey("so-1", "5562-CSL", "NICCA-06"), sofaGroupKey("so-1", "5562-1A(LHF)", "NICCA-06"));
  assert.notEqual(sofaGroupKey("so-1", "5562-CSL", "NICCA-06"), sofaGroupKey("so-1", "5562-CSL", "NICCA-07"));
  assert.equal(sofaGroupKey("", "5562-CSL", "X"), "");
});

test("Fab Cut row, its sticker and the API read the group special", () => {
  const core = readFileSync(new URL("../src/pages/production/baserows-core.ts", import.meta.url), "utf8");
  assert.match(core, /jc\.departmentCode === "FAB_CUT" && o\.groupSpecialOrder\) \|\| o\.specialOrder/);
  // The sticker is built from that row.
  const stickers = readFileSync(new URL("../src/lib/jobcard-stickers.ts", import.meta.url), "utf8");
  assert.match(stickers, /specialOrder: specialWords\(\w+\.specialOrder\)/);
  const helpers = readFileSync(new URL("../src/api/routes/production-orders/_helpers.ts", import.meta.url), "utf8");
  assert.match(helpers, /await attachSofaGroupSpecials\(db, pos/);
  // A stored list from before that field must not be shown: it goes by the shape's number.
  const list = readFileSync(new URL("../src/api/routes/production-orders/kept-list.ts", import.meta.url), "utf8");
  assert.match(list, /LINE_SHAPE = "v5"/);
  assert.match(list, /poListBodyHash\(LINE_SHAPE \+/);
});

test("a special-order code is shown as words, and words are left as they are", async () => {
  const { specialWords } = await import("../src/lib/special-order-surcharge.ts");
  assert.equal(specialWords("RUBBER_WOOD_TOP", []), "Rubber Wood Top");
  assert.equal(specialWords("Rubber Wood Top", []), "Rubber Wood Top");
});
