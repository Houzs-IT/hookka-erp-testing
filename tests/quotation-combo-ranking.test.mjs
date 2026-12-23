// ---------------------------------------------------------------------------
// quotation-combo-ranking.test.mjs — BUG-2026-11-30-631 + BUG-2026-11-30-635.
//
// 631: the customer quotation let a customer combo hide a Master combo only on
// an EXACT fabric-tier match, while Sales-Order pricing (applySofaCombos) ranks
// customer+tier > customer+ANY > master+tier > master+ANY. A customer ANY rule
// therefore left Master P1/P2/P3 rows printed at prices no order would charge.
// Both now use ONE ranking helper exported from src/api/lib/sofa-combo.ts.
//
// 635: with "All models" the envelope listed Master combos for base models the
// customer is not assigned; it is now limited like the Sofa Combos panel.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* native type-stripping on Node 22+ */
}

const { isMasterComboShadowed, comboRulePriority, comboShapeKey, applySofaCombos } =
  await import(pathToFileURL(resolve(process.cwd(), "src/api/lib/sofa-combo.ts")).href);

const CUST = "cust-1";
const rule = (over) => ({
  baseModel: "5530",
  componentSizes: [["2A(LHF)"], ["L(RHF)"]],
  fabricTier: "ANY",
  customerId: null,
  pricesByHeight: { 28: 200000 },
  effectiveFrom: "2026-01-01",
  ...over,
});

test("a customer ANY rule shadows Master rules of every tier for the same shape", () => {
  const cust = [rule({ customerId: CUST, fabricTier: "ANY" })];
  for (const t of ["PRICE_1", "PRICE_2", "PRICE_3", "ANY"]) {
    assert.equal(isMasterComboShadowed(rule({ fabricTier: t }), cust, CUST), true, t);
  }
});

test("a customer P1 rule shadows Master P1 but NOT Master ANY (it still prices P2/P3)", () => {
  const cust = [rule({ customerId: CUST, fabricTier: "PRICE_1" })];
  assert.equal(isMasterComboShadowed(rule({ fabricTier: "PRICE_1" }), cust, CUST), true);
  assert.equal(isMasterComboShadowed(rule({ fabricTier: "PRICE_2" }), cust, CUST), false);
  assert.equal(isMasterComboShadowed(rule({ fabricTier: "ANY" }), cust, CUST), false);
});

test("customer P1+P2+P3 together shadow Master ANY", () => {
  const cust = ["PRICE_1", "PRICE_2", "PRICE_3"].map((t) => rule({ customerId: CUST, fabricTier: t }));
  assert.equal(isMasterComboShadowed(rule({ fabricTier: "ANY" }), cust, CUST), true);
});

test("different shape, model, or another customer's rule never shadows", () => {
  const m = rule({ fabricTier: "PRICE_1" });
  assert.equal(isMasterComboShadowed(m, [rule({ customerId: CUST, componentSizes: [["1A"]] })], CUST), false);
  assert.equal(isMasterComboShadowed(m, [rule({ customerId: CUST, baseModel: "5535" })], CUST), false);
  assert.equal(isMasterComboShadowed(m, [rule({ customerId: "other" })], CUST), false);
});

test("shape key ignores group order and legacy flat shape", () => {
  assert.equal(comboShapeKey([["L(RHF)"], ["2A(LHF)"]]), comboShapeKey(["2A(LHF)", "L(RHF)"]));
  assert.equal(comboShapeKey('[["2A(LHF)"],["L(RHF)"]]'), comboShapeKey([["L(RHF)"], ["2A(LHF)"]]));
});

test("the ranking matches what applySofaCombos actually charges", () => {
  // Customer ANY @ RM1,500 vs Master P2 @ RM1,000 — SO must use the customer rule.
  assert.ok(comboRulePriority({ customerId: CUST, fabricTier: "ANY" }, CUST, "PRICE_2") >
    comboRulePriority({ customerId: null, fabricTier: "PRICE_2" }, CUST, "PRICE_2"));
  const line = (key, sizeCode) => ({
    key, itemCategory: "SOFA", baseModel: "5530", sizeCode, seatHeight: "28", fabricCode: "F1",
    fabricTier: "PRICE_2", basePriceSen: 100000, divanPriceSen: 0, legPriceSen: 0,
    totalHeightPriceSen: 0, specialOrderPriceSen: 0, quantity: 1,
  });
  const res = applySofaCombos(
    [line("a", "2A(LHF)"), line("b", "L(RHF)")],
    [
      rule({ fabricTier: "PRICE_2", pricesByHeight: { 28: 100000 } }),
      rule({ customerId: CUST, fabricTier: "ANY", pricesByHeight: { 28: 150000 } }),
    ],
    { customerId: CUST, todayDateStr: "2026-11-30" },
  );
  assert.equal(res.matches[0].comboTotalSen, 150000);
  assert.equal(res.matches[0].customerSpecific, true);
});

const endpoint = readFileSync(new URL("../src/api/routes/customer-quotation.ts", import.meta.url), "utf8");
const lib = readFileSync(new URL("../src/api/lib/sofa-combo.ts", import.meta.url), "utf8");

test("quotation + SO pricing share the ranking helper (no second copy)", () => {
  assert.match(endpoint, /import \{ isMasterComboShadowed \} from "\.\.\/lib\/sofa-combo"/);
  assert.match(endpoint, /!isMasterComboShadowed\(r, customerRules, customerId\)/);
  assert.doesNotMatch(endpoint, /existing\.customerId === null && r\.customerId !== null/,
    "the old exact-tier-only supersede must be gone");
  assert.match(lib, /comboRulePriority\(r, customerId, groupTier\)/,
    "applySofaCombos must rank through the exported helper");
});

test("BUG-635: Master combos are limited to the customer's assigned base models", () => {
  assert.match(endpoint, /const assignedBaseModels = new Set\(/);
  assert.match(endpoint, /assignedBaseModels\.has\(r\.baseModel\)/);
});
