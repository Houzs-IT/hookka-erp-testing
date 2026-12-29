// The logo is unpacked and packed once; every further document gets the same picture.
import test from "node:test";
import assert from "node:assert/strict";
import { PDFDocument, PDFName, PDFRawStream, decodePDFRawStream } from "pdf-lib";
import { HOOKKA_LOGO_PNG_BASE64 } from "../src/api/lib/hookka-logo-base64.ts";
import { embedLogo } from "../src/api/lib/pdf-logo.ts";
import { addHookkaLetterhead } from "../src/lib/pdf-utils.ts";
import { createRequire } from "node:module";

const { jsPDF } = createRequire(import.meta.url)("jspdf");

const pictures = async (bytes) => {
  const doc = await PDFDocument.load(bytes);
  return doc.context.enumerateIndirectObjects().map(([, o]) => o)
    .filter((o) => o instanceof PDFRawStream && String(o.dict.get(PDFName.of("Subtype"))) === "/Image")
    .map((o) => ({
      facts: ["Width", "Height", "BitsPerComponent", "ColorSpace"].map((k) => String(o.dict.get(PDFName.of(k)))).join(" "),
      seeThrough: !!o.dict.get(PDFName.of("SMask")),
      pixels: Buffer.from(decodePDFRawStream(o).decode()),
    }))
    .sort((a, b) => a.facts.localeCompare(b.facts));
};
const page = async (put) => {
  const pdf = await PDFDocument.create();
  const image = await put(pdf);
  pdf.addPage([200, 200]).drawImage(image, { x: 0, y: 0, width: 80, height: 34 });
  return pdf.save();
};

test("first, second and third document carry exactly the picture the library makes itself", async () => {
  const plain = await pictures(await page((pdf) => pdf.embedPng(HOOKKA_LOGO_PNG_BASE64)));
  assert.equal(plain.length, 2, "colour and transparency");
  assert.equal(plain.filter((p) => p.seeThrough).length, 1);
  for (let i = 0; i < 3; i++) {
    const base64 = i === 2 ? `data:image/png;base64,${HOOKKA_LOGO_PNG_BASE64}` : HOOKKA_LOGO_PNG_BASE64;
    const ours = await pictures(await page((pdf) => embedLogo(pdf, base64)));
    assert.deepEqual(ours.map((p) => [p.facts, p.seeThrough]), plain.map((p) => [p.facts, p.seeThrough]));
    ours.forEach((p, k) => assert.ok(p.pixels.equals(plain[k].pixels), `document ${i + 1}, picture ${k + 1}`));
  }
});

test("a logo that is not a picture is refused each time, and does not spoil the good one", async () => {
  const pdf = await PDFDocument.create();
  await assert.rejects(embedLogo(pdf, btoa("no picture")));
  await assert.rejects(embedLogo(pdf, btoa("no picture")));
  assert.equal((await embedLogo(pdf, HOOKKA_LOGO_PNG_BASE64)).width, 2038);
});

test("the older documents (jsPDF) too: same file with and without the kept logo, other pictures untouched", () => {
  const other = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const file = (compress, logo) => {
    const doc = new jsPDF({ unit: "mm", format: "a4", compress });
    doc.setCreationDate(new Date("2026-01-01T00:00:00Z"));
    doc.setFileId("0".repeat(32));
    logo(doc);
    doc.addPage();
    logo(doc);
    doc.addImage(other, "PNG", 5, 40, 5, 5);
    return Buffer.from(doc.output("arraybuffer"));
  };
  for (const compress of [true, false]) {
    const plain = file(compress, (doc) => doc.addImage(`data:image/png;base64,${HOOKKA_LOGO_PNG_BASE64}`, "PNG", 10, 12, 13 * (2038 / 907), 13));
    for (let i = 0; i < 3; i++) assert.ok(file(compress, (doc) => addHookkaLetterhead(doc, 10, 12, 13)).equals(plain), `compress ${compress}, document ${i + 1}`);
  }
});
