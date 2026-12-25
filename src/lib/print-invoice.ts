// One way to put an invoice on paper: the invoice page, the row menu and the
// bulk download all load the FULL invoice and its print details here, so the
// papers are identical. A list row has no lines and must never be printed.
import { httpWords } from "./humanize-error";
import type { downloadCombinedUnifiedInvoicePdf } from "@/lib/unified-doc-download";

export type InvoicePrintItem = Parameters<typeof downloadCombinedUnifiedInvoicePdf>[0][number];

/** Customer references and price build-up. Optional: the PDF prints without them. */
export async function loadInvoicePrintExtras(id: string): Promise<InvoicePrintItem["extras"]> {
  try {
    const r = await fetch(`/api/invoices/${encodeURIComponent(id)}/print-extras`, { credentials: "include" });
    const j = (await r.json()) as { success?: boolean; data?: InvoicePrintItem["extras"] };
    return j?.success && j.data ? j.data : undefined;
  } catch {
    return undefined;
  }
}

/** Throws when the invoice itself cannot be read. */
export async function loadInvoiceForPrint(id: string): Promise<InvoicePrintItem> {
  const [res, extras] = await Promise.all([
    fetch(`/api/invoices/${encodeURIComponent(id)}`, { credentials: "include" }),
    loadInvoicePrintExtras(id),
  ]);
  const j = res.ok ? ((await res.json()) as { data?: InvoicePrintItem["invoice"] }) : null;
  if (!j?.data) throw new Error(`invoice not loaded. ${httpWords(res.status)}`);
  return { invoice: j.data, extras };
}

export async function printInvoiceById(id: string, mode: "download" | "view" = "view"): Promise<void> {
  const { invoice, extras } = await loadInvoiceForPrint(id);
  const { downloadUnifiedInvoicePdf } = await import("@/lib/unified-doc-download");
  await downloadUnifiedInvoicePdf(invoice, extras ?? {}, mode);
}
