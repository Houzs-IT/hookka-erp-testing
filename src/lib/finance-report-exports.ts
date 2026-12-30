// ---------------------------------------------------------------------------
// The finance reports' Excel / PDF rows, one builder per report. The computer
// page and the phone screen of a report both call the builder here, so the
// file is the same wherever it is downloaded. The builders came out of
// src/pages/accounting/index.tsx unchanged; they arrange the server's figures
// and add nothing up beyond what the computer page's own table adds up.
// Pure (relative imports only), so the node tests load it.
// ---------------------------------------------------------------------------
import type { Aoa, PdfRowKind } from "./export-report";
import { groupBsEntries, type BsGroupable } from "./bs-groups";
import { periodLabel, type TbSection } from "./finance-reports";

type Built = { aoa: Aoa; kinds: PdfRowKind[] };
/** Money in ringgit, blank for nothing. */
const orBlank = (sen: number) => (sen ? sen / 100 : "");

// ---- P&L statement -------------------------------------------------------------
type PlRow = { kind: string; depth: number; label: string; periodSen?: number; ytdSen?: number };
/** Every row (indented by depth), with both money columns. */
export function plStatementAoa({ rows, period, net, ytdNet }: { rows: readonly PlRow[]; period: string; net: number; ytdNet: number }): Aoa {
  const aoa: Aoa = [["ITEM", "FY YTD (RM)", "YTD %", `${periodLabel(period, "")} (RM)`, "%"]];
  for (const r of rows) {
    if (r.kind === "gap") { aoa.push(["", "", "", "", ""]); continue; }
    const indent = "  ".repeat(r.depth) + (r.kind === "group" ? "› " : "");
    aoa.push([
      indent + r.label,
      r.ytdSen === undefined ? "" : (r.ytdSen / 100).toFixed(2),
      r.ytdSen === undefined || !(ytdNet > 0) ? "" : `${((r.ytdSen / ytdNet) * 100).toFixed(1)}%`,
      r.periodSen === undefined ? "" : (r.periodSen / 100).toFixed(2),
      r.periodSen === undefined || !(net > 0) ? "" : `${((r.periodSen / net) * 100).toFixed(1)}%`,
    ]);
  }
  return aoa;
}

/** The P&L file's name, title and subtitle. */
export function plStatementNames({ line, period, fyLabel, received }: { line: "all" | "sofa" | "bedframe"; period: string; fyLabel: string | undefined; received: boolean }) {
  const lineName = line === "all" ? "Overall" : line === "sofa" ? "Sofa" : "Bedframe";
  return {
    title: `P&L ${lineName}`,
    // The period's own words (a financial-year key reads "Q1 FY 2026/27"),
    // and a file name without the key's ":" (item 9).
    sub: `Period: ${periodLabel(period, "")} · ${fyLabel ?? ""}${received ? " · Purchases by goods received" : ""}`,
    file: `PL-${line}-${period.replace(/[^0-9A-Za-z-]+/g, "_")}${received ? "-received" : ""}`,
  };
}

// ---- Monthly P&L ---------------------------------------------------------------
type MonthlyCol = { label: string; forecast?: boolean };
type MonthlyRow = { kind: string; label: string; values: readonly number[]; pctValues: readonly number[] };
/** Each column → two cells: RM amount + % of net sales (beside, not below). `vis` = the columns on screen with their
 *  place in the row values, so the file says what the page shows. */
export function plMonthlyAoa(vis: readonly (readonly [MonthlyCol, number])[], rows: readonly MonthlyRow[]): Aoa {
  const header: (string | number)[] = ["Item"];
  for (const [c] of vis) { header.push(c.forecast ? `${c.label} Forecast` : c.label, "%"); }
  const aoa: Aoa = [header];
  for (const r of rows) {
    if (r.kind === "gap") continue;
    const row: (string | number)[] = [r.label];
    for (const [, j] of vis) row.push(((r.values[j] ?? 0) / 100).toFixed(2), `${(r.pctValues[j] ?? 0).toFixed(1)}%`);
    aoa.push(row);
  }
  return aoa;
}

// ---- Trial Balance -------------------------------------------------------------
type TbExportRow = { accountCode: string; accountName: string; debitSen: number; creditSen: number };
/** What is on screen (a folded section is one line), then the grand total. */
export function trialBalanceExport<R extends TbExportRow>(
  secs: readonly TbSection<R>[], isOpen: (k: TbSection<R>["key"]) => boolean, tb: { totalDr: number; totalCr: number } | null,
): Built {
  const aoa: Aoa = [["Code", "Account", "Debit (RM)", "Credit (RM)"]];
  const kinds: PdfRowKind[] = [];
  const push = (row: (string | number)[], kind: PdfRowKind) => { aoa.push(row); kinds.push(kind); };
  for (const s of secs) {
    const open = isOpen(s.key);
    push(["", s.label, open ? "" : orBlank(s.debitSen), open ? "" : orBlank(s.creditSen)], "section");
    if (!open) continue;
    for (const r of s.rows) push([r.accountCode, `  ${r.accountName}`, orBlank(r.debitSen), orBlank(r.creditSen)], undefined);
    push(["", `Total ${s.label}`, orBlank(s.debitSen), orBlank(s.creditSen)], "subtotal");
  }
  if (tb) push(["", "TOTAL", tb.totalDr / 100, tb.totalCr / 100], "grand");
  return { aoa, kinds };
}

