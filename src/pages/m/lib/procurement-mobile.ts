// ===========================================================================
// procurement-mobile.ts — the rules behind /m/procurement (Orders · Receipts ·
// Invoices). Spec: docs/mobile/PROCUREMENT-MOBILE.md.
//
// Every rule is a copy of what desktop already does — nothing new:
//   • PO statuses, timeline, per-status buttons, edit lock, cancel note,
//     received gate                       → src/pages/procurement/detail.tsx
//   • PO create checks, binding pick, Split by Supplier → procurement/create.tsx
//   • low-stock rule + prefill, Draft split, bulk submit → procurement/index.tsx
//   • GRN labels, filters, Post / Cancel gates → procurement/grn.tsx, grn-detail.tsx
//   • GRN receive body                    → m/components/GrnReceiveSheet.tsx
//     (+ desktop grn/create.tsx's Received By check)
//   • PI statuses, actions, edit checks, canVoid → procurement/PurchaseInvoiceDetail.tsx
//   • PI create checks, import, payload   → procurement/pi/create.tsx +
//     components/convert-to-pi-modal.tsx; Mark Paid FX → procurement/pi.tsx
// tests/m-procurement-mobile.test.mjs pins each against the desktop source.
//
// No React, no "@/" imports (node:test imports it directly).
// ===========================================================================
import { allocateDiscountSen, roundUnitPriceSen } from "../../../lib/unit-price";
import { isPiEditable } from "../../../lib/purchase-edit-rules";
import { poItemsSearchText } from "../../../lib/po-items-search";
import { fmtDate, n, rows, s, type RawRow } from "./do-mobile";
import { isPoEditable } from "../../../lib/po-editable";

export { n, rows, s, type RawRow };

export type Tone = "neutral" | "info" | "success" | "warning" | "danger";
export type Section = "po" | "grn" | "pi";

/** Desktop's own date stamp: today in Malaysia time (UTC+8, todayYmdMY — main #1217). A UTC date is
 * yesterday between 00:00 and 08:00 here, and this value is SAVED (received date, cancel note). */
