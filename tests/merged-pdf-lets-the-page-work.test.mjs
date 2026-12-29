// "Download PDF" over many documents: the page gets a turn after each one, all pages come
// in order, and a builder that gives nothing is left out.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { PDFDocument } from "pdf-lib";
import { downloadMergedPdf } from "../src/lib/merge-pdf.ts";

const { jsPDF } = createRequire(import.meta.url)("jspdf");

test("many documents, one file, and turns for the page in between", async (t) => {
  let blob;
  const link = { click() {}, remove() {} };
  t.mock.method(URL, "createObjectURL", (b) => { blob = b; return "blob:x"; });
  globalThis.document = { createElement: () => link, body: { appendChild() {} } };
  t.after(() => { delete globalThis.document; });
  let turns = 0;
  let open = true;
  const page = (async () => { while (open) { await new Promise((r) => setImmediate(r)); turns += 1; } })();
  const seen = [];
  const build = (w) => () => { seen.push(turns); return w ? new jsPDF({ unit: "pt", format: [w, 300] }) : undefined; };
  await downloadMergedPdf([build(100), build(110), build(0), build(120)], "All.pdf");
  open = false;
  await page;
  assert.equal(link.download, "All.pdf");
  assert.ok(seen.at(-1) > seen[0], `turns seen by each document: ${seen}`);
  const file = await PDFDocument.load(await blob.arrayBuffer());
  assert.deepEqual(file.getPages().map((p) => Math.round(p.getWidth())), [100, 110, 120]);
});
