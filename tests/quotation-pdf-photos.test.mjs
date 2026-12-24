// Owner 2026-12-24: the customer price list has no Description column and shows
// each model's photo from Products -> Catalog. Renders the real generator.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
register("./tests/_asset-loader.mjs", pathToFileURL("./"));

const { default: gen } = await import("../src/lib/generate-customer-quotation-pdf-v2.ts");
const { coverFiles } = await import("../src/lib/model-photos.ts");

const JPEG = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/APn+v//Z";
const photo = { dataUrl: JPEG, width: 480, height: 320 };
const row = (category, code, extra = {}) => ({ productId: code, code, name: `NAMEOF ${code}`, category, sizeCode: null, sizeLabel: "5FT",
  basePriceSen: 42500, price1Sen: null, seatHeightPrices: [], ...extra });
const beds = (model, n) => Array.from({ length: n }, (_, i) => row("BEDFRAME", `${model}-(${100 + i})`));
const env = (products, photos) => ({ customer: { id: "c1", code: "300-1", name: "TEST CUSTOMER", address: null, phone: null, email: null },
  asOf: "2026-12-24", products, photos, sofaCombos: [],
  maintenanceConfig: { master: null, masterEffectiveFrom: null, customer: null, customerEffectiveFrom: null } });
const pages = (doc) => Array.from({ length: doc.getNumberOfPages() }, (_, i) => doc.internal.pages[i + 1].join("\n").replace(/\\([()])/g, "$1"));
const images = (text) => (text.match(/\/I\d+ Do/g) ?? []).length;
// The letterhead logo is an image too: count only what the photos add.
const photosDrawn = (rows, photos) => images(pages(gen(env(rows, photos))).join("\n")) - images(pages(gen(env(rows, {}))).join("\n"));

const sofa = row("SOFA", "5531-1A(LHF)", { basePriceSen: null, seatHeightPrices: [{ height: "24", priceSen: 80500, tier: "PRICE_2" }] });

test("no Description column and no product name; codes and prices stay", () => {
  const text = pages(gen(env([...beds("1005", 2), sofa, row("ACCESSORY", "BC01")], {}))).join("\n");
  assert.doesNotMatch(text, /Description|NAMEOF/);
  for (const want of ["1005-(100)", "5531-1A(LHF)", "BC01", "RM 425.00", "805.00"]) assert.ok(text.includes(want), want);
});

test("one photo per model, shared by its versions; No photo where there is none", () => {
  const rows = [...beds("1005", 2), row("BEDFRAME", "1005(HF)(W)-(Q)"), row("BEDFRAME", "2008-(Q)"), sofa, row("ACCESSORY", "BC01")];
  const photos = { 1005: photo, 5531: photo, BC01: photo };
  const text = pages(gen(env(rows, photos))).join("\n");
  assert.equal(photosDrawn(rows, photos), 3);
  assert.equal((text.match(/No photo/g) ?? []).length, 1);
});

test("every row is printed when a model runs over the page", () => {
  const rows = [...beds("1005", 60), ...beds("1007", 3)], photos = { 1005: photo, 1007: photo };
  const text = pages(gen(env(rows, photos))).join("\n");
  for (const p of rows) assert.ok(text.includes(p.code), p.code);
  assert.equal(photosDrawn(rows, photos), 2);
});

test("the cover is the lowest sort order, then the newest; other models and files are left out", () => {
  const f = (id, resourceId, sortOrder, uploadedAt, contentType = "image/jpeg") => ({ id, resourceId, sortOrder, uploadedAt, contentType });
  const got = coverFiles([
    f("old", "1005", null, "2026-01-01"), f("new", "1005", null, "2026-05-01"), f("a", "1007", 1, "2026-05-01"),
    f("b", "1007", 0, "2026-01-01"), f("pdf", "1009", 0, "2026-01-01", "application/pdf"), f("x", "9999", 0, "2026-01-01"),
  ], ["1005", "1007", "1009"]);
  assert.deepEqual([...got], [["1007", "b"], ["1005", "new"]]);
});