export function todayIso(now: Date = new Date()): string {
  return new Date(now.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
export function dateOnly(v: string): string {
  return (v || "").slice(0, 10);
}

// ---------------------------------------------------------------------------
// Sections (prototype switch: Orders · Receipts · Invoices) + the read each needs.
// ---------------------------------------------------------------------------
export const SECTIONS: { key: Section; label: string; title: string; resource: string }[] = [
  { key: "po", label: "Orders", title: "Purchase Orders", resource: "purchase-orders" },
  { key: "grn", label: "Receipts", title: "Goods Receipt", resource: "grn" },
  { key: "pi", label: "Invoices", title: "Purchase Invoice", resource: "purchase-invoices" },
];

export function visibleSections(canRead: (resource: string) => boolean): Section[] {
  return SECTIONS.filter((x) => canRead(x.resource)).map((x) => x.key);
}

// ---------------------------------------------------------------------------
// Status labels + tones.
// ---------------------------------------------------------------------------
export const PO_STATUS: Record<string, { label: string; tone: Tone }> = {
  DRAFT: { label: "Draft", tone: "neutral" },
  SUBMITTED: { label: "Submitted", tone: "info" },
  CONFIRMED: { label: "Confirmed", tone: "info" },
  PARTIAL_RECEIVED: { label: "Partial Received", tone: "warning" },
  RECEIVED: { label: "Received", tone: "success" },
  CLOSED: { label: "Closed", tone: "neutral" },
  CANCELLED: { label: "Cancelled", tone: "danger" },
};
export const GRN_STATUS: Record<string, { label: string; tone: Tone }> = {
  DRAFT: { label: "Draft", tone: "neutral" },
  CONFIRMED: { label: "Approved", tone: "info" },
  POSTED: { label: "Posted", tone: "success" },
  CANCELLED: { label: "Cancelled", tone: "danger" },
};
export const PI_STATUS: Record<string, { label: string; tone: Tone }> = {
  DRAFT: { label: "Draft", tone: "neutral" },
  CONFIRMED: { label: "Confirmed", tone: "info" },
  PARTIAL_PAID: { label: "Partial Paid", tone: "warning" },
  PAID: { label: "Paid", tone: "success" },
  CANCELLED: { label: "Cancelled", tone: "danger" },
};

/** Desktop normalizePiStatus: legacy PENDING_APPROVAL / APPROVED read as CONFIRMED. */
export function normalizePiStatus(st: string): string {
  return st === "PENDING_APPROVAL" || st === "APPROVED" ? "CONFIRMED" : st;
}

export function statusOf(section: Section, raw: string): { label: string; tone: Tone } {
  const map = section === "po" ? PO_STATUS : section === "grn" ? GRN_STATUS : PI_STATUS;
  const key = section === "pi" ? normalizePiStatus(raw) : raw;
  return map[key] ?? { label: raw ? raw.replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase()) : "—", tone: "neutral" };
}

export const ARRIVAL_LABEL: Record<string, string> = {
  NOT_ARRIVED: "Planning",
  IN_TRANSIT: "In Transit",
  AT_CUSTOMS: "At Customs",
  ARRIVED: "Arrived",
};
/** A GRN row with no arrival_state predates the column — treated as arrived, as desktop. */
export function arrivalOf(g: RawRow): string {
  return s(g, "arrival_state", "arrivalState") || "ARRIVED";
}
export const QC_LABEL: Record<string, string> = { PENDING: "Pending", PASSED: "Passed", PARTIAL: "Partial", FAILED: "Failed" };

// ---------------------------------------------------------------------------
// Filter chips (desktop status filters; PO adds Closed, owner 2026-10-21).
// ---------------------------------------------------------------------------
export type ChipDef = { key: string; label: string; tone?: Tone };
export const CHIPS: Record<Section, ChipDef[]> = {
  po: [
    { key: "", label: "All" },
    // HK-0125: everything still owed by suppliers (see poIsOutstanding), in one tap.
    { key: "OUTSTANDING", label: "Outstanding", tone: "warning" },
    { key: "DRAFT", label: "Draft", tone: "neutral" },
    { key: "SUBMITTED", label: "Submitted", tone: "info" },
    { key: "CONFIRMED", label: "Confirmed", tone: "info" },
    { key: "PARTIAL_RECEIVED", label: "Partial Received", tone: "warning" },
    { key: "RECEIVED", label: "Received", tone: "success" },
    { key: "CLOSED", label: "Closed", tone: "neutral" },
    { key: "CANCELLED", label: "Cancelled", tone: "danger" },
  ],
  grn: [
    { key: "", label: "All" },
    { key: "DRAFT", label: "Draft", tone: "neutral" },
    { key: "QC_PENDING", label: "QC Pending", tone: "warning" },
    { key: "CONFIRMED", label: "Approved", tone: "info" },
    { key: "POSTED", label: "Posted", tone: "success" },
  ],
  pi: [
    { key: "", label: "All" },
    { key: "DRAFT", label: "Draft", tone: "neutral" },
    { key: "CONFIRMED", label: "Confirmed", tone: "info" },
    { key: "PAID", label: "Paid", tone: "success" },
    { key: "CANCELLED", label: "Cancelled", tone: "danger" },
  ],
};

export function chipMatches(section: Section, chip: string, row: RawRow): boolean {
  if (!chip) return true;
  const st = s(row, "status");
  if (section === "grn" && chip === "QC_PENDING") return s(row, "qcStatus") === "PENDING";
  if (section === "pi") return normalizePiStatus(st) === chip;
  if (section === "po" && chip === "OUTSTANDING") return poIsOutstanding(row);
  return st === chip;
}

// ---------------------------------------------------------------------------
// Search (PO: desktop PO_ALWAYS_SEARCH_KEYS incl. line items).
// ---------------------------------------------------------------------------
export function searchText(section: Section, row: RawRow): string {
  if (section === "po") {
    const items = rows(row.items).map((i) => ({ materialCode: s(i, "materialCode"), supplierSKU: s(i, "supplierSKU"), materialName: s(i, "materialName") }));
    return [s(row, "poNo"), s(row, "supplierName"), poItemsSearchText(items)].join(" ");
  }
  if (section === "grn") return [s(row, "grnNumber"), s(row, "poNumber"), s(row, "supplierName"), s(row, "supplier_do_no", "supplierDoNo")].join(" ");
  return [s(row, "piNo"), s(row, "supplierInvoiceNo"), s(row, "supplierName", "supplier"), s(row, "supplierDoNo"), s(row, "poRef")].join(" ");
}
export function matchesQuery(section: Section, row: RawRow, q: string): boolean {
  const t = q.trim().toLowerCase();
  return !t || searchText(section, row).toLowerCase().includes(t);
}

// ---------------------------------------------------------------------------
// Card / detail derivations.
// ---------------------------------------------------------------------------
const OPEN_PO = ["SUBMITTED", "CONFIRMED", "PARTIAL_RECEIVED"];

/** HK-0125 combined "Outstanding": a PO that has been issued and is not closed out
 *  (SUBMITTED / CONFIRMED / PARTIAL_RECEIVED — the same open statuses the overdue flag uses)
 *  AND still has quantity to come (poOutstanding > 0). DRAFT, RECEIVED, CLOSED and CANCELLED
 *  are never outstanding. */
export function poIsOutstanding(po: RawRow): boolean {
  if (!OPEN_PO.includes(s(po, "status"))) return false;
  return (poOutstanding(po) ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// HK-0125 Supplier filter (client-side over the full PO list, as desktop does: by supplier).
// ---------------------------------------------------------------------------
export type SupplierOption = { key: string; label: string; count: number };
/** A PO's supplier key: its supplierId, else its name (older rows can lack an id). */
export function poSupplierKey(po: RawRow): string {
  const id = s(po, "supplierId").trim();
  if (id) return id;
  const name = s(po, "supplierName").trim();
  return name ? `name:${name.toUpperCase()}` : "";
}
/** Distinct suppliers across the PO list, A→Z, for the filter. POs with no supplier are left out. */
export function poSupplierOptions(list: RawRow[]): SupplierOption[] {
  const by = new Map<string, { label: string; count: number }>();
  for (const po of list) {
    const key = poSupplierKey(po);
    if (!key) continue;
    const hit = by.get(key);
    if (hit) hit.count += 1;
    else by.set(key, { label: s(po, "supplierName").trim() || key, count: 1 });
  }
  return [...by].map(([key, v]) => ({ key, label: v.label, count: v.count })).sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));
}
/** "" = All suppliers. */
export function poSupplierMatches(po: RawRow, supplierKey: string): boolean {
  return !supplierKey || poSupplierKey(po) === supplierKey;
}

/** Σ max(0, quantity − receivedQty) — desktop list Outstanding; null when closed out. */
export function poOutstanding(po: RawRow): number | null {
  if (["RECEIVED", "CANCELLED", "CLOSED"].includes(s(po, "status"))) return null;
  return rows(po.items).reduce((a, i) => a + Math.max(0, n(i, "quantity") - n(i, "receivedQty")), 0);
}
/** HK-0125 list-card "Outstanding" text. Remaining lines that all share one known unit show the
 *  balance with it ("25 TIN"); mixed or missing units show how many lines still have a balance
 *  ("2 of 3 lines"). Same eligibility as poOutstanding: null (shown as "—") when closed out. */
export function fmtQty(v: number): string {
  return String(Math.round(v * 1000) / 1000);
}
export function poOutstandingLabel(po: RawRow): string | null {
  if (poOutstanding(po) == null) return null;
  const items = rows(po.items);
  const open = items.filter((i) => n(i, "quantity") - n(i, "receivedQty") > 0);
  if (!open.length) return "0";
  const units = open.map((i) => s(i, "unit").trim());
  const first = units[0];
  if (first && units.every((u) => u.toUpperCase() === first.toUpperCase())) {
    return `${fmtQty(open.reduce((a, i) => a + (n(i, "quantity") - n(i, "receivedQty")), 0))} ${first}`;
  }
  return `${open.length} of ${items.length} lines`;
}
export function poQtyTotals(po: RawRow): { ordered: number; received: number } {
  const it = rows(po.items);
  return { ordered: it.reduce((a, i) => a + n(i, "quantity"), 0), received: it.reduce((a, i) => a + n(i, "receivedQty"), 0) };
}
export function poExpectedLate(po: RawRow, today: string): boolean {
  const d = dateOnly(s(po, "expectedDate"));
  return !!d && d < today && OPEN_PO.includes(s(po, "status"));
}
// ---------------------------------------------------------------------------
// HK-0125 PO summary + filter sheet (design handoff). Frontend only, existing reads:
//   GET /api/purchase-orders        every PO with items (no ?page, so counts are complete)
//   GET /api/purchase-orders/stats  every PO header + `deliveredInFull` (HK-0114), desktop's overdue input
// ---------------------------------------------------------------------------
const PO_CLOSED_OUT = ["RECEIVED", "CLOSED", "CANCELLED"];

/** Ids of POs billed in full without a GRN, from the /stats rows. null = stats unavailable. */
export function deliveredIdsOf(statsRows: RawRow[] | null): Set<string> | null {
  if (!statsRows) return null;
  return new Set(statsRows.filter((p) => p.deliveredInFull === true).map((p) => s(p, "id")));
}
/** Desktop isOverdue (procurement/index.tsx): expected date before today, not billed in full without
 *  a GRN, and not RECEIVED / CLOSED / CANCELLED. A DRAFT past its expected date counts, as on desktop. */
export function poIsOverdue(po: RawRow, today: string, delivered: ReadonlySet<string>): boolean {
  const exp = dateOnly(s(po, "expectedDate"));
  if (!exp || exp >= today) return false;
  if (delivered.has(s(po, "id"))) return false;
  return !PO_CLOSED_OUT.includes(s(po, "status"));
}
/** The red Expected date: the desktop rule when /stats is available, else the earlier mobile rule. */
export function poOverdueFlag(po: RawRow, today: string, delivered: ReadonlySet<string> | null): boolean {
  return delivered ? poIsOverdue(po, today, delivered) : poExpectedLate(po, today);
}
/** Whole days late (desktop daysLate), never negative. */
export function poDaysLate(po: RawRow, today: string): number {
  const exp = dateOnly(s(po, "expectedDate"));
  if (!exp) return 0;
  const a = Date.parse(`${exp}T00:00:00Z`);
  const b = Date.parse(`${today}T00:00:00Z`);
  return Number.isFinite(a) && Number.isFinite(b) ? Math.max(0, Math.floor((b - a) / 86400000)) : 0;
}

export type PoSummary = {
  total: number;
  pending: number;
  /** null = /stats unavailable, so the desktop rule cannot be applied. */
  overdue: number | null;
  bands: { yellow: number; orange: number; red: number };
  /** Desktop's "Outstanding Qty": Σ max(0, ordered − received) over every PO that is not RECEIVED or CANCELLED. */
  outstandingQty: number;
};
/** Desktop index.tsx totalOutstandingQty, whole-dataset: DRAFT, SUBMITTED, CONFIRMED, PARTIAL_RECEIVED and CLOSED all count. */
export function poOutstandingQtyTotal(list: RawRow[]): number {
  const raw = list
    .filter((po) => !["RECEIVED", "CANCELLED"].includes(s(po, "status")))
    .reduce((sum, po) => sum + rows(po.items).reduce((a, i) => a + Math.max(0, n(i, "quantity") - n(i, "receivedQty")), 0), 0);
  // Quantities carry 4 decimals at most; rounding drops only the float noise of adding them.
  return Math.round(raw * 10000) / 10000;
}
/** The four summary tiles over every PO, as desktop: search / status / date / supplier never change them. */
export function poSummary(list: RawRow[], today: string, delivered: ReadonlySet<string> | null): PoSummary {
  const bands = { yellow: 0, orange: 0, red: 0 };
  let overdue = 0;
  let pending = 0;
  for (const po of list) {
    if (["SUBMITTED", "CONFIRMED"].includes(s(po, "status"))) pending++;
    if (delivered && poIsOverdue(po, today, delivered)) {
      overdue++;
      const d = poDaysLate(po, today);
      if (d >= 31) bands.red++;
      else if (d >= 8) bands.orange++;
      else if (d >= 1) bands.yellow++;
    }
  }
  return { total: list.length, pending, overdue: delivered ? overdue : null, bands, outstandingQty: poOutstandingQtyTotal(list) };
}

// ---- Date filter -----------------------------------------------------------
export type DateField = "exp" | "order";
export type DateRangeKey = "any" | "7d" | "n7" | "tm" | "lm" | "nm" | "custom";
export const DATE_FIELDS: { key: DateField; label: string }[] = [
  { key: "order", label: "Order date" },
  { key: "exp", label: "Expected date" },
];
export const DATE_RANGES: Record<DateField, { key: DateRangeKey; label: string }[]> = {
  order: [{ key: "any", label: "Any time" }, { key: "7d", label: "Last 7 days" }, { key: "tm", label: "This month" }, { key: "lm", label: "Last month" }, { key: "custom", label: "Custom" }],
  exp: [{ key: "any", label: "Any time" }, { key: "n7", label: "Next 7 days" }, { key: "tm", label: "This month" }, { key: "nm", label: "Next month" }, { key: "custom", label: "Custom" }],
};
/** An unknown field / range (a stale URL) reads as the default: Expected date, Any time. */
export function cleanDateField(v: string): DateField {
  return v === "order" ? "order" : "exp";
}
export function cleanDateRange(field: DateField, v: string): DateRangeKey {
  return DATE_RANGES[field].some((r) => r.key === v) ? (v as DateRangeKey) : "any";
}
function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function monthBounds(year: number, month: number): [string, string] {
  const y = year + Math.floor((month - 1) / 12);
  const m = ((((month - 1) % 12) + 12) % 12) + 1;
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const mm = String(m).padStart(2, "0");
  return [`${y}-${mm}-01`, `${y}-${mm}-${String(last).padStart(2, "0")}`];
}
/** Inclusive [from, to] for a range, built from Malaysia-today with UTC-safe day maths. null = open end. */
export function dateRangeBounds(range: DateRangeKey, today: string, from = "", to = ""): [string | null, string | null] {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  switch (range) {
    case "7d": return [addDays(today, -6), today];
    case "n7": return [today, addDays(today, 6)];
    case "tm": return monthBounds(y, m);
    case "lm": return monthBounds(y, m - 1);
    case "nm": return monthBounds(y, m + 1);
    case "custom": {
      const a = from || null;
      const b = to || null;
      return a && b && a > b ? [b, a] : [a, b];
    }
    default: return [null, null];
  }
}
/** True when the date filter actually restricts something (Custom with no dates does not). */
export function dateFilterActive(range: DateRangeKey, from = "", to = ""): boolean {
  return range !== "any" && (range !== "custom" || !!from || !!to);
}
/** A PO with no date never matches an active range (a Custom "To only" range must not let it through). */
export function poDateMatches(po: RawRow, field: DateField, range: DateRangeKey, from: string, to: string, today: string): boolean {
  const [a, b] = dateRangeBounds(range, today, from, to);
  if (!a && !b) return true;
  const v = dateOnly(s(po, field === "exp" ? "expectedDate" : "orderDate"));
  if (!v) return false;
  return (!a || v >= a) && (!b || v <= b);
}

export type PoFilters = { supplier: string; chip: string; field: DateField; range: DateRangeKey; from: string; to: string; overdue: boolean };
/** One predicate for the list, the chip counts and "Show N POs", so they can never disagree.
 *  `overdue` is ignored while /stats is unavailable (delivered === null). */
export function poMatchesFilters(po: RawRow, f: PoFilters, q: string, today: string, delivered: ReadonlySet<string> | null): boolean {
  if (!poSupplierMatches(po, f.supplier)) return false;
  if (!poDateMatches(po, f.field, f.range, f.from, f.to, today)) return false;
  if (f.overdue && delivered && !poIsOverdue(po, today, delivered)) return false;
  if (!matchesQuery("po", po, q)) return false;
  return chipMatches("po", f.chip, po);
}

/** Subtitle of a linked Goods Receipt in a document-lineage chain: its status, then its receive date
 *  ("Posted · 9 Nov 2026"), the same text PO detail shows. No receive date: the status alone. */
export function grnLineageSub(g: RawRow): string {
  return [statusOf("grn", s(g, "status")).label, fmtDate(dateOnly(s(g, "receiveDate")))].filter(Boolean).join(" · ");
}
/** A receipt is "full" when every line received at least what was ordered. */
export function grnIsFull(g: RawRow): boolean {
  const it = rows(g.items);
  return it.length > 0 && it.every((i) => n(i, "receivedQty") >= n(i, "orderedQty"));
}
/** Past-due flag on an unpaid, live invoice (display only). */
export function piPastDue(p: RawRow, today: string): boolean {
  const d = dateOnly(s(p, "dueDate"));
  const st = normalizePiStatus(s(p, "status"));
  return !!d && d < today && (st === "CONFIRMED" || st === "PARTIAL_PAID");
}
export function isForeign(p: RawRow): boolean {
  const c = s(p, "currency");
  return !!c && c !== "MYR";
}

// ---------------------------------------------------------------------------
// Timelines.
// ---------------------------------------------------------------------------
export const PO_FLOW: [string, string][] = [
  ["DRAFT", "Draft"], ["SUBMITTED", "Sent"], ["CONFIRMED", "Confirmed"],
  ["PARTIAL_RECEIVED", "Partially Received"], ["RECEIVED", "Fully Received"], ["CLOSED", "Closed"],
];
export const GRN_FLOW: [string, string][] = [["DRAFT", "Draft"], ["CONFIRMED", "Approved"], ["POSTED", "Posted"]];
export const PI_FLOW: [string, string][] = [["DRAFT", "Draft"], ["CONFIRMED", "Confirmed"], ["PAID", "Paid"]];

/**
 * A purchase invoice's amount breakdown, with the same arithmetic as desktop PurchaseInvoiceDetail.tsx:
 * Subtotal = the header subtotal, else the goods lines; SST = the header tax, else per-line tax + any legacy
 * TAX line; Discount = the lines' shares of the invoice discount; Gross = what the supplier printed before it.
 */
export function piBreakdown(pi: RawRow): { gross: number; discount: number; subtotal: number; tax: number; total: number } {
  const items = rows(pi.items);
  const goods = items.filter((i) => s(i, "lineType") !== "TAX").reduce((a, i) => a + n(i, "lineTotalSen"), 0);
  const perLineTax = items.reduce((a, i) => a + n(i, "taxSen"), 0);
  const legacyTax = items.filter((i) => s(i, "lineType") === "TAX").reduce((a, i) => a + n(i, "lineTotalSen"), 0);
  const subtotal = n(pi, "subtotalSen") || goods;
  const tax = n(pi, "taxSen") || perLineTax + legacyTax;
  const discount = items.reduce((a, i) => a + n(i, "discountSen"), 0);
  return { gross: subtotal + discount, discount, subtotal, tax, total: subtotal + tax };
}
/** An invoice line's unit, as desktop: `uom || poUnit`, and "for N <PO unit>" when billed in another unit than the PO line. */
export function piLineUnit(it: RawRow): { unit: string; forText: string } {
  const uom = s(it, "uom");
  const poUnit = s(it, "poUnit");
  return { unit: uom || poUnit, forText: uom && poUnit ? `for ${n(it, "poQty")} ${poUnit}` : "" };
}

/**
 * One GRN line's quantities, as desktop grn-detail.tsx's Ordered / Received / Accepted / Rejected columns
 * (+ the rejection reason under a rejected line). `priceText` is the formatted unit price.
 */
export function grnLineSpec(it: RawRow, priceText: string): string {
  const rej = n(it, "rejectedQty");
  const reason = s(it, "rejectionReason", "rejection_reason");
  return [
    `Ordered ${n(it, "orderedQty")}`,
    `Received ${n(it, "receivedQty")}`,
    `Accepted ${n(it, "acceptedQty")}`,
    `Rejected ${rej}`,
    `${priceText} / unit`,
    n(it, "invoicedQty") ? `Invoiced ${n(it, "invoicedQty")}` : "",
    rej > 0 && reason ? `Reason: ${reason}` : "",
  ].filter(Boolean).join(" · ");
}

export type FlowStep = { label: string; state: "done" | "current" | "pending" | "skipped" };
export function flowSteps(flow: [string, string][], status: string): FlowStep[] {
  const idx = flow.findIndex(([k]) => k === status);
  return flow.map(([, label], i) => ({ label, state: idx >= 0 && i < idx ? "done" : i === idx ? "current" : "pending" }));
}
/**
 * The PO timeline from the PO's own data. A PO that was Closed short never reached "Fully Received" (and
 * one closed with nothing received never reached "Partially Received" either), so those steps read as
 * skipped, not done. Every other status is the plain flow, as desktop.
 */
export function poFlowSteps(po: RawRow): FlowStep[] {
  const status = s(po, "status");
  const steps = flowSteps(PO_FLOW, status);
  if (status !== "CLOSED") return steps;
  const it = rows(po.items);
  const received = it.reduce((a, i) => a + n(i, "receivedQty"), 0);
  const full = it.length > 0 && it.every((i) => n(i, "receivedQty") >= n(i, "quantity"));
  return steps.map((st, i) => {
    const key = PO_FLOW[i][0];
    if (key === "RECEIVED" && !full) return { ...st, state: "skipped" as const };
    if (key === "PARTIAL_RECEIVED" && received <= 0) return { ...st, state: "skipped" as const };
    return st;
  });
}
/** PARTIAL_PAID sits on Confirmed (paid in part, not yet Paid). */
export function piFlowStatus(raw: string): string {
  const st = normalizePiStatus(raw);
  return st === "PARTIAL_PAID" ? "CONFIRMED" : st;
}

// ---------------------------------------------------------------------------
// Purchase order — per-status actions (detail.tsx statusActions + header).
// ---------------------------------------------------------------------------
export type PoActionKey =
  | "EDIT" | "MARK_CONFIRMED" | "CREATE_GRN" | "RECEIVE_GOODS" | "MARK_PARTIAL" | "MARK_RECEIVED" | "CLOSE"
  | "CANCEL" | "DELETE" | "EMAIL" | "PDF" | "PRINT_GRN" | "CREATE_INVOICE";
export type PoActions = { primary: PoActionKey | null; secondary: PoActionKey | null; menu: PoActionKey[]; invoiced: boolean };

/** linkedGRNs → "posted" = POSTED or CONFIRMED (detail.tsx hasPostedGrn). */
export function hasPostedGrn(linkedGrns: RawRow[]): boolean {
  return linkedGrns.some((g) => s(g, "status") === "POSTED" || s(g, "status") === "CONFIRMED");
}
export function hasLivePi(linkedPis: RawRow[]): boolean {
  return linkedPis.some((p) => s(p, "status") !== "CANCELLED");
}

export function poActions(po: RawRow, linkedGrns: RawRow[], linkedPis: RawRow[]): PoActions {
  const st = s(po, "status");
  const posted = hasPostedGrn(linkedGrns);
  const received = poQtyTotals(po).received;
  // The one PO edit rule (src/lib/po-editable.ts) — same as desktop list + detail.
  const editable = isPoEditable({ status: st, items: [{ receivedQty: received }] }, posted);
  const canEmail = ["SUBMITTED", "CONFIRMED", "PARTIAL_RECEIVED", "RECEIVED"].includes(st);
  // Not once a GRN is posted: the server refuses it; Close PO instead.
  const canCancel = OPEN_PO.includes(st) && !posted;
  const receivable = st === "CONFIRMED" || st === "PARTIAL_RECEIVED";
  let primary: PoActionKey | null = null;
  let secondary: PoActionKey | null = null;
  const menu: PoActionKey[] = [];

  if (st === "DRAFT") primary = "EDIT";
  else if (st === "SUBMITTED") {
    primary = "MARK_CONFIRMED";
    if (editable) secondary = "EDIT";
  } else if (receivable) {
    primary = posted ? "RECEIVE_GOODS" : "CREATE_GRN";
    if (posted) secondary = "MARK_RECEIVED";
    // BUG-2026-11-28-611: never offered before a GRN is posted (it flipped the
    // status with nothing received); the server refuses it too.
    if (posted && st === "CONFIRMED") menu.push("MARK_PARTIAL");
    // Desktop detail.tsx canCloseShort: CONFIRMED / PARTIAL_RECEIVED, with or without a posted GRN (the
    // office may bill from the PO). It replaces Cancel once a GRN is posted.
    menu.push("CLOSE");
    if (editable) menu.push("EDIT");
  } else if (st === "RECEIVED") primary = "CLOSE";

  if (st !== "DRAFT" && st !== "CANCELLED") menu.push("CREATE_INVOICE");
  if (canEmail) menu.push("EMAIL");
  menu.push("PDF");
  if (st === "PARTIAL_RECEIVED" || st === "RECEIVED") menu.push("PRINT_GRN");
  if (st === "DRAFT") menu.push("DELETE");
  if (canCancel) menu.push("CANCEL");
  return { primary, secondary, menu, invoiced: hasLivePi(linkedPis) };
}

/** The server gate each PO action passes (purchase-orders.ts / grn.ts / purchase-invoices.ts). */
export const PO_ACTION_PERMS: Record<PoActionKey, [string, string][]> = {
  EDIT: [["purchase-orders", "update"]],
  MARK_CONFIRMED: [["purchase-orders", "update"], ["purchase-orders", "approve"]],
  MARK_PARTIAL: [["purchase-orders", "update"], ["purchase-orders", "receive"]],
  MARK_RECEIVED: [["purchase-orders", "update"], ["purchase-orders", "receive"]],
  CLOSE: [["purchase-orders", "update"]],
  CANCEL: [["purchase-orders", "update"]],
  DELETE: [["purchase-orders", "delete"]],
  EMAIL: [["purchase-orders", "update"]],
  PDF: [],
  PRINT_GRN: [],
  CREATE_GRN: [["grn", "create"]],
  RECEIVE_GOODS: [["grn", "create"]],
  CREATE_INVOICE: [["purchase-invoices", "create"]],
};

export const PO_ACTION_LABEL: Record<PoActionKey, string> = {
  EDIT: "Edit",
  MARK_CONFIRMED: "Mark Confirmed",
  CREATE_GRN: "Create GRN",
  RECEIVE_GOODS: "Receive Goods",
  MARK_PARTIAL: "Mark Partially Received",
  MARK_RECEIVED: "Mark Fully Received",
  CLOSE: "Close PO",
  CANCEL: "Cancel PO",
  DELETE: "Delete PO",
  EMAIL: "Email to Supplier",
  PDF: "Download PDF",
  PRINT_GRN: "Print GRN",
  CREATE_INVOICE: "Create Invoice",
};

export const PO_STATUS_TARGET: Partial<Record<PoActionKey, string>> = {
  MARK_CONFIRMED: "CONFIRMED",
  MARK_PARTIAL: "PARTIAL_RECEIVED",
  MARK_RECEIVED: "RECEIVED",
  CLOSE: "CLOSED",
};

/** detail.tsx handleAdvanceStatus body (RECEIVED stamps today's receivedDate). */
export function poAdvanceBody(target: string, today: string): Record<string, unknown> {
  return target === "RECEIVED" ? { status: target, receivedDate: today } : { status: target };
}
export const RECEIVED_GATE_ERROR = "Create + post a GRN before marking received";

export const CANCEL_REASON_ERROR = "Reason must be at least 10 characters";
export function cancelReasonError(reason: string): string | null {
  return reason.trim().length < 10 ? CANCEL_REASON_ERROR : null;
}
/** detail.tsx submitCancel: the reason is appended to the PO's notes. */
export function poCancelBody(notes: string, reason: string, today: string): { status: "CANCELLED"; notes: string } {
  const annotation = `[CANCELLED ${today}: ${reason.trim()}]`;
  return { status: "CANCELLED", notes: notes ? `${notes}\n${annotation}` : annotation };
}
/** detail.tsx submitCancel with closeShort: same reason rule, "[CLOSED date: reason]" appended to the notes. */
export function poCloseBody(notes: string, reason: string, today: string): { status: "CLOSED"; notes: string } {
  const annotation = `[CLOSED ${today}: ${reason.trim()}]`;
  return { status: "CLOSED", notes: notes ? `${notes}\n${annotation}` : annotation };
}
/** The last "[CLOSED date: reason]" / "[CANCELLED date: reason]" a PO's notes carry ("" when none). */
export function poStatusReason(notes: string, kind: "CLOSED" | "CANCELLED"): string {
  const all = [...(notes || "").matchAll(new RegExp(`\\[${kind} [^:\\]]+: ([^\\]]*)\\]`, "g"))];
  return all.length ? all[all.length - 1][1].trim() : "";
}
export const PARTIAL_CANCEL_WARNING =
  "Inventory already received from posted GRNs will NOT be reverted. Run reverse-GRN manually if needed.";

// ---------------------------------------------------------------------------
// Purchase order — create / edit / split / low stock.
// ---------------------------------------------------------------------------
export type PoLine = {
  rmId: string;
  rmCode: string;
  rmDescription: string;
  supplierId: string;
  supplierName: string;
  supplierSku: string;
  quantity: number;
  unitPriceSen: number;
  unit: string;
  moq: number;
  materialCategory: string;
  /** Client-only React key (lineUid); not part of any request body. */
  uid?: string;
  /** Edit only: the existing PO line id + its received qty (sent back verbatim). */
  id?: string;
  receivedQty?: number;
};

/** create.tsx resolveSupplierName: "CODE - Name" (the string desktop sends). */
export function supplierLabel(sup: RawRow | undefined, fallbackId: string): string {
  return sup ? `${s(sup, "code")} - ${s(sup, "name")}` : fallbackId;
}

/** create.tsx handleSave, in its order. */
export function poCreateError(lines: PoLine[]): string | null {
  if (lines.length === 0) return "Add at least one item";
  const unbound = lines.filter((l) => !l.supplierId).length;
  if (unbound) return `Pick supplier for unbound material${unbound === 1 ? "" : "s"}`;
  if (lines.length > 1 && lines.some((l) => l.supplierId !== lines[0].supplierId)) return "Lines belong to multiple suppliers — use Split by Supplier";
  if (!lines[0].supplierId) return "Supplier missing";
  return null;
}
/** detail.tsx saveEdits, in its order. */
export function poEditError(lines: PoLine[]): string | null {
  if (lines.length === 0) return "PO must have at least one line item";
  if (lines.some((l) => !l.supplierId)) return "Pick a supplier for every line";
  if (lines.length > 1 && lines.some((l) => l.supplierId !== lines[0].supplierId)) return "Lines must share a single supplier";
  return null;
}
export function distinctSuppliers(lines: PoLine[]): string[] {
  return Array.from(new Set(lines.map((l) => l.supplierId).filter(Boolean)));
}

function poItemBody(l: PoLine): Record<string, unknown> {
  return {
    materialCategory: l.materialCategory,
    materialCode: l.rmCode,
    materialName: l.rmDescription,
    supplierSKU: l.supplierSku,
    quantity: l.quantity,
    unitPriceSen: l.unitPriceSen,
    unit: l.unit,
  };
}

/** create.tsx buildPayload — a manual PO is born CONFIRMED. */
export function poCreateBody(lines: PoLine[], h: { purchaseOrgCode: string; expectedDate: string; notes: string }): Record<string, unknown> {
  return {
    supplierId: lines[0]?.supplierId ?? "",
    supplierName: lines[0]?.supplierName ?? "",
    status: "CONFIRMED",
    purchaseOrgCode: h.purchaseOrgCode,
    expectedDate: h.expectedDate,
    notes: h.notes,
    items: lines.map(poItemBody),
  };
}

/** index.tsx POFormDialog handleSubmit — no status (server default DRAFT), no purchase company. */
export function poLowStockBody(lines: PoLine[], h: { expectedDate: string; notes: string }): Record<string, unknown> {
  return {
    supplierId: lines[0]?.supplierId ?? "",
    supplierName: lines[0]?.supplierName ?? "",
    expectedDate: h.expectedDate,
    notes: h.notes,
    items: lines.map(poItemBody),
  };
}

/**
 * Split by Supplier — one body per supplier, in first-seen order.
 *   manual   (create.tsx)  → CONFIRMED, that supplier's purchase company
 *   lowStock (index.tsx)   → no status (DRAFT), no purchase company
 */
export function splitBodies(
  lines: PoLine[],
  h: { expectedDate: string; notes: string; purchaseOrgCode: string },
  mode: "manual" | "lowStock",
  supplierOrg: (supplierId: string) => string,
): Record<string, unknown>[] {
  const by = new Map<string, PoLine[]>();
  for (const l of lines) by.set(l.supplierId, [...(by.get(l.supplierId) ?? []), l]);
  return Array.from(by.entries()).map(([sid, ls]) =>
    mode === "manual"
      ? {
          supplierId: sid,
          supplierName: ls[0].supplierName,
          status: "CONFIRMED",
          purchaseOrgCode: supplierOrg(sid) || h.purchaseOrgCode || "HOOKKA",
          expectedDate: h.expectedDate,
          notes: h.notes,
          items: ls.map(poItemBody),
        }
      : { supplierId: sid, supplierName: ls[0].supplierName, expectedDate: h.expectedDate, notes: h.notes, items: ls.map(poItemBody) },
  );
}
export function splitResultToast(ok: number, groups: number): string {
  return ok === groups ? `Created ${ok} POs across ${groups} suppliers` : `${ok}/${groups} POs created — fix the rest and try again`;
}

/** detail.tsx saveEdits payload. */
export function poEditBody(lines: PoLine[], h: { expectedDate: string; notes: string; expectedUpdatedAt?: string }): Record<string, unknown> {
  return {
    // detail.tsx saveEdits: the version this edit started from. The server answers 409 if someone saved
    // since, instead of this save silently overwriting theirs.
    ...(h.expectedUpdatedAt ? { expectedUpdatedAt: h.expectedUpdatedAt } : {}),
    supplierId: lines[0]?.supplierId ?? "",
    supplierName: lines[0]?.supplierName ?? "",
    expectedDate: h.expectedDate,
    notes: h.notes,
    items: lines.map((l) => ({ id: l.id, ...poItemBody(l), receivedQty: l.receivedQty ?? 0 })),
  };
}

/** Normalised material code (create.tsx normMatCode: case + spacing). */
export function normMatCode(code: string): string {
  return (code || "").trim().toUpperCase().replace(/\s+/g, "");
}

export type PickerRow = { rm: RawRow; binding: RawRow; key: string };
/**
 * The Select Materials rows (create.tsx MaterialPickerModal): active RMs ×
 * their bindings on ACTIVE suppliers — one row per supplier (main first), or
 * only the picked supplier's rows. A material with no live binding is not
 * listed (mobile adds lines from bindings only).
 */
export function materialPickerRows(rawMaterials: RawRow[], bindings: RawRow[], activeSupplierIds: Set<string>, supplierId: string): PickerRow[] {
  const out: PickerRow[] = [];
  for (const rm of rawMaterials) {
    if (!rm.isActive) continue;
    const key = normMatCode(s(rm, "itemCode"));
    const seen = new Set<string>();
    const bs = bindings
      .filter((b) => normMatCode(s(b, "materialCode")) === key && activeSupplierIds.has(s(b, "supplierId")))
      .filter((b) => !supplierId || s(b, "supplierId") === supplierId)
      .sort((a, b) => Number(b.isMainSupplier === true) - Number(a.isMainSupplier === true));
    for (const b of bs) {
      const sid = s(b, "supplierId");
      if (seen.has(sid)) continue;
      seen.add(sid);
      out.push({ rm, binding: b, key: `${s(rm, "id")}|${sid}` });
    }
  }
  return out;
}

/** Desktop `binding?.moq || 1`: no binding, or no minimum given (0) → 1. */
export function moqOrOne(b: RawRow | undefined): number {
  return (b && n(b, "moq")) || 1;
}

let uidSeq = 0;
/** Stable client-only id for a form line (React key; never sent). */
export function lineUid(): string {
  uidSeq += 1;
  return `ln-${uidSeq}`;
}

export function lineFromBinding(rm: RawRow, b: RawRow, supplierName: string): PoLine {
  return {
    rmId: s(rm, "id"),
    rmCode: s(rm, "itemCode"),
    rmDescription: s(rm, "description"),
    supplierId: s(b, "supplierId"),
    supplierName,
    supplierSku: s(b, "supplierSku"),
    quantity: moqOrOne(b),
    unitPriceSen: n(b, "unitPrice"),
    unit: s(rm, "baseUOM"),
    moq: n(b, "moq"),
    materialCategory: s(rm, "itemGroup"),
  };
}

/** index.tsx lowStockRMs: active, minStock > 0, balance <= minStock. */
export function lowStockRms(rawMaterials: RawRow[]): RawRow[] {
  return rawMaterials
    .filter((rm) => !!rm.isActive && n(rm, "minStock") > 0 && n(rm, "balanceQty") <= n(rm, "minStock"))
    .sort((a, b) => s(a, "itemGroup").localeCompare(s(b, "itemGroup")) || s(a, "itemCode").localeCompare(s(b, "itemCode")));
}
/** index.tsx buildLowStockPrefill: main binding (else the first with a price, else the first), qty = max(maxStock − balance, MOQ). */
export function lowStockLines(rawMaterials: RawRow[], bindings: RawRow[], nameOf: (supplierId: string) => string): PoLine[] {
  return lowStockRms(rawMaterials).map((rm) => {
    const bs = bindings.filter((b) => s(b, "materialCode") === s(rm, "itemCode"));
    const main = bs.find((b) => b.isMainSupplier === true) ?? bs.find((b) => n(b, "unitPrice") > 0) ?? bs[0];
    const moq = moqOrOne(main);
    const sid = main ? s(main, "supplierId") : "";
    return {
      rmId: s(rm, "id"),
      rmCode: s(rm, "itemCode"),
      rmDescription: s(rm, "description"),
      supplierId: sid,
      supplierName: sid ? nameOf(sid) : "",
      supplierSku: main ? s(main, "supplierSku") : "",
      quantity: Math.max(n(rm, "maxStock") - n(rm, "balanceQty"), moq),
      unitPriceSen: main ? n(main, "unitPrice") : 0,
      unit: s(rm, "baseUOM"),
      moq,
      materialCategory: s(rm, "itemGroup"),
    };
  });
}

/** detail.tsx poItemToEditLine — an existing PO line as an editable line. */
export function lineFromPoItem(it: RawRow, supplierId: string, supplierName: string): PoLine {
  return {
    id: s(it, "id"),
    rmId: "",
    rmCode: s(it, "materialCode"),
    rmDescription: s(it, "materialName"),
    supplierId,
    supplierName,
    supplierSku: s(it, "supplierSKU"),
    quantity: n(it, "quantity"),
    unitPriceSen: n(it, "unitPriceSen"),
    unit: s(it, "unit"),
    moq: 0,
    materialCategory: s(it, "materialCategory"),
    receivedQty: n(it, "receivedQty"),
  };
}

export function bulkSubmitEligible(pos: RawRow[]): RawRow[] {
  return pos.filter((p) => s(p, "status") === "DRAFT");
}

// ---------------------------------------------------------------------------
// Goods receipt.
// ---------------------------------------------------------------------------
export const GRN_POST_NEEDS_ARRIVAL = "Mark arrived first before posting to stock";
export const RECEIVED_BY_ERROR = "Enter the name of the person who received the goods";
export const RECEIVE_QTY_ERROR = "Enter a received quantity for at least one line.";

/** GrnReceiveSheet remainingOf: availableQty, else quantity − receivedQty. */
export function receiveRemaining(it: RawRow): number {
  const avail = n(it, "availableQty");
  return avail > 0 ? avail : Math.max(0, n(it, "quantity") - n(it, "receivedQty"));
}

/**
 * The mobile receive body — GrnReceiveSheet's, byte for byte (goods in hand
 * → arrival ARRIVED → the server posts it to stock on create). Received By
 * is checked first, as desktop grn/create.tsx does.
 */
export function grnReceiveBody(
  po: RawRow,
  qtyByIndex: (i: number) => number,
  receivedBy: string,
  notes: string,
): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  if (!receivedBy.trim()) return { ok: false, error: RECEIVED_BY_ERROR };
  const lines = rows(po.items)
    .map((it, i) => ({ poItemIndex: i, poItemId: it.id ? String(it.id) : null, q: qtyByIndex(i) }))
    .filter((x) => x.q > 0)
    .map(({ poItemIndex, poItemId, q }) => ({ poItemIndex, poItemId, receivedQty: q, acceptedQty: q, rejectedQty: 0, rejectionReason: "" }));
  if (lines.length === 0) return { ok: false, error: RECEIVE_QTY_ERROR };
  return {
    ok: true,
    body: {
      poId: s(po, "id"),
      purchaseOrgCode: s(po, "purchaseOrgCode") || "HOOKKA",
      receivedBy: receivedBy.trim(),
      notes: notes.trim(),
      ocrUsed: false,
      arrival_state: "ARRIVED",
      items: lines,
    },
  };
}

