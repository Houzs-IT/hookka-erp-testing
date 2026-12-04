// Columns the Invoices list filters and sorts by (kept out of InvoicesScreen's chunk).
import { s } from "../../lib/do-mobile";
import type { ColumnDef } from "../../config/types";
import type { RawRow } from "../../lib/invoices-mobile";

// Columns the Invoices list filters and sorts by (default: newest invoice date
// first; Phase 7 restored the Filter & sort sheet, owner D6). Status stays on
// the chips. Labels follow the desktop grid.
const sd = (r: RawRow, ...k: string[]) => s(r, ...k).slice(0, 10);
const num = (r: RawRow, ...k: string[]) => {
  for (const key of k) {
    const v = Number(r[key]);
    if (Number.isFinite(v)) return v;
  }
  return 0;
};
// Keys "expectedDD" (Due Date) and "amount" (Total) are the ones the shared Sales
// filter sheet gives preset chips (Overdue / This week…, RM ranges); the value
// readers still point at the invoice fields.
export const INVOICE_COLUMNS: ColumnDef[] = [
  { key: "invoiceNo", label: "Invoice No", type: "text", value: (r) => s(r, "invoiceNo", "invoice_no") },
  { key: "customer", label: "Customer", type: "text", value: (r) => s(r, "customerName", "customer_name") },
  { key: "doNo", label: "DO No", type: "text", value: (r) => s(r, "doNo", "do_no") },
  { key: "companySOId", label: "SO No", type: "text", value: (r) => s(r, "companySOId", "company_so_id") },
  { key: "customerPOId", label: "Customer PO", type: "text", value: (r) => s(r, "customerPOId", "customer_po_id") },
  { key: "invoiceDate", label: "Invoice Date", type: "date", value: (r) => sd(r, "invoiceDate", "invoice_date") },
  { key: "expectedDD", label: "Due Date", type: "date", value: (r) => sd(r, "dueDate", "due_date") },
  { key: "amount", label: "Total", type: "number", value: (r) => num(r, "totalSen", "total_sen") },
  { key: "outstanding", label: "Balance (sen)", type: "number", value: (r) => num(r, "totalSen", "total_sen") - num(r, "paidAmount", "paid_amount") },
];
export const INVOICE_DEFAULT_SORT: { key: string; dir: "asc" | "desc" } | null = { key: "invoiceDate", dir: "desc" };
