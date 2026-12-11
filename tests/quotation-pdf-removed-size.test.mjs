// ---------------------------------------------------------------------------
// quotation-pdf-removed-size.test.mjs — BUG-2026-12-11-826.
// Own file because the kv cache hydrates once per process, and
// quotation-pdf-seat-heights.test.mjs hydrates a different Sizes list.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
register("./tests/_asset-loader.mjs", pathToFileURL("./"));

const { default: gen, seatHeightColumns } = await import("../src/lib/generate-customer-quotation-pdf-v2.ts");
const { fetchVariantsConfig } = await import("../src/lib/kv-config.ts");

const customer = { id: "c1", code: "300-2", name: "TEST CUSTOMER", address: null, phone: null, email: null };
const env = (products) => ({ customer, asOf: "2026-12-10", products, sofaCombos: [],
  maintenanceConfig: { master: null, masterEffectiveFrom: null, customer: null, customerEffectiveFrom: null } });
const allText = (doc) =>
  Array.from({ length: doc.getNumberOfPages() }, (_, i) => doc.internal.pages[i + 1].join("\n"))
    .join("\n").replace(/\\([()])/g, "$1");

test("a size removed from Maintenance Sizes is not printed, though old prices for it remain", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ success: true, data: { sofaSizes: ["32", "36"] } }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  try {
    await fetchVariantsConfig();
  } finally {
    globalThis.fetch = realFetch;
  }
  const p = {
    productId: "8213-1NA", code: "8213-1NA", name: "SOFA 8213 1NA", category: "SOFA",
    sizeCode: null, sizeLabel: null, basePriceSen: null, price1Sen: null,
    seatHeightPrices: [
      { height: "32", priceSen: 46000, tier: "PRICE_2" },
      { height: "36", priceSen: 56000, tier: "PRICE_2" },
      { height: '43"', priceSen: 84100, tier: "PRICE_2" },
    ],
  };
  assert.deepEqual(seatHeightColumns([p]), ["32", "36"]);
  const t = allText(gen(env([p])));
  assert.match(t, /560\.00/);
  assert.doesNotMatch(t, /43"/);
  assert.doesNotMatch(t, /841\.00/);
});

test("every quotation export stops when Maintenance Sizes did not load (BUG-CLASSES C15 row 9)", () => {
  const src = readFileSync("src/pages/customers.tsx", "utf8");
  const builds = (src.match(/await import\(\s*"@\/lib\/generate-customer-quotation-pdf-v2"\s*\)/g) ?? []).length;
  const guarded = src.match(/if \(!\(await fetchVariantsConfig\(\)\)\) throw /g) ?? [];
  assert.ok(builds > 0, "no quotation export found in customers.tsx");
  assert.equal(guarded.length, builds, "an Export handler builds the PDF without checking that Sizes loaded");
});