export type GrnActionKey = "POST" | "CREATE_INVOICE" | "CANCEL" | "PDF";
export type GrnActions = { primary: GrnActionKey | null; postBlocked: boolean; menu: GrnActionKey[] };
/**
 * grn-detail.tsx header, minus Approve (BUG-2026-10-21-344) and Create
 * Purchase Return (out of scope). Create Invoice shows on every POSTED
 * receipt, as desktop; the PI create caps lines at availableQty.
 */
export function grnActions(g: RawRow): GrnActions {
  const st = s(g, "status");
  const cancelled = st === "CANCELLED";
  const menu: GrnActionKey[] = ["PDF"];
  if (!cancelled) menu.push("CANCEL");
  if (cancelled) return { primary: null, postBlocked: false, menu };
  if (st !== "POSTED") return { primary: "POST", postBlocked: arrivalOf(g) !== "ARRIVED", menu };
  // BUG-2026-12-01-711: nothing left to bill on THIS receipt → no Create
  // Invoice (it invited a duplicate). Judged per receipt, from its own lines,
  // so a fully billed receipt never hides the button on another receipt of
  // the same PO.
  if (grnFullyInvoiced(g)) return { primary: null, postBlocked: false, menu };
  return { primary: "CREATE_INVOICE", postBlocked: false, menu };
}

