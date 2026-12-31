// HK-0234: changing the options of a saved line keeps what is not an option:
// the typed "OTHER" text and a surcharge set by hand. Made-up prices.
import test from "node:test";
import assert from "node:assert/strict";
import { changeSpecials, parseSavedSpecials } from "../src/lib/specials-change.ts";

const cfg = [{ value: "Nylon Fabric", priceSen: 0 }, { value: "Wood Top", priceSen: 10000 }, { value: "Tall Legs", priceSen: 12000 }, { value: "No Side Panel", priceSen: -4000 }, { value: "Extend Down 5\"(1A)", priceSen: 4000 }];
const line = (more) => ({ specialOrder: "Nylon Fabric", specialOrderPriceSen: 0, unitPriceSen: 20000, quantity: 1, discountSen: 0, ...more });

test("an added option adds its price once, for every piece of the line, before the discount", () => {
  assert.deepEqual(changeSpecials(line({ quantity: 2, discountSen: 500 }), ["Nylon Fabric", "Wood Top"], cfg, false), {
    specialOrder: "Nylon Fabric; Wood Top", specialOrderPriceSen: 10000, unitPriceSen: 30000, lineTotalSen: 59500, changed: true,
  });
});

test("typed text stays, also with a comma in it, and so does a surcharge set by hand", () => {
  const saved = line({ specialOrder: "Wood Top; OTHER: longer, by 2 inch; soft", specialOrderPriceSen: 12500, unitPriceSen: 32500 });
  assert.deepEqual(parseSavedSpecials(saved.specialOrder, cfg), { options: ["Wood Top"], other: "OTHER: longer, by 2 inch; soft" });
  assert.deepEqual(changeSpecials(saved, [], cfg, false), {
    specialOrder: "OTHER: longer, by 2 inch; soft", specialOrderPriceSen: 2500, unitPriceSen: 22500, lineTotalSen: 22500, changed: true,
  });
});

test("removing an option that was never charged does not lower the price", () => {
  assert.equal(changeSpecials(line({ specialOrder: "Wood Top" }), [], cfg, false).unitPriceSen, 20000);
});

test("an option saved as its code reads as its name", () => {
  assert.deepEqual(parseSavedSpecials("EXTEND_DOWN_5_1A_, Nylon Fabric", cfg).options, ["Extend Down 5\"(1A)", "Nylon Fabric"]);
});

test("a service order takes the option at no charge", () => {
  const got = changeSpecials(line(), ["Wood Top"], cfg, true);
  assert.deepEqual([got.specialOrder, got.unitPriceSen], ["Wood Top", 20000]);
});

test("swapping an option that was never charged charges the new one in full", () => {
  assert.equal(changeSpecials(line({ specialOrder: "Wood Top" }), ["Tall Legs"], cfg, false).unitPriceSen, 32000);
});

test("an option that lowers the price does so, and stays when a free one is added", () => {
  assert.equal(changeSpecials(line(), ["Nylon Fabric", "No Side Panel"], cfg, false).unitPriceSen, 16000);
  const cheaper = line({ specialOrder: "No Side Panel", specialOrderPriceSen: -4000, unitPriceSen: 16000 });
  assert.equal(changeSpecials(cheaper, ["No Side Panel", "Nylon Fabric"], cfg, false).unitPriceSen, 16000);
  assert.equal(changeSpecials(cheaper, [], cfg, false).unitPriceSen, 20000);
});

test("an option the phone form added after the typed text is read as an option", () => {
  assert.deepEqual(parseSavedSpecials("OTHER: longer, by 2 inch, Wood Top", cfg), { options: ["Wood Top"], other: "OTHER: longer, by 2 inch" });
});

test("a word that only ends in \"other:\" is not the typed text", () => {
  assert.deepEqual(parseSavedSpecials("Another: x; Wood Top", cfg), { options: ["Another: x", "Wood Top"], other: "" });
});

test("the same options in another order are no change", () => {
  const saved = line({ specialOrder: "Nylon Fabric; Wood Top" });
  assert.equal(changeSpecials(saved, ["Wood Top", "Nylon Fabric"], cfg, false).changed, false);
  assert.equal(changeSpecials(saved, ["Wood Top"], cfg, false).changed, true);
});

test("a charge typed by hand stays when an option that was never charged, or was charged less, is taken off", () => {
  const typed = { specialOrder: "Wood Top; OTHER: rail", customSpecials: [{ description: "rail", surchargeSen: 2500 }] };
  assert.equal(changeSpecials(line({ ...typed, specialOrderPriceSen: 2500, unitPriceSen: 22500 }), [], cfg, false).unitPriceSen, 22500);
  assert.equal(changeSpecials(line({ ...typed, specialOrderPriceSen: 10500, unitPriceSen: 30500 }), [], cfg, false).unitPriceSen, 22500);
});

test("with every option off and nothing typed, no option charge is left, also when the price list has moved since", () => {
  const charged = (specialOrder, specialOrderPriceSen) => line({ specialOrder, specialOrderPriceSen, unitPriceSen: 20000 + specialOrderPriceSen });
  assert.equal(changeSpecials(charged("Wood Top", 12000), [], cfg, false).unitPriceSen, 20000, "charged at an older, higher price");
  assert.equal(changeSpecials(charged("Gone From The List", 12000), [], cfg, false).unitPriceSen, 20000);
  assert.equal(changeSpecials(charged("No Side Panel", -5000), [], cfg, false).unitPriceSen, 20000);
  assert.equal(changeSpecials(charged("No Side Panel", 0), [], cfg, false).unitPriceSen, 20000, "a price cut that was never given");
  assert.equal(changeSpecials(charged("Wood Top", 12000), ["Tall Legs"], cfg, false).unitPriceSen, 32000, "swapped");
  assert.equal(changeSpecials(charged("", 5000), ["Wood Top"], cfg, false).unitPriceSen, 35000, "a hand-set charge on a line with no option stays");
});
