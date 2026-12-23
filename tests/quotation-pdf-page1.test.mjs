// quotation-pdf-page1.test.mjs — BUG-2026-11-30: a customer whose price
// list is sofa-only (300-2, 2990 HOME) got a page 1 holding only the
// letterhead + Bill To, because SOFA always started on a fresh page.
// The SOFA page break exists so bedframe pages can be detached — it must
// only fire when BEDFRAME rows came first. Renders the real generator.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
register("./tests/_asset-loader.mjs", pathToFileURL("./"));

const { default: gen } = await import("../src/lib/generate-customer-quotation-pdf-v2.ts");

const customer = { id: "c1", code: "300-2", name: "2990 HOME SDN BHD", address: "Balakong", phone: null, email: null };
const sofa = (code) => ({ productId: code, code, name: `SOFA ${code}`, category: "SOFA", sizeCode: null, sizeLabel: null,
  basePriceSen: null, price1Sen: null, seatHeightPrices: [{ height: '24"', priceSen: 80500, tier: "PRICE_2" }] });
const bed = { productId: "b1", code: "1003-Q", name: "BEDFRAME 1003 Q", category: "BEDFRAME", sizeCode: "Q", sizeLabel: "Queen",
  basePriceSen: 50000, price1Sen: 50000, seatHeightPrices: [] };
const env = (products) => ({ customer, asOf: "2026-11-26", products, sofaCombos: [],
  maintenanceConfig: { master: null, masterEffectiveFrom: null, customer: null, customerEffectiveFrom: null } });
// PDF text operators escape parentheses ("(SOFA  \(2\)) Tj"); unescape them.
const pageText = (doc, n) => doc.internal.pages[n].join("\n").replace(/\\([()])/g, "$1");

test("sofa-only quotation starts the sofa table on page 1", () => {
  const doc = gen(env([sofa("5576-1S"), sofa("5576-2S")]));
  assert.match(pageText(doc, 1), /SOFA  \(2\)/);
});

test("bedframe + sofa still puts SOFA on its own page", () => {
  const doc = gen(env([bed, sofa("5576-1S")]));
  assert.doesNotMatch(pageText(doc, 1), /SOFA  \(1\)/);
  assert.match(pageText(doc, 2), /SOFA  \(1\)/);
});

// Owner 2026-11-30: picking only sofa models must not print the bedframe
// surcharge tables (Divan Heights …) in Customer Maintenance Config.
const maint = { master: { divanHeights: [{ value: '10"', priceSen: 5500 }], sofaLegHeights: [{ value: '6"', priceSen: 3000 }], fabrics: ["PC151"] },
  masterEffectiveFrom: "2026-05-05", customer: null, customerEffectiveFrom: null };
const allText = (doc) => Array.from({ length: doc.getNumberOfPages() }, (_, i) => pageText(doc, i + 1)).join("\n");

test("sofa-only quotation leaves out the Bedframe maintenance block", () => {
  const t = allText(gen({ ...env([sofa("5576-1S")]), maintenanceConfig: maint }));
  assert.doesNotMatch(t, /Divan Heights/);
  assert.match(t, /\(Sofa\) Tj/);
  assert.match(t, /\(Common\) Tj/);
});

test("bedframe-only quotation leaves out the Sofa maintenance block", () => {
  const t = allText(gen({ ...env([bed]), maintenanceConfig: maint }));
  assert.match(t, /Divan Heights/);
  assert.doesNotMatch(t, /\(Sofa\) Tj/);
});