/**
 * BUG-2026-12-01-711: every accepted line of this receipt is billed
 * (invoicedQty ≥ acceptedQty). A receipt with nothing accepted is not
 * "fully invoiced" — there is nothing to judge.
 */
export function grnFullyInvoiced(g: RawRow): boolean {
  const lines = rows(g.items).filter((it) => n(it, "acceptedQty") > 0);
  return lines.length > 0 && lines.every((it) => n(it, "invoicedQty", "invoiced_qty") >= n(it, "acceptedQty"));
}
/** Some, not all, of this receipt is billed. */
export function grnPartlyInvoiced(g: RawRow): boolean {
  return !grnFullyInvoiced(g) && rows(g.items).some((it) => n(it, "invoicedQty", "invoiced_qty") > 0);
}

/** The id of the GRN a purchase invoice's auto stock-in makes (api/lib/pi-auto-grn.ts autoGrnIdForPi). */
export const autoGrnIdForPi = (piId: string): string => `grn-pi-${piId}`;

/**
 * BUG-2026-12-01-711 (list card): the GRN an invoice card names. The card
 * looked up only the header `grnId`, which an invoice's own auto stock-in
 * never sets — so PI-2611-154's card said "No GRN" though it made
 * GRN-2611-039. Header link first, else the invoice's auto stock-in GRN
 * (unless that was cancelled). Lines billed against other GRNs are on the
 * detail page (server linkedGRNs); the list has no line data.
 */
