// ---------------------------------------------------------------------------
// three-way-pairing.ts — pair a PO's lines with its goods-receipt and invoice
// lines, one row per PO line (BUG-2026-12-01-712).
//
// GET /api/three-way-match/by-po used to key PO lines by
// deriveMatCode(materialName, supplierSKU) — the supplier's SKU ("OST- BN 629")
// or the description — and GRN / PI lines by their material code ("BN 629").
// The keys never met: every item split into a PO-only row ("GRN 0, Match") and
// a GRN/PI-only row ("PO 0, Variance"), and the footer showed false
// over-billed / under-delivered figures on 21 of the 25 newest received POs.
//
// A receipt or invoice line is paired to a PO line by, in order:
//   1. its PO line id (po_item_id) — every line written since T-006 R8;
//   2. GRN only: the legacy position (poItemIndex) in the PO as displayed
//      (PO_ITEMS_ORDER) — ONLY if that PO line's code or name agrees, because
//      imported GRNs carry stale positions;
//      PI only: its GRN line (grn_item_id) → that GRN line's PO line;
//   3. the material code (case- and punctuation-blind; the PO line's own
//      code, its supplier SKU, or the "CODE - name" prefix);
//   4. the name.
// When 3 or 4 match several PO lines (one material ordered twice), the qty
// fills them in PO order up to each line's ordered qty; any surplus lands on
// the last. A line that matches nothing becomes its own "unmatched" row — a
// genuine variance, never silently dropped.
//
// The per-row verdict is the EXISTING desktop rule, unchanged (owner
// 2026-12-01: this branch is mobile parity; desktop behaviour is the source
// of truth): MATCH / VARIANCE only, judged qty and value against the PO,
// with "nothing received / nothing billed" counting as matched. Only the
// pairing and the split amounts are corrected here.
//
// Pure: no database. The route loads the rows; tests feed fixtures.
// ---------------------------------------------------------------------------

export type PairPoLine = {
  id: string;
  materialCode?: string | null;
  materialName?: string | null;
  supplierSKU?: string | null;
  materialCategory?: string | null;
  unit?: string | null;
  quantity: number;
  unitPriceSen: number;
  totalSen: number;
};
export type PairGrnLine = {
  id?: string | null;
  poItemId?: string | null;
  poItemIndex?: number | null;
  materialCode?: string | null;
  materialName?: string | null;
  acceptedQty: number;
  unitPrice: number;
};
export type PairPiLine = {
  poItemId?: string | null;
  grnItemId?: string | null;
  materialCode?: string | null;
  materialName?: string | null;
  qty: number;
  unitPriceSen: number;
  lineTotalSen: number;
};

export type ThreeWayStatus = "MATCH" | "VARIANCE";

export type ThreeWayRow = {
  /** The PO line this row is; null on an unmatched receipt / invoice row. */
  poItemId: string | null;
  materialCode: string;
  materialName: string;
  materialCategory: string;
  unit: string;
  poQty: number;
  grnQty: number;
  piQty: number;
  poUnitPriceSen: number;
  grnUnitPriceSen: number;
  piUnitPriceSen: number;
  poLineSen: number;
  grnLineSen: number;
  piLineSen: number;
  qtyVarianceVsPo: number;
  piVsPoQtyVariance: number;
  senVarianceVsPo: number;
  piVsPoSenVariance: number;
  fabricVariancePct: number | null;
  fabricFlagged: boolean;
  status: ThreeWayStatus;
};

const QTY_TOL = 1e-6;
const FABRIC_TOL_PCT = 2;

