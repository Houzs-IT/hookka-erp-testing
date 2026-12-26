import type { PDFDocumentProxy } from "pdfjs-dist";

/**
 * Opens a PDF for reading or drawing. The reader and its worker come from the
 * same installed package, so they cannot be two different versions, and the
 * legacy build is the one that also runs in browsers a year or two old.
 */
export async function openPdf(data: ArrayBuffer): Promise<PDFDocumentProxy> {
  const [pdfjsLib, worker] = await Promise.all([
    import("pdfjs-dist/legacy/build/pdf.mjs"),
    import("pdfjs-dist/legacy/build/pdf.worker.min.mjs?url"),
  ]);
  pdfjsLib.GlobalWorkerOptions.workerSrc = worker.default;
  return pdfjsLib.getDocument({ data }).promise;
}