export function piListGrn(pi: RawRow, grnById: Map<string, RawRow>): RawRow | null {
  const hdr = grnById.get(s(pi, "grnId", "grn_id"));
  if (hdr) return hdr;
  const auto = grnById.get(autoGrnIdForPi(s(pi, "id")));
  return auto && s(auto, "status") !== "CANCELLED" ? auto : null;
}

/**
 * BUG-2026-12-01-711: which invoices belong on a GRN's lineage. Mobile used
 * to match only `pi.grnId === grn.id`, but grn_id is set only when the PI is
 * raised FROM a GRN — a GRN the invoice created (auto stock-in,
 * "grn-pi-<piId>") never matched, so every such receipt said "Not created".
 *   • "grn"  — raised from this receipt, or this receipt is its auto stock-in;
 *   • "po"   — another invoice on the same PO (desktop grn-detail.tsx's rule),
 *              shown as context, never as "this receipt is billed".
 * Cancelled / void invoices are left out.
 */
export function grnLinkedInvoices(grn: RawRow, invoices: RawRow[]): Array<{ pi: RawRow; via: "grn" | "po" }> {
  const id = s(grn, "id");
  const poId = s(grn, "poId", "po_id");
  const out: Array<{ pi: RawRow; via: "grn" | "po" }> = [];
  for (const p of invoices) {
    const st = s(p, "status");
    if (st === "CANCELLED" || st === "VOID") continue;
    if ((id && s(p, "grnId", "grn_id") === id) || (id && autoGrnIdForPi(s(p, "id")) === id)) out.push({ pi: p, via: "grn" });
    else if (poId && s(p, "purchaseOrderId", "purchase_order_id") === poId) out.push({ pi: p, via: "po" });
  }
  return out;
}
export const GRN_ACTION_PERMS: Record<GrnActionKey, [string, string][]> = {
  POST: [["grn", "update"]],
  CANCEL: [["grn", "delete"]],
  CREATE_INVOICE: [["purchase-invoices", "create"]],
  PDF: [],
};

