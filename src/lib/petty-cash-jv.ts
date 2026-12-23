// ---------------------------------------------------------------------------
// petty-cash-jv.ts — Scan Petty Cash on New Journal Entry (owner 2026-12-11
// 「就是 petty cash 的 jv」). The petty cash book (a sheet: Date · payee · Name ·
// In · Out · Balance) plus its receipts become ONE draft journal, the shape
// finance already keys by hand (JE-2607-0002 "Petty Cash Reimburse 30 July
// 2026"): one debit per Out row to the expense account, one credit of the
// whole to petty cash (320-0000 CASH IN HAND). In rows (top-ups) stay out —
// the top-up is its own payment voucher (a bank → petty cash transfer).
//
// Pure: the listing comes from an Excel sheet (read client-side) or from the
// OCR (/api/scan-finance/petty-cash-listing); both land in PettyListing here.
// Nothing here saves anything — it prefills the form for review.
// ---------------------------------------------------------------------------
import { descTokens, guessAccount, normPayee, type AccountGuess, type LearnedLine } from "./scan-account-learn";

/** The petty cash account the July journal credits. */
export const PETTY_CASH_ACCOUNT = "320-0000";

export type PettyRow = {
  /** YYYY-MM-DD, or null when the row has no readable date. */
  date: string | null;
  payee: string;
  name: string;
  inSen: number;
  outSen: number;
  /** The Balance cell as printed, or null when blank. */
  balanceSen: number | null;
};
export type PettyListing = { openingSen: number | null; rows: PettyRow[] };

// ---- cells ----------------------------------------------------------------

