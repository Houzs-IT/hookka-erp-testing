import type { PDFDocumentProxy } from "pdfjs-dist";

async function fetchDecoder(url: string): Promise<Uint8Array> {
  const res = await fetch(url);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (!res.ok || !WebAssembly.validate(bytes)) throw new Error("The PDF reader could not be loaded. Refresh the page and try again.");
  return bytes;
}

/**
 * Opens a PDF for reading or drawing. The reader and its worker come from the
 * same installed package, so they cannot be two different versions, and the
 * legacy build is the one that also runs in browsers a year or two old.
 */
export async function openPdf(data: ArrayBuffer): Promise<PDFDocumentProxy> {
  // Dynamic: a static import puts the 1 MB pdf chunk in every page that prints.
  // pdf.js only warns when the decoder of a scanned layer is missing, and draws the page without
  // that layer (BUG-2026-12-29-112418), so the decoders are fetched before the PDF is opened.
  const [pdfjsLib, worker, jbig2, openjpeg] = await Promise.all([
    import("pdfjs-dist/legacy/build/pdf.mjs"),
    import("pdfjs-dist/legacy/build/pdf.worker.min.mjs?url"),
    import("pdfjs-dist/wasm/jbig2.wasm?url").then((m) => fetchDecoder(m.default)),
    import("pdfjs-dist/wasm/openjpeg.wasm?url").then((m) => fetchDecoder(m.default)),
  ]);
  pdfjsLib.GlobalWorkerOptions.workerSrc = worker.default;
  const decoders = new Map([["jbig2.wasm", jbig2], ["openjpeg.wasm", openjpeg]]);
  class DecoderFiles {
    async fetch({ filename }: { filename: string }): Promise<Uint8Array> {
      const bytes = decoders.get(filename);
      if (!bytes) throw new Error(`No PDF decoder file ${filename}`);
      return bytes;
    }
  }
  return pdfjsLib.getDocument({ data, BinaryDataFactory: DecoderFiles }).promise;
}