// ---- General Ledger ------------------------------------------------------------
type GlLeg = { description: string; sourceType: string; sourceId: string; debitSen: number; creditSen: number };
/** One account: b/f, its entries, the total and closing. `drCr` turns the account's natural balance into debit minus credit. */
export function glAccountExport(gl: { openingSen: number; closingSen: number; totalDebitSen?: number; totalCreditSen?: number; rows: readonly (GlLeg & { postedAt: string; runningSen: number })[] }, drCr: (natural: number) => number): Built {
  const kinds: PdfRowKind[] = [];
  const aoa: Aoa = [["Date", "Description", "Source", "Debit (RM)", "Credit (RM)", "Balance (RM)"]];
  aoa.push(["", "Balance B/F", "", "", "", drCr(gl.openingSen) / 100]); kinds.push("section");
  for (const r of gl.rows) { aoa.push([String(r.postedAt).slice(0, 10), r.description, `${r.sourceType} ${r.sourceId}`, orBlank(r.debitSen), orBlank(r.creditSen), drCr(r.runningSen) / 100]); kinds.push(undefined); }
  aoa.push(["", "Total", "", (gl.totalDebitSen ?? 0) / 100, (gl.totalCreditSen ?? 0) / 100, drCr(gl.closingSen) / 100]); kinds.push("grand");
  return { aoa, kinds };
}

/** Every account with its entries, then the grand totals. */
export function glGroupedExport(report: { grandDr: number; grandCr: number; accounts: readonly { code: string; name: string; openingSen: number; totalDr: number; totalCr: number; closingSen: number; rows: readonly (GlLeg & { day: string; deDesc: string; runningSen: number })[] }[] }): Built {
  const kinds: PdfRowKind[] = [];
  const aoa: Aoa = [["Account", "Date", "Description", "DE Account", "Source", "Debit (RM)", "Credit (RM)", "Balance (RM)"]];
  for (const a of report.accounts) {
    aoa.push([`${a.code} ${a.name}`, "", "Balance B/F", "", "", "", "", a.openingSen / 100]); kinds.push("section");
    for (const r of a.rows) { aoa.push(["", r.day, r.description, r.deDesc, `${r.sourceType} ${r.sourceId}`, orBlank(r.debitSen), orBlank(r.creditSen), r.runningSen / 100]); kinds.push(undefined); }
    aoa.push([`${a.code} total`, "", "", "", "", a.totalDr / 100, a.totalCr / 100, a.closingSen / 100]); kinds.push("subtotal");
  }
  aoa.push(["TOTAL", "", "", "", "", report.grandDr / 100, report.grandCr / 100, ""]); kinds.push("grand");
  return { aoa, kinds };
}

/** The flat listing: one line per entry. */
export function glFlatExport(all: { rows: readonly (GlLeg & { postedAt: string; accountCode: string; accountName: string })[] }): Built {
  const kinds: PdfRowKind[] = [];
  const aoa: Aoa = [["Date", "Account", "Description", "Source", "Debit (RM)", "Credit (RM)"]];
  for (const r of all.rows) { aoa.push([String(r.postedAt).slice(0, 10), `${r.accountCode} ${r.accountName}`, r.description, `${r.sourceType} ${r.sourceId}`, orBlank(r.debitSen), orBlank(r.creditSen)]); kinds.push(undefined); }
  return { aoa, kinds };
}

