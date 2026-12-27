// ---------------------------------------------------------------------------
// mcp-pdf.ts — the AI connector hands back the document's PDF itself (owner
// 2026-11-25 「就是给我那个PDF」).
//
// Same generator as the ERP's own "Download PDF" button (unified-do-invoice-pdf,
// pdf-lib, Workers-pure), fed the same two responses the page feeds it
// (GET /:id and /:id/print-extras, read in-process AS THE PERSON) — so the file
// is the one they would download. The connector sends the bytes themselves in
// its reply (lib/mcp-file-parts.ts; owner 2026-12-13: files, never links).
//
// Delivery orders, invoices and (2026-11-26) sales orders — the SO page's
// Download PDF already renders through this same pdf-lib generator
// (generate-so-pdf.ts → renderUnifiedSalesOrderBytes), so the server builds it
// with the very same functions, fed GET /api/sales-orders/:id and the
// customer's company address (the page's "Bill To", GET /api/customers/:id).
// Purchase orders (2026-12-12) print through the page's own jsPDF + autotable
// template (generate-purchase-order-pdf.ts, returnDoc) with the same three
// inputs the page uses: GET /api/purchase-orders/:id, the supplier's Purchase
// Company and the organisations registry (the letterhead).
// Known difference: a DO's POD photo pages (browser-only) are not appended.
// ---------------------------------------------------------------------------
import { buildUnifiedDocPdf } from "./unified-do-invoice-pdf";
import { buildUnifiedDoData, buildUnifiedInvoiceData, buildUnifiedSalesOrderData } from "../../lib/build-unified-doc-data";
import { HOOKKA_LOGO_PNG_BASE64 } from "./hookka-logo-base64";
import { workerCjkFontLoader } from "./worker-cjk-font";
import { isCancelledStatus } from "../../lib/pdf-cancelled-stamp";
import { doInputFromOrder, invoiceInputFromInvoice, salesOrderInputFromOrder } from "../../lib/unified-doc-download";
import { pdfFileName } from "../../lib/pdf-preview";
import { generatePurchaseOrderPdf, letterheadForPurchaseOrg, type OrgRegistryRow, type PurchaseOrderWithLetterhead } from "../../lib/generate-purchase-order-pdf";

export type PdfKind = "delivery-order" | "invoice" | "sales-order";
export const SERVER_PDF_KINDS: Record<PdfKind, { api: string; label: string }> = {
  "delivery-order": { api: "/api/delivery-orders", label: "DO" },
  invoice: { api: "/api/invoices", label: "INV" },
  "sales-order": { api: "/api/sales-orders", label: "SO" },
};

type Rec = Record<string, unknown>;

export async function renderServerPdf(
  kind: PdfKind,
  doc: Rec,
  extras: Rec | undefined,
  env: unknown,
  requestUrl: string,
): Promise<{ bytes: Uint8Array; filename: string }> {
  const opts = { loadCjkFont: workerCjkFontLoader(env, requestUrl) };
  if (kind === "sales-order") {
    // extras = the customer record; its companyAddress is the page's "Bill To".
    const billAddress = typeof extras?.companyAddress === "string" && extras.companyAddress ? extras.companyAddress : undefined;
    const bytes = await buildUnifiedDocPdf(
      { ...buildUnifiedSalesOrderData(salesOrderInputFromOrder({ ...doc, customerTerms: extras?.creditTerms } as never, billAddress), HOOKKA_LOGO_PNG_BASE64), cancelled: isCancelledStatus(doc.status as string) },
      opts,
    );
    return { bytes, filename: pdfFileName(doc.companySOId as string, doc.customerName as string, "SO") };
  }
  if (kind === "delivery-order") {
    const bytes = await buildUnifiedDocPdf(
      { ...buildUnifiedDoData(doInputFromOrder(doc as never, extras as never), HOOKKA_LOGO_PNG_BASE64), cancelled: isCancelledStatus(doc.status as string) },
      opts,
    );
    return { bytes, filename: pdfFileName(doc.doNo as string, doc.customerName as string, "DO") };
  }
  const bytes = await buildUnifiedDocPdf(
    { ...buildUnifiedInvoiceData(invoiceInputFromInvoice(doc as never, extras as never), HOOKKA_LOGO_PNG_BASE64), cancelled: isCancelledStatus(doc.status as string) },
    opts,
  );
  return { bytes, filename: pdfFileName((doc.invoiceNo ?? doc.invoiceNumber) as string, doc.customerName as string, "INV") };
}

/**
 * A purchase order's PDF: the page's own template, fed what the page feeds it.
 * `purchaseOrgCode` = the supplier's Purchase Company (HOOKKA when unknown).
 */
export function renderPurchaseOrderPdf(
  po: Rec,
  purchaseOrgCode: string,
  organisations: OrgRegistryRow[] | undefined,
): { bytes: Uint8Array; filename: string } {
  const lh = letterheadForPurchaseOrg(purchaseOrgCode, organisations);
  const doc = generatePurchaseOrderPdf({ ...(po as unknown as PurchaseOrderWithLetterhead), purchaseOrgCode }, lh, { returnDoc: true });
  if (!doc) throw new Error("The purchase order PDF could not be made.");
  return { bytes: new Uint8Array(doc.output("arraybuffer")), filename: pdfFileName(po.poNo as string, po.supplierName as string, "PO") };
}

export const XLSX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
