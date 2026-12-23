// ---------------------------------------------------------------------------
// Receivable list rules (Phase 7) — pure, so they can be tested with mocked
// permissions and without a browser.
//
// Receipts: each kind is read from a route that checks its own permission
// (src/api/routes/payments.ts GET / → payments:read; accounting.ts
// GET /other-party-payments, /official-receipts, /coa → accounting:read). The
// phone reads and shows a kind only for a role the server lets read it.
// ---------------------------------------------------------------------------
export type ReceiptKind = "customer" | "other" | "official";
export type ReceiptCat = "all" | ReceiptKind | "cancelled";

/** Which of the three receipt reads this role may make. */
export function receiptReads(has: (resource: string, action: string) => boolean): { canCust: boolean; canAcct: boolean } {
  return { canCust: has("payments", "read"), canAcct: has("accounting", "read") };
}

/** The category chips a role may see: a kind only with the read its server route checks. */
export function receiptCategories(a: { canCust: boolean; canAcct: boolean }): { k: ReceiptCat; l: string }[] {
  return [
    { k: "all", l: "All" },
    ...(a.canCust ? [{ k: "customer" as const, l: "Customer" }] : []),
    ...(a.canAcct ? [{ k: "other" as const, l: "Other debtor" }, { k: "official" as const, l: "Official" }] : []),
    { k: "cancelled", l: "Cancelled" },
  ];
}

type NoteLike = { status?: string; noteNumber?: string; customerName?: string; invoiceNumber?: string; reason?: string };

/** Credit / debit note list: status chip ∩ search over number, customer, invoice, reason. */
export function filterNotes<T extends NoteLike>(notes: T[], q: string, status: string): T[] {
  const kw = q.trim().toLowerCase();
  return notes.filter((n) => {
    if (status && n.status !== status) return false;
    if (!kw) return true;
    const reason = String(n.reason ?? "");
    return `${n.noteNumber ?? ""} ${n.customerName ?? ""} ${n.invoiceNumber ?? ""} ${reason} ${reason.replace(/_/g, " ")}`.toLowerCase().includes(kw);
  });
}
