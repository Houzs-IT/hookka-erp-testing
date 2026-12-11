// ---------------------------------------------------------------------------
// quotation-pdf-removed-size.test.mjs — HK-0217 / BUG-2026-12-11-826.
//
// Quotation 300-2: Maintenance Sizes went from 43 to 36, but customer_products
// still held 43" prices. The customer price screen showed 32/36; the PDF
// appended a 43" column. Own file because the kv cache hydrates once per
// process (quotation-pdf-seat-heights.test.mjs hydrates a different list).
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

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