/** "10.11.2026", "10/11/26", "2026-11-10" or an Excel serial → YYYY-MM-DD (day first). */
export function parseDateLoose(v: unknown): string | null {
  if (v == null || v === "") return null;
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, "0")}-${String(v.getDate()).padStart(2, "0")}`;
  }
  if (typeof v === "number" && Number.isFinite(v) && v > 20000 && v < 80000) {
    // Excel serial (1900 system): day 25569 = 1970-01-01.
    const d = new Date(Math.round((v - 25569) * 86400000));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  }
  const s = String(v).trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return ymd(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2}|\d{4})$/);
  if (m) return ymd(m[3].length === 2 ? 2000 + +m[3] : +m[3], +m[2], +m[1]);
  return null;
}
function ymd(y: number, mo: number, d: number): string | null {
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** "-459.00", "(459.00)", "1,234.50", "RM 12" or a number → integer sen; null when blank or not money. */
export function moneySen(v: unknown): number | null {
  if (v == null || v === "") return null;
  if (typeof v === "number") return Number.isFinite(v) ? Math.round(v * 100) : null;
  let s = String(v).trim().replace(/RM/gi, "").replace(/[,\s]/g, "").replace(/−/g, "-");
  let neg = false;
  const paren = s.match(/^\((.*)\)$/);
  if (paren) { neg = true; s = paren[1]; }
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  const n = Math.round(Number(s) * 100);
  return neg ? -n : n;
}

// ---- reading the sheet ----------------------------------------------------

const norm = (v: unknown) => String(v ?? "").trim().toLowerCase();

/** The petty cash book from a sheet's rows (first sheet, array of arrays). */
export function listingFromAoa(aoa: unknown[][]): PettyListing | { error: string } {
  const hi = aoa.findIndex((r) => {
    const cells = (r ?? []).map(norm);
    return cells.includes("date") && (cells.includes("out") || cells.includes("balance"));
  });
  if (hi < 0) return { error: "No header row with Date and Out / Balance was found in the sheet." };
  const h = (aoa[hi] ?? []).map(norm);
  const find = (...names: string[]) => h.findIndex((c) => names.includes(c));
  const cDate = find("date");
  const cName = find("name", "description", "particular", "particulars", "details", "item");
  const cIn = find("in", "cash in");
  const cOut = find("out", "cash out");
  const cBal = find("balance", "bal");
  let cPayee = find("payee", "shop", "supplier", "vendor", "paid to", "company");
  if (cPayee < 0) {
    // The owner's sheet leaves the payee column's header blank (between Date and Name).
    const stop = cName >= 0 ? cName : h.length;
    for (let i = cDate + 1; i < stop; i++) if (!h[i]) { cPayee = i; break; }
  }
  if (cOut < 0) return { error: "No Out column was found in the sheet." };
  const cell = (r: unknown[], i: number) => (i >= 0 ? (r ?? [])[i] : undefined);
  let openingSen: number | null = null;
  const rows: PettyRow[] = [];
  for (const r of aoa.slice(hi + 1)) {
    const date = parseDateLoose(cell(r, cDate));
    const payee = String(cell(r, cPayee) ?? "").trim();
    const name = String(cell(r, cName) ?? "").trim();
    const inV = moneySen(cell(r, cIn));
    const outV = moneySen(cell(r, cOut));
    const bal = moneySen(cell(r, cBal));
    if (!inV && !outV) {
      // The opening balance: a balance with nothing else, before any entry.
      if (bal != null && !rows.length && openingSen == null && !payee && !name) openingSen = bal;
      continue;
    }
    rows.push({ date, payee, name, inSen: Math.abs(inV ?? 0), outSen: Math.abs(outV ?? 0), balanceSen: bal });
  }
  return { openingSen, rows };
}

/** The OCR's answer (amounts in ringgit) → PettyListing. */
export function listingFromOcr(raw: unknown): PettyListing {
  const o = (raw ?? {}) as { openingBalance?: unknown; rows?: unknown };
  const rows: PettyRow[] = [];
  for (const x of Array.isArray(o.rows) ? o.rows : []) {
    const r = (x ?? {}) as Record<string, unknown>;
    const inSen = Math.abs(toSenNum(r.in) ?? 0);
    const outSen = Math.abs(toSenNum(r.out) ?? 0);
    if (!inSen && !outSen) continue;
    rows.push({
      date: parseDateLoose(r.date),
      payee: String(r.payee ?? "").trim(),
      name: String(r.name ?? "").trim(),
      inSen,
      outSen,
      balanceSen: toSenNum(r.balance),
    });
  }
  return { openingSen: toSenNum(o.openingBalance), rows };
}
function toSenNum(v: unknown): number | null {
  if (v == null || v === "") return null;
  return typeof v === "number" ? (Number.isFinite(v) ? Math.round(v * 100) : null) : moneySen(v);
}

// ---- checks ----------------------------------------------------------------

export type ListingCheck = {
  totalOutSen: number;
  totalInSen: number;
  /** Opening − Out + In, when the opening is known. */
  expectedClosingSen: number | null;
  /** The last Balance printed on the sheet. */
  listedClosingSen: number | null;
  /** Rows (0-based) whose printed Balance does not follow from the row above — a misread or a typo. */
  breaks: number[];
};

export function checkListing(l: PettyListing): ListingCheck {
  const totalOutSen = l.rows.reduce((s, r) => s + r.outSen, 0);
  const totalInSen = l.rows.reduce((s, r) => s + r.inSen, 0);
  const breaks: number[] = [];
  let running = l.openingSen;
  let listedClosingSen: number | null = null;
  l.rows.forEach((r, i) => {
    if (running != null) running = running - r.outSen + r.inSen;
    if (r.balanceSen != null) {
      if (running != null && Math.abs(running - r.balanceSen) > 1) breaks.push(i);
      // Carry on from the printed figure, so one bad row is flagged once.
      running = r.balanceSen;
      listedClosingSen = r.balanceSen;
    }
  });
  return {
    totalOutSen,
    totalInSen,
    expectedClosingSen: l.openingSen == null ? null : l.openingSen - totalOutSen + totalInSen,
    listedClosingSen,
    breaks,
  };
}

// ---- the journal -----------------------------------------------------------

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** The last day of the month most Out rows fall in (the sheet's month), else null. */
export function jvDateFor(rows: PettyRow[]): string | null {
  const count = new Map<string, number>();
  for (const r of rows) if (r.outSen > 0 && r.date) count.set(r.date.slice(0, 7), (count.get(r.date.slice(0, 7)) ?? 0) + 1);
  if (!count.size) return null;
  const ym = [...count.entries()].sort((a, b) => b[1] - a[1] || b[0].localeCompare(a[0]))[0][0];
  const [y, m] = ym.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${ym}-${String(last).padStart(2, "0")}`;
}

