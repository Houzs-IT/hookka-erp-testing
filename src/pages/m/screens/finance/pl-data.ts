// ---------------------------------------------------------------------------
// What the phone's P&L views read (PlScreen, PlMonths): the shapes the server
// answers with and the months side by side. A financial year is one read of
// GET /api/accounting/pl-monthly; six months that cross a year end are two
// reads, lined up by joinLadders. No figure is worked out here.
// ---------------------------------------------------------------------------
import { useMemo } from "react";
import { useCachedJson } from "@/lib/cached-fetch";
import { monthsBefore } from "./m-finance-lib";
import { joinLadders, plLadder, type LadderNode, type StatementRow } from "./report-ladder";

export type Line = "all" | "sofa" | "bedframe";
// The purchase basis (owner 2026-12-02), as the desktop's P&L: supplier invoices dated by invoice date or by goods received.
export type PurchaseBasis = "invoice" | "received";
export type ReceiptShift = { piNo: string; supplierName: string; invoiceDate: string; receivedDate: string; amountSen: number };
export const BASIS_OPTS: { k: PurchaseBasis; l: string }[] = [{ k: "invoice", l: "By invoice date" }, { k: "received", l: "By goods received" }];
export const basisQs = (b: PurchaseBasis) => (b === "received" ? "&basis=received" : "");
export const LINES: { k: Line; l: string }[] = [{ k: "all", l: "Overall" }, { k: "sofa", l: "Sofa" }, { k: "bedframe", l: "Bedframe" }];
export const scopeName = (l: Line): string => LINES.find((x) => x.k === l)?.l ?? "Overall";

export type StmtRow = StatementRow & { kind: "group" | "line" | "total" | "grandtotal" | "gap"; periodSen?: number; ytdSen?: number; groupId?: string; totalLabel?: string; estSen?: number };
export type StmtResp = {
  success?: boolean; error?: string;
  data?: { rows: StmtRow[]; netSalesSen: number; ytdNetSalesSen?: number; fyLabel?: string; materialWarnings?: { negatives: unknown[]; unresolved: unknown[] }; purchaseBasis?: PurchaseBasis; receiptShifts?: ReceiptShift[] };
};
export type MonthlyCol = { key: string; label: string; accum: boolean; forecast?: boolean; future?: boolean; ym?: string };
export type MonthlyRow = StatementRow & { values: number[]; pctValues: number[]; estValues?: number[] };
export type MonthlyResp = { success?: boolean; error?: string; data?: { fyLabel: string; anchor?: string; columns: MonthlyCol[]; rows: MonthlyRow[]; receiptShifts?: ReceiptShift[] } };

const isYm = (k: string | undefined): k is string => /^\d{4}-\d{2}$/.test(k ?? "");
export const ymOfCol = (c: MonthlyCol): string => c.ym ?? c.key;

/** The financial year holding `end` and, when `n` months back reach before it, the year before: one ladder over both. */
export function usePlMonths({ line, basis, end, n, forecast, skip }: { line: Line; basis: PurchaseBasis; end: string; n: number; forecast?: boolean; skip?: boolean }) {
  const url = (anchor: string) => `/api/accounting/pl-monthly?line=${line}&anchor=${anchor}${forecast ? "&forecast=1" : ""}${basisQs(basis)}`;
  // retryStale: the first open after a quiet night is answered with the older snapshot; ask again until the rebuilt one lands.
  const a = useCachedJson<MonthlyResp>(skip ? null : url(end), undefined, { retryStale: true });
  const da = a.data?.success ? a.data.data : undefined;
  const months = da?.columns.filter((c) => !c.accum && isYm(ymOfCol(c))).map(ymOfCol) ?? [];
  const first = months.length ? months.reduce((x, y) => (x < y ? x : y)) : null;
  const from = monthsBefore(end, n - 1);
  const needB = !!first && first > from;
  const b = useCachedJson<MonthlyResp>(needB ? url(monthsBefore(first, 1)) : null, undefined, { retryStale: true });
  const db = needB && b.data?.success ? b.data.data : undefined;
  const joined = useMemo(() => {
    const tree = (d: NonNullable<MonthlyResp["data"]>): LadderNode[] => plLadder(d.rows, (r) => r.values, (r) => d.columns.map((_, j) => !!r.estValues?.[j]));
    if (!da) return null;
    const cols = db ? [...da.columns, ...db.columns.map((c) => ({ ...c, key: `prev:${c.key}`, ym: isYm(ymOfCol(c)) ? ymOfCol(c) : undefined }))] : da.columns;
    return { cols, nodes: db ? joinLadders(tree(da), tree(db), da.columns.length, db.columns.length) : tree(da) };
  }, [da, db]);
  const failed = a.data?.success === false || (!!a.error && !a.data);
  // The older half that could not be read is said, never drawn as nothing.
  const olderFailed = needB && (b.data?.success === false || (!!b.error && !b.data));
  return {
    url: url(end), resp: a.data, data: da, joined, failed, olderFailed,
    loading: (a.loading && !a.data) || (needB && b.loading && !b.data), updating: a.updating || b.updating, error: a.error,
    message: a.data?.error, refresh: () => { a.refresh(); if (needB) b.refresh(); },
  };
}

/** The place of a month's Actual column, −1 when it was not read. */
export const actualColumn = (cols: readonly MonthlyCol[], ym: string): number => cols.findIndex((c) => !c.accum && !c.forecast && !c.future && ymOfCol(c) === ym);
/** The result line of a ladder ("Net profit"). */
export const resultLine = (nodes: readonly LadderNode[], label: string): LadderNode | undefined => nodes.find((x) => x.kind === "result" && x.label === label);
