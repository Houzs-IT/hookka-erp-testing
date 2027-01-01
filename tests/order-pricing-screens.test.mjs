// Screen-side pricing parity — BUG-2026-11-30-641 (CO create ignored customer
// prices), -645 (combo rules as of today vs order date), -646 (combo preview
// used post-discount totals), -648 (tier-blind screens, cost as selling price).
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
try { register("tsx/esm", pathToFileURL("./")); } catch { /* native strip */ }

const read = (f) => readFileSync(resolve(process.cwd(), f), "utf8");
const { tieredLineBasePriceSen } = await import(
  pathToFileURL(resolve(process.cwd(), "src/lib/order-line-tier-price.ts")).href
);

const PROD_SOFA = {
  basePriceSen: 90000,
  seatHeightPrices: [
    { height: "28", priceSen: 110000, tier: "PRICE_2" },
    { height: "28", priceSen: 100000, tier: "PRICE_1" },
  ],
};

test("screen helper: sofa (height, tier), customer list first", () => {
  const p1 = { sofaPriceTier: "PRICE_1" };
  assert.equal(tieredLineBasePriceSen({ category: "SOFA", fabric: p1, seatHeight: "28", customer: null, master: PROD_SOFA }), 100000);
  const cust = { seatHeightPrices: [{ height: "28", priceSen: 95000, tier: "PRICE_1" }] };
  assert.equal(tieredLineBasePriceSen({ category: "SOFA", fabric: p1, seatHeight: "28", customer: cust, master: PROD_SOFA }), 95000);
});

test("screen helper: bedframe Price 1 / 2 / 3, never cost", () => {
  const master = { basePriceSen: 70000, price1Sen: 64000, costPriceSen: 40000 };
  const t = (tier) => tieredLineBasePriceSen({ category: "BEDFRAME", fabric: { bedframePriceTier: tier }, seatHeight: "", customer: null, master });
  assert.equal(t("PRICE_1"), 64000);
  assert.equal(t("PRICE_2"), 70000);
  assert.equal(t("PRICE_3"), 77000);
  assert.equal(tieredLineBasePriceSen({ category: "BEDFRAME", fabric: null, seatHeight: "", customer: null, master: { costPriceSen: 40000 } }), null);
});

test("no line editor seeds a selling price from costPriceSen", () => {
  for (const f of ["src/pages/sales/create.tsx", "src/pages/sales/edit.tsx", "src/pages/consignment/create.tsx", "src/pages/consignment/edit.tsx"]) {
    const src = read(f);
    assert.ok(!/basePriceSen \|\| prod\.costPriceSen|priceSen = prod\.costPriceSen|basePriceSen: prod\.costPriceSen/.test(src), f);
  }
});

test("CO create loads the customer price list and prices tier-aware", () => {
  const src = read("src/pages/consignment/create.tsx");
  assert.match(src, /\/api\/customer-products\?customerId=/);
  assert.match(src, /tieredLineBasePriceSen\(/);
});

test("sales + CO edit screens re-price on fabric change", () => {
  for (const f of ["src/pages/sales/edit.tsx", "src/pages/consignment/edit.tsx"]) {
    const src = read(f);
    const i = src.indexOf("const selectFabric");
    assert.ok(i > 0, f);
    assert.match(src.slice(i, i + 900), /tierBaseFor\(/, f);
  }
});

test("combo preview checks + distributes on base prices with the server's own function", () => {
  // No line discount and no surcharge in it: both come after the set price.
  const src = read("src/pages/sales/create.tsx");
  assert.match(src, /subsetSum = best\.subset\.reduce\(\(s, g\) => s \+ setBaseTotalSen\(g\), 0\)/);
  assert.match(src, /baseTotalSen: setBaseTotalSen\(l\)/);
  const combo = read("src/api/lib/sofa-combo.ts");
  assert.match(combo, /subsetSum = best\.subset\.reduce\(\(s, g\) => s \+ setBaseTotalSen\(g\), 0\)/);
  assert.match(combo, /return calculateLineTotal\(l\.basePriceSen, l\.quantity\);/);
});

test("combo rules load as of the ORDER date on SO + CO create and edit", () => {
  const pass = read("src/api/lib/sofa-combo-pass.ts");
  assert.match(pass, /asOf\?: string/);
  assert.ok((read("src/api/routes/sales-orders.ts").match(/runSofaComboPass\([^)]*priceAsOf\)/g) ?? []).length === 2);
  assert.ok((read("src/api/routes/consignment-orders.ts").match(/runSofaComboPass\([^)]*(coPostAsOf|coPutAsOf)/g) ?? []).length === 2);
});

test("runSofaComboPass binds the order date (not today) when loading rules", async () => {
  const { runSofaComboPass } = await import(
    pathToFileURL(resolve(process.cwd(), "src/api/lib/sofa-combo-pass.ts")).href
  );
  const binds = [];
  const db = {
    prepare: (sql) => ({
      bind: (...args) => {
        if (/sofa_combo_rules/.test(sql)) binds.push(args);
        return { all: async () => ({ results: [] }), first: async () => null };
      },
    }),
  };
  const line = (id) => ({
    id, productId: `p-${id}`, productCode: `M-${id}`, itemCategory: "SOFA", sizeCode: "28",
    sizeLabel: "28", fabricCode: "F1", quantity: 1, basePriceSen: 1000, divanPriceSen: 0,
    legPriceSen: 0, specialOrderPriceSen: 0, unitPriceSen: 1000, lineTotalSen: 1000,
  });
  await runSofaComboPass(db, "cust-1", [line("a"), line("b")], [{}, {}], "2026-03-15");
  assert.deepEqual(binds[0], ["cust-1", "2026-03-15"]);
});