const norm = (v: string | null | undefined): string => (v ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");

/** "RM-CODE - description" → "RM-CODE" (the legacy PO line naming). */
function codePrefix(name: string | null | undefined): string {
  if (!name) return "";
  const idx = name.indexOf(" - ");
  return idx > 0 ? name.slice(0, idx).trim() : "";
}

function poCodes(p: PairPoLine): Set<string> {
  return new Set([norm(p.materialCode), norm(p.supplierSKU), norm(codePrefix(p.materialName))].filter(Boolean));
}
function lineCodes(l: { materialCode?: string | null; materialName?: string | null }): string[] {
  return [norm(l.materialCode), norm(codePrefix(l.materialName))].filter(Boolean);
}
const nameKey = (v: string | null | undefined): string => (v ?? "").trim().toUpperCase().replace(/\s+/g, " ");

type RowKind = "PO_LINE" | "UNMATCHED_RECEIPT" | "UNMATCHED_INVOICE";
type Acc = ThreeWayRow & { _kind: RowKind; _grnPriceSet: boolean; _piPriceSet: boolean };

function blankRow(kind: RowKind, p: Partial<PairPoLine> & { id?: string | null }): Acc {
  return {
    poItemId: kind === "PO_LINE" ? String(p.id) : null,
    _kind: kind,
    materialCode: (p.materialCode || codePrefix(p.materialName) || p.supplierSKU || "").trim(),
    materialName: (p.materialName ?? "").trim(),
    materialCategory: p.materialCategory ?? "",
    unit: p.unit ?? "",
    poQty: kind === "PO_LINE" ? Number(p.quantity) || 0 : 0,
    grnQty: 0,
    piQty: 0,
    poUnitPriceSen: kind === "PO_LINE" ? Number(p.unitPriceSen) || 0 : 0,
    grnUnitPriceSen: 0,
    piUnitPriceSen: 0,
    poLineSen: kind === "PO_LINE" ? Number(p.totalSen) || 0 : 0,
    grnLineSen: 0,
    piLineSen: 0,
    qtyVarianceVsPo: 0,
    piVsPoQtyVariance: 0,
    senVarianceVsPo: 0,
    piVsPoSenVariance: 0,
    fabricVariancePct: null,
    fabricFlagged: false,
    status: "MATCH",
    _grnPriceSet: false,
    _piPriceSet: false,
  };
}

/**
 * Split `qty` across candidate rows in PO order: each takes up to its
 * remaining room (ordered − already filled on that side); surplus → last.
 */
function allocate(cands: Acc[], qty: number, filled: (r: Acc) => number): Array<[Acc, number]> {
  if (cands.length === 1 || !(qty > QTY_TOL)) return [[cands[0], qty]];
  const out: Array<[Acc, number]> = [];
  let left = qty;
  for (let i = 0; i < cands.length && left > QTY_TOL; i++) {
    const r = cands[i];
    const room = i === cands.length - 1 ? left : Math.max(0, r.poQty - filled(r));
    const take = Math.min(room, left);
    if (take > QTY_TOL) {
      out.push([r, take]);
      left -= take;
    }
  }
  if (left > QTY_TOL) out.push([cands[cands.length - 1], left]);
  // A zero-qty line still carries its amount: it goes to the first candidate,
  // never dropped (the split must sum back to the original).
  if (out.length === 0) out.push([cands[0], 0]);
  return out;
}

/**
 * Split a line's amount (integer sen) across the qty parts it was allocated
 * to, so the parts ALWAYS sum back to the amount (reported 2026-12-01: an
 * RM 2.01 invoice line split 1 + 1 became 101 + 101 = RM 2.02, each half
 * rounded on its own). Cumulative rounding: part i = round(total × qty up to
 * and including i / qty) − round(total × qty before i / qty). Every part is
 * whole sen and the last one absorbs the remainder.
 */
export function splitSen(totalSen: number, qtys: number[]): number[] {
  const total = Math.round(Number(totalSen) || 0);
  const all = qtys.reduce((a, q) => a + q, 0);
  if (qtys.length === 0) return [];
  if (!(all > 0)) return qtys.map((_q, i) => (i === qtys.length - 1 ? total : 0));
  const out: number[] = [];
  let cum = 0;
  let prev = 0;
  qtys.forEach((q, i) => {
    cum += q;
    const upTo = i === qtys.length - 1 ? total : Math.round((total * cum) / all);
    out.push(upTo - prev);
    prev = upTo;
  });
  return out;
}

export function pairThreeWay(
  poLines: PairPoLine[],
  grnLines: PairGrnLine[],
  piLines: PairPiLine[],
): ThreeWayRow[] {
  const rows: Acc[] = poLines.map((p) => blankRow("PO_LINE", p));
  const byId = new Map<string, Acc>();
  rows.forEach((r) => byId.set(String(r.poItemId), r));
  const codesOf = poLines.map(poCodes);
  const extra: Acc[] = [];

  const candidates = (l: { materialCode?: string | null; materialName?: string | null }): Acc[] => {
    const codes = lineCodes(l);
    if (codes.length > 0) {
      const hit = rows.filter((_r, i) => codes.some((c) => codesOf[i].has(c)));
      if (hit.length > 0) return hit;
    }
    const nm = nameKey(l.materialName);
    if (nm) {
      const hit = rows.filter((r) => nameKey(r.materialName) === nm);
      if (hit.length > 0) return hit;
    }
    return [];
  };
  const agrees = (r: Acc, i: number, l: { materialCode?: string | null; materialName?: string | null }): boolean => {
    const codes = lineCodes(l);
    if (codes.some((c) => codesOf[i].has(c))) return true;
    const nm = nameKey(l.materialName);
    return !!nm && nm === nameKey(r.materialName);
  };

  // ---- receipts ----
  const grnRowById = new Map<string, Acc>();
  const addGrn = (r: Acc, qty: number, price: number, sen: number) => {
    r.grnQty += qty;
    r.grnLineSen += sen;
    if (!r._grnPriceSet && qty > 0) {
      r.grnUnitPriceSen = price;
      r._grnPriceSet = true;
    }
  };
  for (const gl of grnLines) {
    const qty = Number(gl.acceptedQty) || 0;
    const price = Number(gl.unitPrice) || 0;
    // Exactly as before: accepted qty × unit price, unrounded.
    const lineSen = qty * price;
    let target: Acc | undefined;
    const pid = (gl.poItemId ?? "").trim();
    if (pid) target = byId.get(pid);
    if (!target && typeof gl.poItemIndex === "number" && gl.poItemIndex >= 0 && gl.poItemIndex < rows.length) {
      const r = rows[gl.poItemIndex];
      if (agrees(r, gl.poItemIndex, gl)) target = r;
    }
    if (target) {
      addGrn(target, qty, price, lineSen);
      if (gl.id != null) grnRowById.set(String(gl.id), target);
      continue;
    }
    const cands = candidates(gl);
    if (cands.length === 0) {
      const r = blankRow("UNMATCHED_RECEIPT", { materialCode: gl.materialCode, materialName: gl.materialName });
      addGrn(r, qty, price, lineSen);
      extra.push(r);
      continue;
    }
    const parts = allocate(cands, qty, (r) => r.grnQty);
    // Each part is its own qty × price, so the parts sum to the line's value.
    parts.forEach(([r, q]) => addGrn(r, q, price, q * price));
    // A GRN line split across PO lines points at none for its invoice lines;
    // an invoice line on it then falls back to code, the same allocation.
    if (gl.id != null && parts.length === 1) grnRowById.set(String(gl.id), parts[0][0]);
  }

  // ---- invoices ----
  const addPi = (r: Acc, qty: number, price: number, sen: number) => {
    r.piQty += qty;
    r.piLineSen += sen;
    if (!r._piPriceSet && qty > 0) {
      r.piUnitPriceSen = price;
      r._piPriceSet = true;
    }
  };
  for (const pl of piLines) {
    const qty = Number(pl.qty) || 0;
    const price = Number(pl.unitPriceSen) || 0;
    const sen = Number(pl.lineTotalSen) || 0;
    let target: Acc | undefined;
    const pid = (pl.poItemId ?? "").trim();
    if (pid) target = byId.get(pid);
    if (!target && pl.grnItemId) target = grnRowById.get(String(pl.grnItemId));
    if (target) {
      addPi(target, qty, price, sen);
      continue;
    }
    const cands = candidates(pl);
    if (cands.length === 0) {
      const r = blankRow("UNMATCHED_INVOICE", { materialCode: pl.materialCode, materialName: pl.materialName });
      addPi(r, qty, price, sen);
      extra.push(r);
      continue;
    }
    const parts = allocate(cands, qty, (x) => x.piQty);
    const piSens = splitSen(sen, parts.map(([, q]) => q));
    parts.forEach(([r, q], i) => addPi(r, q, price, piSens[i]));
  }

  return [...rows, ...extra].map(finish);
}

function finish(a: Acc): ThreeWayRow {
  const { _kind, _grnPriceSet, _piPriceSet, ...r } = a;
  r.qtyVarianceVsPo = r.grnQty - r.poQty;
  r.piVsPoQtyVariance = r.piQty - r.poQty;
  r.senVarianceVsPo = r.grnLineSen - r.poLineSen;
  r.piVsPoSenVariance = r.piLineSen - r.poLineSen;

  const cat = r.materialCategory.toUpperCase();
  const isFabric = cat.includes("FABR") || cat === "FABRIC";
  r.fabricVariancePct =
    isFabric && r.poQty > 0 ? Math.round(((r.grnQty - r.poQty) / r.poQty) * 10000) / 100 : null;
  r.fabricFlagged = r.fabricVariancePct !== null && Math.abs(r.fabricVariancePct) > FABRIC_TOL_PCT;

  // The existing desktop rule, verbatim (three-way-match.ts before this branch).
  const piMatched =
    r.piQty === 0 ? true : Math.abs(r.piVsPoQtyVariance) < QTY_TOL && r.piVsPoSenVariance === 0;
  const grnMatched =
    r.grnQty === 0 ? true : Math.abs(r.qtyVarianceVsPo) < QTY_TOL && r.senVarianceVsPo === 0;
  r.status = grnMatched && piMatched ? "MATCH" : "VARIANCE";
  return r;
}

/** Footer: summed over the paired rows (no double count from a split key). */
export function threeWaySummary(rows: ThreeWayRow[]) {
  let overBilledSen = 0;
  let underDeliveredSen = 0;
  let poTotalSen = 0;
  let grnTotalSen = 0;
  let piTotalSen = 0;
  for (const l of rows) {
    poTotalSen += l.poLineSen;
    grnTotalSen += l.grnLineSen;
    piTotalSen += l.piLineSen;
    // Same meaning as before (billed vs PO, received vs PO) — only now per
    // correctly paired row, so a split key no longer counts a line twice.
    if (l.piLineSen > l.poLineSen) overBilledSen += l.piLineSen - l.poLineSen;
    if (l.grnLineSen < l.poLineSen) underDeliveredSen += l.poLineSen - l.grnLineSen;
  }
  return {
    poTotalSen,
    grnTotalSen,
    piTotalSen,
    overBilledSen: Math.round(overBilledSen),
    underDeliveredSen: Math.round(underDeliveredSen),
  };
}
