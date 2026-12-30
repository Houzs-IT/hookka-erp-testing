// Owner 2026-12-29 「date different?」: PL-2612-044 stood in the list with 23/12/2026
// and its paper said 29 Dec 2026, the day it was printed. A saved document carries its
// own date, whichever day it is printed.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
register("./tests/_asset-loader.mjs", pathToFileURL("./"));
const { jsPDF } = await import("jspdf");
const { renderPackingSummary } = await import("../src/lib/generate-do-pdf.ts");
const { fmtDate } = await import("../src/lib/pdf-utils.ts");

const MADE = "2026-03-10T04:00:00.000Z";
const manifestLine = (madeOn) => {
  const doc = new jsPDF({ unit: "mm", format: "a4", compress: false });
  const order = { id: "d1", doNo: "DO-1", customerName: "Cust", hubName: "KL", items: [{ id: "a", productCode: "X", productName: "X", quantity: 1 }] };
  renderPackingSummary(doc, [order], "PL-1", {}, undefined, false, madeOn);
  return [...doc.output().matchAll(/\(((?:\\.|[^\\)])*)\) Tj/g)].map((m) => m[1]).find((t) => t.includes("Delivery Run Manifest"));
};

test("a saved packing list prints the day it was made, not the day it is printed", () => {
  assert.ok(manifestLine(MADE).endsWith(fmtDate(MADE)), manifestLine(MADE));
  assert.ok(manifestLine().endsWith(fmtDate(new Date().toISOString())), "one not saved yet has today");
});

test("every reprint hands the document's own date to its paper", () => {
  const src = (p) => readFileSync(p, "utf8");
  assert.match(src("src/pages/delivery/index.tsx"), /generateConsolidatedDoPdf\([\s\S]{0,300}?pl\.createdAt,\s*\)/);
  assert.match(src("src/pages/consignment/note.tsx"), /printCnPackingList\(rows\.map\(buildCnPdfData\), pl\.createdAt\)/);
  assert.match(src("src/pages/delivery-returns/detail.tsx"), /returnedOn: dr\.returnedAt,/);
  assert.doesNotMatch(src("src/lib/generate-delivery-return-pdf.ts"), /new Date\(\)/);
});
