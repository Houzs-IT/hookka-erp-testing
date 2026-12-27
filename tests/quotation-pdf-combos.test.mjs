// Owner 2026-12-28: a sofa model's combos stand under its compartments in the
// customer quotation, not in a section of their own at the end. Renders the real
// generator. Made-up prices.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
register("./tests/_asset-loader.mjs", pathToFileURL("./"));
const { default: gen } = await import("../src/lib/generate-customer-quotation-pdf-v2.ts");

const piece = (code, prices) => ({ productId: code, code, name: code, category: "SOFA", sizeCode: null, sizeLabel: null, basePriceSen: null, price1Sen: null,
  seatHeightPrices: Object.entries(prices).map(([height, priceSen]) => ({ height, priceSen, tier: "PRICE_2" })) });
const combo = (baseModel, componentSizes, pricesByHeight, customerName = null) => ({ id: `${baseModel}-${JSON.stringify(componentSizes)}`, baseModel, componentSizes,
  fabricTier: "PRICE_2", pricesByHeight, effectiveFrom: "2026-01-01", customerName });
const SET = [["2A(LHF)", "2A(RHF)"], ["L(LHF)", "L(RHF)"]];
const env = (products, sofaCombos) => ({ customer: { id: "c1", code: "300-1", name: "TEST CUSTOMER", address: null, phone: null, email: null },
  asOf: "2026-12-28", products, sofaCombos, maintenanceConfig: { master: null, masterEffectiveFrom: null, customer: null, customerEffectiveFrom: null } });
const textOf = (products, combos) => {
  const doc = gen(env(products, combos));
  return Array.from({ length: doc.getNumberOfPages() }, (_, i) => doc.internal.pages[i + 1].join("\n")).join("\n").replace(/\\([()])/g, "$1");
};
const count = (text, word) => text.split(word).length - 1;

test("the combos of a model stand between its compartments and the next model", () => {
  const text = textOf(
    [piece("5531-2A(LHF)", { 24: 111100 }), piece("5535-2A(LHF)", { 24: 222200 })],
    [combo("5535", SET, { 24: 444400 }), combo("5531", SET, { 24: 333300 })],
  );
  const order = ["1,111.00", "3,333.00", "2,222.00", "4,444.00"].map((p) => text.indexOf(`(${p})`));
  assert.ok(order.every((i) => i > 0), String(order));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.equal(count(text, "Sofa Combos (1)"), 2);
  assert.doesNotMatch(text, /Customer-scoped overrides/, "no section of their own as well");
  assert.ok(text.includes("2A(LHF/RHF) +") && text.includes("L(LHF/RHF)"));
});

test("every combo price is printed once: also one for a model without compartments and a seat size only a combo has", () => {
  const text = textOf(
    [piece("5531-2A(LHF)", { 24: 111100 })],
    [combo("5531", SET, { 24: 333300, 99: 555500 }), combo("5531", [["3S"]], { 24: 121200 }, "TEST CUSTOMER"), combo("5539", SET, { 28: 666600 })],
  );
  for (const p of ["1,111.00", "3,333.00", "5,555.00", "1,212.00", "6,666.00"]) assert.equal(count(text, p), 1, p);
  assert.ok(text.indexOf("1,212.00") < text.indexOf("3,333.00"), "cheapest first");
  assert.ok(text.indexOf("Customer-scoped overrides") > text.indexOf("3,333.00"), "the leftover model keeps the section at the end");
});

test("a model without combos is printed as before", () => {
  const text = textOf([piece("5531-2A(LHF)", { 24: 111100 })], [combo("5539", SET, { 24: 333300 })]);
  assert.equal(count(text, "Sofa Combos ("), 1);
});
