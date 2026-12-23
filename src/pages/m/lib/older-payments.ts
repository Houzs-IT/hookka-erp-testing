// ---------------------------------------------------------------------------
// older-payments — the money-out documents the desktop's Payment Vouchers list merges in beside the vouchers
// (src/pages/accounting/index.tsx buildPayRows), shown on the phone READ-ONLY (Phase 8, F8-B1):
//   SP  Supplier Payment            GET /api/supplier-payments                          (invoices:read)
//   OCP Other Creditor Payment      GET /api/accounting/other-party-payments?type=CREDITOR   (accounting:read)
//   FT  Fund Transfer (old page)    GET /api/accounting/fund-transfers                  (accounting:read)
// They post when they are saved (no approval ladder), so a live one reads "Approved" and a void one "Cancelled",
// as on the desktop's chips. A supplier / creditor payment that carries a voucher's own number is the same payment seen
// from the other side: it is listed once, as the voucher (the desktop's rule), never twice here.
// Pure — no network, no writes. The phone never voids, deletes or re-allocates these.
// ---------------------------------------------------------------------------

export type OlderDoor = "SP" | "OCP" | "FT";
export const OLDER_DOOR_LABEL: Record<OlderDoor, string> = { SP: "Supplier payment", OCP: "Other creditor payment", FT: "Fund transfer" };

type SpLine = { piNo?: string; supplierInvoiceNo?: string; purchaseInvoiceId?: string; amountSen: number };
export type SupplierPaymentLike = { paymentNo: string; supplierName?: string; date?: string; totalBankSen: number; lifecycleState?: string; bankAccount?: string | null; reference?: string; lines: SpLine[] };
export type OtherPaymentLike = { paymentNo: string; partyName: string; date?: string; bankAccount?: string; totalSen: number; lifecycleState?: string; reference?: string; lines: { billNo: string; amountSen: number }[] };
export type FundTransferLike = { no: string; date?: string; fromAccount: string; fromName?: string; toAccount: string; toName?: string; amountSen: number; description?: string | null; lifecycleState?: string };

export type OlderLine = { label: string; sub?: string; sen: number };
export type OlderPayment = {
  /** `${door}:${no}` — the route id is `pay:${key}`. */
  key: string;
  door: OlderDoor;
  no: string;
  date: string;
  party: string;
  via: string;
  reference: string;
  note: string;
  totalSen: number;
  /** true = live (posts on save), false = void / deleted. */
  active: boolean;
  /** A supplier payment line with no purchase invoice is an advance (the desktop's rule). */
  advanceOpen: boolean;
  lines: OlderLine[];
};

const day = (v: unknown) => String(v ?? "").slice(0, 10);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

export function buildOlderPayments(
  voucherNos: ReadonlySet<string>,
  sp: readonly SupplierPaymentLike[] | null | undefined,
  ocp: readonly OtherPaymentLike[] | null | undefined,
  ft: readonly FundTransferLike[] | null | undefined,
): OlderPayment[] {
  const out: OlderPayment[] = [];
  for (const g of sp ?? []) {
    if (!g.paymentNo || voucherNos.has(g.paymentNo)) continue;
    out.push({
      key: `SP:${g.paymentNo}`, door: "SP", no: g.paymentNo, date: day(g.date), party: g.supplierName ?? "", via: g.bankAccount ?? "",
      reference: g.reference ?? "", note: plural(g.lines.length, "invoice"), totalSen: g.totalBankSen,
      active: (g.lifecycleState ?? "ACTIVE") === "ACTIVE",
      advanceOpen: g.lines.filter((l) => !l.purchaseInvoiceId && l.amountSen > 0).reduce((s, l) => s + l.amountSen, 0) > 0,
      lines: g.lines.map((l) => ({ label: l.piNo || (l.purchaseInvoiceId ? "Invoice" : "Advance — no invoice yet"), sub: l.supplierInvoiceNo || undefined, sen: l.amountSen })),
    });
  }
  for (const g of ocp ?? []) {
    if (!g.paymentNo || voucherNos.has(g.paymentNo)) continue;
    out.push({
      key: `OCP:${g.paymentNo}`, door: "OCP", no: g.paymentNo, date: day(g.date), party: g.partyName, via: g.bankAccount ?? "",
      reference: g.reference ?? "", note: plural(g.lines.length, "bill"), totalSen: g.totalSen,
      active: (g.lifecycleState ?? "ACTIVE") === "ACTIVE", advanceOpen: false,
      lines: g.lines.map((l) => ({ label: l.billNo || "Bill", sen: l.amountSen })),
    });
  }
  for (const t of ft ?? []) {
    if (!t.no) continue;
    out.push({
      key: `FT:${t.no}`, door: "FT", no: t.no, date: day(t.date), party: `Transfer to ${t.toName || t.toAccount}`, via: t.fromAccount,
      reference: "", note: t.description ?? "", totalSen: t.amountSen, active: (t.lifecycleState ?? "ACTIVE") === "ACTIVE", advanceOpen: false,
      lines: [{ label: `${t.fromName || t.fromAccount} → ${t.toName || t.toAccount}`, sen: t.amountSen }],
    });
  }
  return out.sort((a, b) => b.date.localeCompare(a.date) || b.no.localeCompare(a.no));
}

export type OlderChip = "ALL" | "APPROVED" | "ADVANCE_OPEN" | "CANCELLED";
/** The desktop's chip rule for a document outside the ladder: live = Approved, anything else = Cancelled. */
export const olderChipMatches = (p: OlderPayment, chip: OlderChip): boolean =>
  chip === "ALL" ? true : chip === "ADVANCE_OPEN" ? p.active && p.advanceOpen : chip === "CANCELLED" ? !p.active : p.active;

/** The route id for a phone detail page of one of these documents, and back. */
export const olderRouteId = (p: Pick<OlderPayment, "key">): string => `pay:${p.key}`;
export const parseOlderRouteId = (id: string): { door: OlderDoor; no: string } | null => {
  const m = /^pay:(SP|OCP|FT):(.+)$/.exec(id);
  return m ? { door: m[1] as OlderDoor, no: m[2] } : null;
};

/** What the phone may do with these documents: nothing but read. Void, delete, re-allocate stay on the desktop. */
export const OLDER_PAYMENT_ACTIONS: readonly string[] = [];
