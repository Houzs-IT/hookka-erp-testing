// ---------------------------------------------------------------------------
// so-number.ts — the ONE rule for "which Sales Order number do we show" on
// mobile (BUG-2026-12-01-639).
//
// A sales-order-shaped row carries two look-alike fields:
//   • companySOId — the real document number, e.g. "SO-2612-026". This is what
//     desktop's "Company SO" column shows (src/pages/sales/index.tsx).
//   • companySO   — a free-text label. Often equal to the number, but some rows
//     (e.g. intercompany mirror SOs, src/api/lib/intercompany-mirror-create.ts)
//     store "Sales Order 322" here.
//
// Mobile used to read companySO first, so those orders showed "Sales Order 322"
// instead of their number. Every mobile screen now goes through soNumber() so
// phone and desktop always show the same number. companySO stays only as a
// fallback for rows that have no companySOId (e.g. a DO that only knows its SO
// by the label). tests/mobile-so-number.test.mjs keeps every screen on this rule.
//
// Kept free of React / "@/" imports so the test can load it.
// ---------------------------------------------------------------------------

type Row = object | null | undefined;

/** Field order for the SO number: real number first, label last. */
export const SO_NUMBER_KEYS = ["companySOId", "company_so_id", "companySO", "company_so"] as const;

/** The Sales Order number to display, same as desktop's "Company SO". "" if absent. */
export function soNumber(row: Row): string {
  if (!row) return "";
  for (const k of SO_NUMBER_KEYS) {
    const v = (row as Record<string, unknown>)[k];
    if (v !== undefined && v !== null && String(v).trim() !== "") return String(v);
  }
  return "";
}
