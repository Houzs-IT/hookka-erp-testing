// ---------------------------------------------------------------------------
// quotation-pdf-seat-heights.test.mjs — BUG-2026-11-30-634 + BUG-2026-11-30-636.
//
// 634: the quotation PDF computed its sofa seat-height columns ONCE at module
// import, so Maintenance Sizes that hydrated later never reached the PDF; and
// a priced height missing from Maintenance Sizes was dropped silently.
// 636: a sofa SKU with a base price but no seat-height prices was skipped yet
// still counted in the model's "(n)" header.
// Renders the real generator (same loaders as quotation-pdf-page1.test.mjs).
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

const customer = { id: "c1", code: "300-9", name: "TEST CUSTOMER", address: null, phone: null, email: null };
const sofa = (code, seatHeightPrices, basePriceSen = null) => ({
  productId: code, code, name: `SOFA ${code}`, category: "SOFA", sizeCode: null, sizeLabel: null,
  basePriceSen, price1Sen: null, seatHeightPrices,
});
const env = (products) => ({ customer, asOf: "2026-11-30", products, sofaCombos: [],
  maintenanceConfig: { master: null, masterEffectiveFrom: null, customer: null, customerEffectiveFrom: null } });
const allText = (doc) =>
  Array.from({ length: doc.getNumberOfPages() }, (_, i) => doc.internal.pages[i + 1].join("\n"))
    .join("\n").replace(/\\([()])/g, "$1");

test("with no Maintenance Sizes list, a priced height outside the fallback still gets a column", () => {
  const p = sofa("5576-1S", [
    { height: '28"', priceSen: 80000, tier: "PRICE_2" },
    { height: "41", priceSen: 99100, tier: "PRICE_2" },
  ]);
  const cols = seatHeightColumns([p]);
  assert.ok(cols.includes("41"), `41 must be appended, got ${cols}`);
  assert.equal(cols[cols.length - 1], "41");
  const t = allText(gen(env([p])));
  assert.match(t, /41"/);
  assert.match(t, /991\.00/, "the 41\" price must be printed, not dropped");
});

test("seat heights are read at generation time, not at import", async () => {
  // Hydrate the kv cache AFTER the generator module was imported.
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ success: true, data: { sofaSizes: ["24", "27"] } }), {
      status: 200, headers: { "content-type": "application/json" },
    });
  try {
    await fetchVariantsConfig();
  } finally {
    globalThis.fetch = realFetch;
  }
  const cols = seatHeightColumns([]);
  assert.deepEqual(cols, ["24", "27"]);
  const t = allText(gen(env([sofa("5576-2S", [{ height: "27", priceSen: 77700, tier: "PRICE_2" }])])));
  assert.match(t, /27"/);
  assert.match(t, /777\.00/);
});

test("BUG-636: a base-price-only sofa SKU is printed with its base price", () => {
  const t = allText(gen(env([
    sofa("5590-1S", [{ height: "24", priceSen: 50000, tier: "PRICE_2" }]),
    sofa("5590-STOOL", [], 23400),
  ])));
  assert.match(t, /SOFA 5590-STOOL/);
  assert.match(t, /Base Price/);
  assert.match(t, /234\.00/);
  assert.match(t, /5590  \(2\)/, "model header counts only what is printed — both rows here");
});

test("no module-level SEAT_HEIGHTS constant is left", () => {
  const src = readFileSync(new URL("../src/lib/generate-customer-quotation-pdf-v2.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /^const SEAT_HEIGHTS = /m);
  assert.match(src, /const SEAT_HEIGHTS = seatHeightColumns\(products\);/);
});
