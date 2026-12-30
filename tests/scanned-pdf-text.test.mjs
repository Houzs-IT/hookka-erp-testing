// BUG-2026-12-29-112418: without its decoder file, pdf.js draws a scanned page with the words missing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { createCanvas } from "@napi-rs/canvas";
import { PDFDocument, PDFName } from "pdf-lib";

register("./tests/_url-loader.mjs", pathToFileURL("./"));
const { openPdf } = await import("../src/lib/open-pdf.ts");

// A made-up 64 x 64 layer: a black square from 16 to 47, white around it.
const SQUARE = {
  JBIG2Decode: "AAAAADAAAQAAABMAAABAAAAAQAAAAAAAAAAAAAAAAAAAASYAAQAAADQAAABAAAAAQAAAAAAAAAAAAAEmoHhv/////ILjf////////////////////4/////wAQAQ",
  CCITTFaxDecode: "JqB4b/////yC43////////////////////+P////8AEAEA==",
};

async function scannedPage(filter) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([64, 64]);
  const words = doc.context.stream(Buffer.from(SQUARE[filter], "base64"), {
    Type: "XObject", Subtype: "Image", ImageMask: true, Width: 64, Height: 64, BitsPerComponent: 1, Decode: [1, 0], Filter: filter,
    ...(filter === "CCITTFaxDecode" && { DecodeParms: { K: -1, Columns: 64, Rows: 64 } }),
  });
  page.node.setXObject(PDFName.of("Words"), doc.context.register(words));
  page.node.addContentStream(doc.context.register(doc.context.stream("q 64 0 0 64 0 0 cm /Words Do Q")));
  return (await doc.save()).buffer;
}

for (const filter of Object.keys(SQUARE)) {
  test(`the ${filter} words of a scanned page are drawn`, async () => {
    const pdf = await openPdf(await scannedPage(filter));
    const page = await pdf.getPage(1);
    const canvas = createCanvas(64, 64);
    const canvasContext = canvas.getContext("2d");
    await page.render({ canvasContext, canvas, viewport: page.getViewport({ scale: 1 }) }).promise;
    const red = (x, y) => canvasContext.getImageData(x, y, 1, 1).data[0];
    assert.deepEqual({ square: red(32, 32), paper: red(4, 4) }, { square: 0, paper: 255 });
  });
}

for (const [what, reply] of [
  ["is missing", () => new Response("not found", { status: 404 })],
  ["comes back as a web page", () => new Response("<!doctype html>")],
]) {
  test(`a PDF is not opened when a decoder file ${what}`, async (t) => {
    t.mock.method(globalThis, "fetch", async () => reply());
    await assert.rejects(openPdf(await scannedPage("JBIG2Decode")), /could not be loaded/);
  });
}
