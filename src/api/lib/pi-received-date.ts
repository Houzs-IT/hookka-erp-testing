// When the goods on a supplier invoice actually arrived (owner 2026-12-02).
//
// A supplier often dates the invoice in the new month for goods that reached
// the warehouse — and the month-end count — in the old one (Meditex SMI2611/005:
// invoiced 2 Nov, already in the 31 Oct count). The P&L by invoice date then
// books the purchase a month after the stock. `purchase_invoices.received_date`
// holds the arrival date for those few invoices only; NULL means "same as the
// invoice date". Only the P&L's "By goods received" view reads it — the ledger,
// AP and the invoice itself stay on the invoice date.

import { memoizeSelfApply, runSelfApply } from "./self-apply";
import { stripLegSuffix, stripSourceIdSuffix } from "../../lib/doc-date";

type Db = Parameters<typeof runSelfApply>[0];

let memo: Promise<void> | null = null;

export const PI_RECEIVED_DATE_SQL = [
  "ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS received_date TEXT",
];

export function ensurePiReceivedDate(db: Db): Promise<void> {
  return memoizeSelfApply(
    () => memo,
    (p) => { memo = p; },
    () => runSelfApply(db, "pi-received-date", PI_RECEIVED_DATE_SQL),
  );
}

/** The date a purchase counts in for the P&L's purchase basis. */
export type PurchaseBasis = "invoice" | "received";

export function parsePurchaseBasis(v: string | null | undefined): PurchaseBasis {
  return (v ?? "").trim().toLowerCase() === "received" ? "received" : "invoice";
}

/** The date an invoice's purchase falls on: its received date when set, else the invoice date. */
export function purchaseDateFor(basis: PurchaseBasis, invoiceDate: string | null | undefined, receivedDate: string | null | undefined): string {
  const inv = String(invoiceDate ?? "").slice(0, 10);
  if (basis !== "received") return inv;
  const rec = String(receivedDate ?? "").trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(rec) ? rec : inv;
}

/** A received date is valid when it is a real YYYY-MM-DD (or empty, which clears it). */
export function normReceivedDate(v: unknown): { ok: true; value: string | null } | { ok: false } {
  if (v == null) return { ok: true, value: null };
  const s = String(v).trim();
  if (s === "") return { ok: true, value: null };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return { ok: false };
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) return { ok: false };
  return { ok: true, value: s };
}

type DocDateFn = (sourceType: string, sourceId: string, postedAt: string | null | undefined) => string;

/**
 * A document-date function that puts a supplier invoice's ledger legs on its
 * received date (by id or number, edit/unvoid legs included) and leaves every
 * other leg on `base`. The P&L's purchase lines come from these legs.
 */
export function receivedDocDate(base: DocDateFn, received: Map<string, string>): DocDateFn {
  return (sourceType, sourceId, postedAt) => {
    if (stripLegSuffix(sourceType) === "purchase_invoice") {
      const d = received.get(String(sourceId)) ?? received.get(stripSourceIdSuffix(String(sourceId)));
      if (d) return d;
    }
    return base(sourceType, sourceId, postedAt);
  };
}