/** grn-detail.tsx cancelReceipt lines (an Approved receipt has posted stock too). */
export function grnCancelLines(g: RawRow): string[] {
  const released = rows(g.items)
    .filter((it) => n(it, "acceptedQty") > 0)
    .map((it) => `${s(it, "materialName") || s(it, "materialCode")}: ${n(it, "acceptedQty")}`)
    .join(", ");
  const poLabel = s(g, "poNumber") || s(g, "poId");
  const st = s(g, "status");
  return [
    poLabel
      ? `PO ${poLabel} gets this quantity back and becomes receivable again${released ? ` — ${released}.` : "."}`
      : `This receipt has no linked purchase order${released ? ` — ${released}.` : "."}`,
    st === "POSTED" || st === "CONFIRMED"
      ? "The stock it posted is removed from on hand, and the receipt's inventory lots are reversed."
      : "No stock was posted, so nothing leaves inventory.",
    "The receipt stays on file as CANCELLED and cannot be reopened.",
  ];
}

export type LandedCost = { productSen: number; shippingSen: number; dutySen: number; totalSen: number; currency: string; rate: number };
/** grn-detail.tsx: landed = product total + shipping + duty (no FX applied). */
export function landedCost(g: RawRow): LandedCost {
  const productSen = n(g, "totalAmount");
  const shippingSen = n(g, "shipping_cost_sen");
  const dutySen = n(g, "customs_duty_sen");
  return {
    productSen,
    shippingSen,
    dutySen,
    totalSen: n(g, "landed_cost_sen") || productSen + shippingSen + dutySen,
    currency: s(g, "currency") || "MYR",
    rate: n(g, "exchange_rate"),
  };
}

// ---------------------------------------------------------------------------
// Purchase invoice — actions.
// ---------------------------------------------------------------------------
export type PiActionKey = "CONFIRM" | "MARK_PAID" | "EDIT" | "DELETE" | "VOID" | "RESTORE" | "PDF";
export type PiActions = { primary: PiActionKey | null; menu: PiActionKey[] };