// ---- Stock Summary -------------------------------------------------------------
export type StockSummaryData = {
  rows: { group: string; description: string; openingSen: number; purchasesSen: number; consumptionSen: number; closingSen: number; balanced: boolean; accounts: { stock: string; opening: string; closing: string } }[];
  wip: { openingSen: number; closingSen: number };
  fg: { openingSen: number; closingSen: number };
  totals: { openingSen: number; purchasesSen: number; consumptionSen: number; closingSen: number };
  posted: boolean;
};
/** TOTAL STOCK = raw materials + work in progress + finished goods, each the server's own figure (the design's total line). */
export const stockTotals = (data: StockSummaryData | null) => ({
  openingSen: data ? data.totals.openingSen + data.wip.openingSen + data.fg.openingSen : 0,
  closingSen: data ? data.totals.closingSen + data.wip.closingSen + data.fg.closingSen : 0,
});
export function stockSummaryExport(data: StockSummaryData | null): Built {
  const aoa: Aoa = [["Code", "Material Group", "Opening (RM)", "Purchases (RM)", "Consumption (RM)", "Closing (RM)"]];
  const kinds: PdfRowKind[] = [];
  if (!data) return { aoa, kinds };
  const n = (sen: number) => sen / 100;
  const total = stockTotals(data);
  for (const r of data.rows) { aoa.push([r.accounts.stock, r.description, n(r.openingSen), n(r.purchasesSen), n(r.consumptionSen), n(r.closingSen)]); kinds.push(undefined); }
  aoa.push(["", "RAW MATERIAL TOTAL", n(data.totals.openingSen), n(data.totals.purchasesSen), n(data.totals.consumptionSen), n(data.totals.closingSen)]); kinds.push("subtotal");
  aoa.push(["330-8000", "WORK IN PROGRESS", n(data.wip.openingSen), "", "", n(data.wip.closingSen)]); kinds.push(undefined);
  aoa.push(["330-9000", "FINISHED GOODS", n(data.fg.openingSen), "", "", n(data.fg.closingSen)]); kinds.push(undefined);
  aoa.push(["", "TOTAL STOCK", n(total.openingSen), n(data.totals.purchasesSen), n(data.totals.consumptionSen), n(total.closingSen)]); kinds.push("grand");
  return { aoa, kinds };
}

// ---- Balance Sheet -------------------------------------------------------------
type BsExportEntry = BsGroupable & { category: string };
/** The sheet in its own arrangement, every account: a parent's row with its subtotal, its accounts under it (as on screen at L4). */
export function balanceSheetExport(entries: readonly BsExportEntry[]): Built {
  const of = (c: string) => entries.filter((e) => e.category === c);
  const sum = (list: readonly BsExportEntry[]) => list.reduce((s, e) => s + e.balance, 0);
  const fixed = of("FIXED_ASSET"), current = of("CURRENT_ASSET"), currentLiab = of("CURRENT_LIABILITY"), equity = of("EQUITY"), longLiab = of("LONG_TERM_LIABILITY");
  const netCurrent = sum(current) - sum(currentLiab);
  const aoa: Aoa = [["Code", "Account", "Amount (RM)"]];
  const kinds: PdfRowKind[] = [];
  const push = (row: (string | number)[], kind: PdfRowKind) => { aoa.push(row); kinds.push(kind); };
  const sec = (title: string, list: readonly BsExportEntry[], total: number) => {
    push(["", title, ""], "section");
    for (const it of groupBsEntries(list)) {
      if (it.kind === "line") {
        const e = it.entry;
        push([e.accountCode === "NP-CURRENT" ? "" : e.accountCode, `  ${e.accountName}`, e.balance / 100], undefined);
        continue;
      }
      push([it.code, `  ${it.name}`, it.totalSen / 100], "group");
      for (const e of it.members) push([e.accountCode, `      ${e.accountName}`, e.balance / 100], undefined);
    }
    push(["", `Total ${title.replace("Less: ", "")}`, total / 100], "subtotal");
  };
  sec("Fixed Assets (Net)", fixed, sum(fixed));
  push(["", "CURRENT ASSETS LESS CURRENT LIABILITIES", ""], "section");
  sec("Current Assets", current, sum(current));
  sec("Less: Current Liabilities", currentLiab, sum(currentLiab));
  push(["", "Net Current Assets", netCurrent / 100], "subtotal");
  push(["", "FIXED ASSETS + CURRENT ASSETS − CURRENT LIABILITIES", (sum(fixed) + netCurrent) / 100], "grand");
  push(["", "FINANCED BY", ""], "section");
  sec("Equity", equity, sum(equity));
  sec("Non-Current Liabilities", longLiab, sum(longLiab));
  push(["", "TOTAL EQUITY + NON-CURRENT LIABILITIES", (sum(equity) + sum(longLiab)) / 100], "grand");
  return { aoa, kinds };
}

// ---- Cash Flow -----------------------------------------------------------------
type CfExportCol = { label: string; accum?: boolean };
type CfExportRow = { kind: string; depth: number; label: string; values: readonly (number | null)[] };
/** `word`: with the forecast on, each month has up to three columns: say which is which (null = plain statement). */
export function cashFlowAoa<C extends CfExportCol>(cols: readonly C[], cleanRows: readonly CfExportRow[], word: ((c: C) => string) | null): Aoa {
  const aoa: Aoa = [["ITEM", ...cols.map((c) => (word && !c.accum ? `${c.label} ${word(c)}` : c.label))]];
  for (const r of cleanRows) {
    if (r.kind === "gap") { aoa.push([]); continue; }
    const indent = "  ".repeat(r.depth) + (r.kind === "group" ? "› " : "");
    aoa.push([indent + r.label, ...r.values.map((v) => (v === null ? "" : (v / 100).toFixed(2)))]);
  }
  return aoa;
}