/** "Petty Cash Reimburse 30 November 2026" — the July journal's wording. */
export function jvDescriptionFor(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  return `Petty Cash Reimburse ${d} ${MONTHS[m - 1]} ${y}`;
}

/** A debit line's description: "DJ HARDWARE - TORX KEY". */
export function lineDescription(r: Pick<PettyRow, "payee" | "name">): string {
  return r.payee && r.name ? `${r.payee} - ${r.name}` : r.name || r.payee;
}

/**
 * Which account a petty cash row goes to: first the earlier petty cash
 * journals (lines that credit petty cash — what finance put there before,
 * matched on the words of payee + name), then the payment vouchers' lines
 * (same payee first). `jvHistory` rows carry the journal's number as `payee`,
 * so the hint can name it.
 */
export function guessPettyAccount(
  jvHistory: LearnedLine[],
  pvHistory: LearnedLine[],
  r: Pick<PettyRow, "payee" | "name">,
): AccountGuess {
  const text = [r.payee, r.name].filter(Boolean).join(" ");
  if (descTokens(text).size) {
    const fromJv = guessAccount(jvHistory, null, text);
    if (fromJv) return { accountCode: fromJv.accountCode, source: "payee-description", basis: fromJv.basis };
  }
  return guessAccount(pvHistory, r.payee, r.name || r.payee);
}

// ---- receipts against rows ---------------------------------------------------

export type PettyReceipt = { key: string; payee: string; date: string | null; totalSen: number };
export type RowReceiptStatus =
  | { status: "ok"; receiptKey: string }
  | { status: "amount"; receiptKey: string; receiptSen: number }
  | { status: "none" };

function payeeLike(a: string, b: string): boolean {
  const na = normPayee(a);
  const nb = normPayee(b);
  if (!na || !nb) return false;
  if (na.includes(nb) || nb.includes(na)) return true;
  const ta = descTokens(a);
  for (const w of descTokens(b)) if (ta.has(w)) return true;
  return false;
}
const dayGap = (a: string | null, b: string | null) =>
  a && b ? Math.abs(Date.parse(a) - Date.parse(b)) / 86400000 : 99;

/**
 * Each receipt to at most one Out row, each row to at most one receipt.
 * First the same amount (payee matching or within a week; closest by date,
 * then by payee); then a receipt
 * whose payee matches a row within 3 days but whose amount differs
 * ("amount"). Receipts left over are `extra`. Reminders only — nothing here
 * stops a save.
 */
export function matchReceipts(rows: PettyRow[], receipts: PettyReceipt[]): { rows: RowReceiptStatus[]; extra: string[] } {
  const out: RowReceiptStatus[] = rows.map(() => ({ status: "none" }));
  const taken = new Set<number>();
  const left: PettyReceipt[] = [];
  const score = (r: PettyRow, x: PettyReceipt) => dayGap(r.date, x.date) - (payeeLike(r.payee || r.name, x.payee) ? 50 : 0);
  for (const x of receipts) {
    let best = -1;
    rows.forEach((r, i) => {
      if (taken.has(i) || r.outSen <= 0 || Math.abs(r.outSen - x.totalSen) > 1) return;
      // The same amount alone is not enough: the payee matches, or the dates are within a week.
      if (!payeeLike(r.payee || r.name, x.payee) && dayGap(r.date, x.date) > 7) return;
      if (best < 0 || score(r, x) < score(rows[best], x)) best = i;
    });
    if (best >= 0) { taken.add(best); out[best] = { status: "ok", receiptKey: x.key }; }
    else left.push(x);
  }
  const extra: string[] = [];
  for (const x of left) {
    let best = -1;
    rows.forEach((r, i) => {
      if (taken.has(i) || r.outSen <= 0 || !payeeLike(r.payee || r.name, x.payee) || dayGap(r.date, x.date) > 3) return;
      if (best < 0 || dayGap(r.date, x.date) < dayGap(rows[best].date, x.date)) best = i;
    });
    if (best >= 0) { taken.add(best); out[best] = { status: "amount", receiptKey: x.key, receiptSen: x.totalSen }; }
    else extra.push(x.key);
  }
  return { rows: out, extra };
}