/** PurchaseInvoiceDetail.tsx canVoid (the server's requireFinance is the same three roles). */
export function canVoidRole(role: string | null | undefined): boolean {
  const r = (role || "").toUpperCase();
  return r === "FINANCE" || r === "SUPER_ADMIN" || r === "ADMIN";
}

export function piActions(p: RawRow, canVoid: boolean): PiActions {
  const raw = s(p, "status");
  const st = normalizePiStatus(raw);
  const menu: PiActionKey[] = [];
  let primary: PiActionKey | null = null;
  // PI_STATUS_ACTIONS is keyed on the RAW status: legacy PENDING_APPROVAL → Confirm.
  if (raw === "DRAFT" || raw === "PENDING_APPROVAL") primary = "CONFIRM";
  else if (st === "CONFIRMED") primary = "MARK_PAID";
  else if (st === "CANCELLED" && canVoid) primary = "RESTORE";
  if (isPiEditable(raw)) menu.push("EDIT");
  menu.push("PDF");
  if (st === "DRAFT") menu.push("DELETE");
  if (st !== "DRAFT" && st !== "CANCELLED" && canVoid) menu.push("VOID");
  return { primary, menu };
}
export const PI_STATUS_TARGET: Partial<Record<PiActionKey, string>> = { CONFIRM: "CONFIRMED", MARK_PAID: "PAID" };
export const PI_ACTION_PERMS: Record<PiActionKey, [string, string][]> = {
  CONFIRM: [["purchase-invoices", "update"]],
  MARK_PAID: [["purchase-invoices", "update"]],
  EDIT: [["purchase-invoices", "update"]],
  DELETE: [["purchase-invoices", "delete"]],
  VOID: [],
  RESTORE: [],
  PDF: [],
};

/** pi.tsx Mark Paid: a foreign PI settles at the payment-day rate. */
export function markPaidBody(p: RawRow, rateInput: string): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  if (!isForeign(p)) return { ok: true, body: { status: "PAID" } };
  const r = parseFloat(rateInput);
  if (!Number.isFinite(r) || r <= 0) return { ok: false, error: `Enter the payment-day rate (MYR per 1 ${s(p, "currency")}).` };
  return { ok: true, body: { status: "PAID", payFxRate: r } };
}

// ---------------------------------------------------------------------------
// Purchase invoice — create / import / edit.
// ---------------------------------------------------------------------------
export type PiLine = {
  materialCode: string;
  materialName: string;
  supplierSku: string;
  qty: number;
  unitPriceSen: number;
  grnItemId: string | null;
  poId: string | null;
  /**
   * The PO LINE this bills (BUG-2026-12-01-710) — as desktop pi/create.tsx
   * sends it, so the server's per-line ceiling and the auto stock-in do not
   * have to guess the line from a material code two lines may share.
   */
  poItemId?: string | null;
  /** SST for this line, sen (desktop's per-line SST). */
  taxSen?: number;
  /** Client-only React key (lineUid); not part of any request body. */
  uid?: string;
  /** Import ceiling (availableQty), when the line came from a GRN / PO. */
  max?: number;
};

/** Qty × unit price (sen), desktop lineGrossSen. */
export function piLineSen(l: { qty: number; unitPriceSen: number }): number {
  return Math.round((Number(l.qty) || 0) * roundUnitPriceSen(Number(l.unitPriceSen) || 0));
}

/**
 * pi/create.tsx totals, as SAVED: the invoice discount is spread over the named lines by gross, and an SST override
 * above zero replaces the per-line SST, spread by net amount with the last line taking the rounding. All sen.
 * Returns one discount / tax per line passed in (unnamed lines are not saved, so they get 0).
 */
export function piCreateTotals(lines: PiLine[], invoiceDiscountSen = 0, sstOverrideSen = 0) {
  const named = lines.map((l) => l.materialName.trim() !== "");
  const gross = lines.map((l, i) => (named[i] ? piLineSen(l) : 0));
  const discounts = allocateDiscountSen(gross, invoiceDiscountSen);
  const net = gross.map((g, i) => g - discounts[i]);
  const sum = (a: number[]) => a.reduce((t, v) => t + v, 0);
  const grossSen = sum(gross);
  const discountSen = sum(discounts);
  const netSen = grossSen - discountSen;
  const lastNamed = named.lastIndexOf(true);
  let allocated = 0;
  const taxes = lines.map((l, i) => {
    if (!named[i]) return 0;
    if (!(sstOverrideSen > 0)) return Math.max(0, Math.round(l.taxSen ?? 0));
    if (netSen <= 0) return 0;
    if (i === lastNamed) return Math.max(0, sstOverrideSen - allocated);
    const t = Math.round((sstOverrideSen * net[i]) / netSen);
    allocated += t;
    return t;
  });
  const taxSen = sum(taxes);
  return { grossSen, discountSen, taxSen, totalSen: netSen + taxSen, discounts, taxes };
}

/** pi/create.tsx handleSave, in its order. */
export function piCreateError(supplierId: string, lines: PiLine[]): string | null {
  if (!supplierId) return "Select a supplier";
  if (lines.filter((l) => l.materialName.trim()).length === 0) return "Add at least one item";
  if (lines.some((l) => l.max != null && l.qty > l.max)) return "A line exceeds the quantity available to invoice.";
  return null;
}

export function piMismatchError(currentName: string, otherName: string): string {
  return `This invoice is for ${currentName || "this supplier"}. Create a separate PI for ${otherName}.`;
}

/** convert-to-pi-modal.tsx GRN picker: non-cancelled, POSTED first. */
export function grnImportCandidates(grns: RawRow[], supplierId: string): RawRow[] {
  const base = grns.filter((g) => s(g, "status") !== "CANCELLED" && (!supplierId || s(g, "supplierId") === supplierId));
  return [...base.filter((g) => s(g, "status") === "POSTED"), ...base.filter((g) => s(g, "status") !== "POSTED")];
}
/** convert-to-pi-modal.tsx PO picker: not CANCELLED / DRAFT / CLOSED. */
export function poImportCandidates(pos: RawRow[], supplierId: string): RawRow[] {
  return pos.filter((p) => !["CANCELLED", "DRAFT", "CLOSED"].includes(s(p, "status")) && (!supplierId || s(p, "supplierId") === supplierId));
}

export type ImportPick = { id: string; name: string; sub: string; avail: number };
/** Step 2 rows of the picker: every line with its availableQty. */
export function importRows(source: "grn" | "po", doc: RawRow): ImportPick[] {
  return rows(doc.items).map((l) => ({
    id: s(l, "id"),
    name: s(l, "materialName"),
    sub: source === "grn" ? s(l, "materialCode") : s(l, "supplierSKU") || s(l, "materialCode"),
    avail: n(l, "availableQty"),
  }));
}
/** convert-to-pi-modal.tsx handleConfirm — the picked lines as PI lines. */
export function importLines(source: "grn" | "po", doc: RawRow, qty: Record<string, number>): PiLine[] {
  const out: PiLine[] = [];
  for (const l of rows(doc.items)) {
    const want = Number(qty[s(l, "id")]) || 0;
    if (want <= 0) continue;
    out.push(
      source === "grn"
        ? {
            materialCode: s(l, "materialCode"),
            materialName: s(l, "materialName"),
            supplierSku: s(l, "materialCode"),
            qty: want,
            unitPriceSen: n(l, "unitPrice"),
            grnItemId: s(l, "id"),
            poId: s(doc, "poId") || null,
            max: n(l, "availableQty"),
          }
        : {
            materialCode: s(l, "materialCode"),
            materialName: s(l, "materialName"),
            supplierSku: s(l, "supplierSKU"),
            qty: want,
            unitPriceSen: n(l, "unitPriceSen"),
            grnItemId: null,
            poId: s(doc, "id"),
            poItemId: s(l, "id") || null,
            max: n(l, "availableQty"),
          },
    );
  }
  return out;
}
/** pi/create.tsx ?poId= deep-link (PO "Create Invoice"): every line at full quantity. */
export function poDeepLinkLines(po: RawRow): PiLine[] {
  return rows(po.items).map((it) => ({
    materialCode: s(it, "materialCode"),
    materialName: s(it, "materialName"),
    supplierSku: s(it, "supplierSKU"),
    qty: n(it, "quantity"),
    unitPriceSen: n(it, "unitPriceSen"),
    grnItemId: null,
    poId: s(po, "id"),
    poItemId: s(it, "id") || null,
  }));
}
/** pi/create.tsx ?grnId= deep-link (GRN "Create Invoice"): lines with something left to invoice. */
export function grnDeepLinkLines(grn: RawRow): PiLine[] {
  return rows(grn.items)
    .map((it) => ({ it, remaining: it.availableQty != null ? n(it, "availableQty") : n(it, "acceptedQty") }))
    .filter((x) => x.remaining > 0)
    .map(({ it, remaining }) => ({
      materialCode: s(it, "materialCode"),
      materialName: s(it, "materialName"),
      supplierSku: "",
      qty: remaining,
      unitPriceSen: n(it, "unitPrice"),
      grnItemId: s(it, "id"),
      poId: s(grn, "poId") || null,
      max: remaining,
    }));
}

/**
 * pi/create.tsx handleConvert merge: a GRN source replaces the lines (only
 * one GRN per PI); a further PO appends, skipping a (PO, material) already
 * billed. Returns the new lines + remark.
 */
export function mergeImport(
  prev: PiLine[],
  incoming: PiLine[],
  opts: { source: "grn" | "po"; hasGrnSource: boolean; prevRemarks: string; docLabel: string },
): { lines: PiLine[]; remarks: string; appended: boolean } {
  const kept = prev.filter((l) => l.materialName.trim() || l.qty > 0);
  const append = kept.length > 0 && opts.source === "po" && !opts.hasGrnSource;
  const label = opts.source === "grn" ? `From GRN ${opts.docLabel}` : `Created from PO ${opts.docLabel}`;
  if (!append) return { lines: incoming, remarks: label, appended: false };
  // Keyed by the PO LINE when known (desktop's lineKey): two blank-code lines are not one line.
  const key = (l: PiLine) => (l.poItemId ? `item:${l.poItemId}` : `${l.poId ?? ""}:${l.materialCode}`);
  const seen = new Set(kept.map(key));
  return {
    lines: [...kept, ...incoming.filter((l) => !seen.has(key(l)))],
    remarks: opts.prevRemarks ? `${opts.prevRemarks} + PO ${opts.docLabel}` : label,
    appended: true,
  };
}

/** pi/create.tsx handleSave payload. */
export function piCreateBody(h: {
  supplierId: string;
  supplierName: string;
  invoiceDate: string;
  remarks: string;
  purchaseOrgCode: string;
  supplierInvoiceNo: string;
  supplierDoNo: string;
  purchaseOrderId: string | null;
  grnId: string | null;
  lines: PiLine[];
  invoiceDiscountSen?: number;
  sstOverrideSen?: number;
}): Record<string, unknown> {
  const valid = h.lines.filter((l) => l.materialName.trim() !== "");
  const totals = piCreateTotals(valid, h.invoiceDiscountSen, h.sstOverrideSen);
  const body: Record<string, unknown> = {
    supplierId: h.supplierId,
    supplierName: h.supplierName,
    invoiceDate: h.invoiceDate,
    remarks: h.remarks,
    status: "DRAFT",
    purchaseOrgCode: h.purchaseOrgCode,
    supplierInvoiceNo: h.supplierInvoiceNo.trim() || null,
    supplierDoNo: h.supplierDoNo.trim() || null,
    items: valid.map((l, i) => ({
      materialCode: l.materialCode.trim() || null,
      materialName: l.materialName.trim(),
      supplierSku: l.supplierSku.trim() || null,
      qty: Number(l.qty) || 0,
      unitPriceSen: roundUnitPriceSen(Number(l.unitPriceSen) || 0),
      taxSen: totals.taxes[i],
      discountSen: totals.discounts[i],
      lineType: "STOCKED",
      grnItemId: l.grnItemId ?? null,
      // BUG-2026-12-01-710: only a line that really came off a PO says so
      // (desktop sends `l.poId ?? null`). Stamping the header PO on a
      // hand-added line made the server measure it against that PO's
      // ceiling — a valid extra line was refused, or ate the PO's room.
      poId: l.poId ?? null,
      poItemId: l.poItemId ?? null,
      // No `uom`: mobile cannot bill in another unit, and a uom without its
      // poQty would make the server's ceiling count this line as 0 (HK-0149).
    })),
  };
  if (h.purchaseOrderId) body.purchaseOrderId = h.purchaseOrderId;
  if (h.grnId) body.grnId = h.grnId;
  return body;
}

export type PiEditLine = {
  /** Client-only React key; not part of the request body. */
  uid?: string;
  materialCode: string;
  materialName: string;
  supplierSku: string;
  qty: string;
  unitPriceSen: number;
  taxSen: number;
  discountSen: number;
  lineType: string;
  grnItemId: string | null;
  /** Line notes round-trip untouched: a PUT replaces every line, so an omitted field would erase it. */
  notes?: string | null;
  /**
   * The PO this line is billed against, echoed back untouched (the GET returns it). The PUT stores a line's own `poId`, and
   * otherwise falls back to the line's OLD `poId`, then the HEADER PO; sending it keeps every line of a multi-PO invoice where it was.
   */
  poId?: string | null;
  /**
   * The stored line this is. main's PUT mints new line ids on every save, but uses this id to hand the new line its OLD line's
   * `poItemId`, `uom` and `poQty` (HK-0107, T-006 R8, HK-0149) when the request omits them; without it those are stored empty
   * (pinned in tests/pi-source-document.test.mjs). Null on a line added in the sheet.
   */
  id?: string | null;
};
export function piEditLines(p: RawRow): PiEditLine[] {
  return rows(p.items).map((it) => ({
    uid: lineUid(),
    materialCode: s(it, "materialCode"),
    materialName: s(it, "materialName"),
    supplierSku: s(it, "supplierSku"),
    qty: String(n(it, "qty")),
    unitPriceSen: n(it, "unitPriceSen"),
    taxSen: n(it, "taxSen"),
    discountSen: n(it, "discountSen"),
    lineType: s(it, "lineType") || "STOCKED",
    grnItemId: it.grnItemId == null ? null : String(it.grnItemId),
    notes: it.notes == null ? null : String(it.notes),
    poId: it.poId == null || String(it.poId).trim() === "" ? null : String(it.poId).trim(),
    id: it.id == null || String(it.id).trim() === "" ? null : String(it.id).trim(),
  }));
}
/** PurchaseInvoiceDetail.tsx handleSaveEdit checks. */
export function piEditError(lines: PiEditLine[]): string | null {
  for (const l of lines) {
    if (!l.materialName.trim()) return "Every line needs a description.";
    if (!(parseFloat(l.qty) >= 0)) return "Every line needs a valid quantity.";
  }
  return null;
}
/**
 * The invoice discount is kept (re-spread over the edited goods lines, as
 * desktop's dDiscountSen = Σ line discount); tax per line is kept as entered.
 */
export function piEditTotals(lines: PiEditLine[]): { totalSen: number; discounts: number[] } {
  const gross = lines.map((l) => Math.round((parseFloat(l.qty) || 0) * roundUnitPriceSen(l.unitPriceSen)));
  const docDiscount = lines.reduce((a, l) => a + l.discountSen, 0);
  const discounts = allocateDiscountSen(gross, docDiscount, lines.map((l) => l.lineType !== "TAX"));
  const goods = gross.reduce((a, g, i) => (lines[i].lineType === "TAX" ? a : a + g), 0);
  const tax = lines.reduce((a, l, i) => a + l.taxSen + (l.lineType === "TAX" ? gross[i] : 0), 0);
  return { totalSen: goods - discounts.reduce((a, v) => a + v, 0) + tax, discounts };
}
export function piEditBody(
  h: { invoiceDate: string; dueDate: string; remarks: string; supplierInvoiceNo: string; supplierDoNo: string },
  lines: PiEditLine[],
): Record<string, unknown> {
  const { discounts } = piEditTotals(lines);
  return {
    invoiceDate: h.invoiceDate || undefined,
    dueDate: h.dueDate || undefined,
    remarks: h.remarks,
    supplierInvoiceNo: h.supplierInvoiceNo.trim() || null,
    supplierDoNo: h.supplierDoNo.trim() || null,
    items: lines.map((l, i) => ({
      materialCode: l.materialCode.trim() || null,
      materialName: l.materialName.trim(),
      supplierSku: l.supplierSku.trim() || null,
      qty: parseFloat(l.qty) || 0,
      unitPriceSen: roundUnitPriceSen(l.unitPriceSen),
      taxSen: Math.max(0, Math.round(l.taxSen)),
      discountSen: discounts[i],
      lineType: l.lineType,
      grnItemId: l.grnItemId,
      notes: l.notes ?? null,
      // only when the GET told us: an invented null would be read as "the header PO" and move the line
      ...(l.poId ? { poId: l.poId } : {}),
      // the line's own id: main hands the new line its old line's PO line and unit through it; a new line has none
      ...(l.id ? { id: l.id } : {}),
    })),
  };
}
/** A CONFIRMED (or legacy APPROVED) PI whose total changes asks first. */
export function piEditNeedsConfirm(p: RawRow, newTotalSen: number): boolean {
  return ["CONFIRMED", "APPROVED"].includes(s(p, "status")) && newTotalSen !== n(p, "amountSen");
}
