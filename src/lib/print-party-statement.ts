// ---------------------------------------------------------------------------
// print-party-statement.ts — the printed Customer Statement and Debtor /
// Creditor Ledger (Accounting). Moved out of pages/accounting/index.tsx for
// HK-06 (security audit 2026-12-15): the page wrote customer / supplier names
// and document refs into the print window unescaped. Every user-entered value
// now goes through escapeHtml. Layout is unchanged.
// ---------------------------------------------------------------------------
import { escapeHtml } from "./html-escape";
import { formatCurrency } from "./utils";

export type StatementRow = {
  date: string;
  ref: string;
  type: string;
  debitSen: number;
  creditSen: number;
  runningSen: number;
};

export type PartyLedgerSection = {
  party: { name: string; code: string };
  openingSen: number;
  closingSen: number;
  rows: StatementRow[];
};

const money = (sen: number) => escapeHtml(formatCurrency(sen));
const dateRange = (from?: string | null, to?: string | null) =>
  from || to ? ` · ${escapeHtml(from || "…")} → ${escapeHtml(to || "…")}` : "";

/** The Customer Statement print document (Accounting → Customer statement). */
export function buildCustomerStatementHtml(opts: {
  companyName: string;
  customer: { name: string; code: string };
  from?: string | null;
  to?: string | null;
  openingSen: number;
  closingSen: number;
  rows: StatementRow[];
}): string {
  const rows = opts.rows
    .map(
      (r) =>
        `<tr><td>${escapeHtml(r.date)}</td><td>${escapeHtml(r.ref)}</td><td>${escapeHtml(r.type)}</td><td style="text-align:right">${r.debitSen ? money(r.debitSen) : ""}</td><td style="text-align:right">${r.creditSen ? money(r.creditSen) : ""}</td><td style="text-align:right">${money(r.runningSen)}</td></tr>`,
    )
    .join("");
  const name = escapeHtml(opts.customer.name);
  return `<html><head><title>Statement — ${name}</title>
<style>body{font-family:Segoe UI,sans-serif;font-size:12px;padding:24px}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #ddd;padding:4px 8px;text-align:left}h2{margin:0}p{color:#555}</style>
</head><body><h2>${escapeHtml(opts.companyName)}</h2><p>Statement of Account — ${name} (${escapeHtml(opts.customer.code)})${dateRange(opts.from, opts.to)}</p>
<table><tr><th>Date</th><th>Ref</th><th>Type</th><th style="text-align:right">Debit</th><th style="text-align:right">Credit</th><th style="text-align:right">Balance</th></tr>
<tr><td colspan="5">Opening balance</td><td style="text-align:right">${money(opts.openingSen)}</td></tr>
${rows}
<tr><td colspan="5" style="font-weight:bold">Closing balance</td><td style="text-align:right;font-weight:bold">${money(opts.closingSen)}</td></tr>
</table></body></html>`;
}

const partyDr = (pl: PartyLedgerSection) => pl.rows.reduce((s, r) => s + (r.debitSen || 0), 0);
const partyCr = (pl: PartyLedgerSection) => pl.rows.reduce((s, r) => s + (r.creditSen || 0), 0);
const fmtType = (t: string) => String(t ?? "").replace(/_/g, " ").toLowerCase();

/** The Debtor / Creditor Ledger print document (one section per party). */
export function buildPartyLedgerHtml(opts: {
  companyName: string;
  title: string;
  from?: string | null;
  to?: string | null;
  parties: PartyLedgerSection[];
}): string {
  const sections = opts.parties
    .map(
      (pl) =>
        `<h3 style="margin:16px 0 4px;font-size:13px">${pl.party.code ? escapeHtml(pl.party.code) + " · " : ""}${escapeHtml(pl.party.name)}</h3>` +
        `<table style="width:100%;border-collapse:collapse;font-size:11px"><thead><tr style="border-bottom:1px solid #000;text-align:left"><th>Date</th><th>Ref</th><th>Type</th><th style="text-align:right">Debit</th><th style="text-align:right">Credit</th><th style="text-align:right">Balance</th></tr></thead><tbody>` +
        `<tr><td colspan="5"><i>Balance b/f</i></td><td style="text-align:right">${money(pl.openingSen)}</td></tr>` +
        pl.rows
          .map(
            (r) =>
              `<tr><td>${escapeHtml(r.date)}</td><td>${escapeHtml(r.ref)}</td><td>${escapeHtml(fmtType(r.type))}</td><td style="text-align:right">${r.debitSen ? money(r.debitSen) : ""}</td><td style="text-align:right">${r.creditSen ? money(r.creditSen) : ""}</td><td style="text-align:right">${money(r.runningSen)}</td></tr>`,
          )
          .join("") +
        `<tr style="border-top:1px solid #000;font-weight:bold"><td colspan="3">TOTAL</td><td style="text-align:right">${money(partyDr(pl))}</td><td style="text-align:right">${money(partyCr(pl))}</td><td></td></tr>` +
        `<tr style="font-weight:bold"><td colspan="5">Balance c/f</td><td style="text-align:right">${money(pl.closingSen)}</td></tr></tbody></table>`,
    )
    .join("");
  const grandDr = opts.parties.reduce((s, pl) => s + partyDr(pl), 0);
  const grandCr = opts.parties.reduce((s, pl) => s + partyCr(pl), 0);
  const grandBal = opts.parties.reduce((s, pl) => s + pl.closingSen, 0);
  const grandLine = `<p style="margin-top:16px;font-size:12px;font-weight:bold;text-align:right">TOTAL DR ${money(grandDr)} &nbsp;·&nbsp; TOTAL CR ${money(grandCr)} &nbsp;·&nbsp; Balance ${money(grandBal)}</p>`;
  const title = escapeHtml(opts.title);
  return `<html><head><title>${title}</title></head><body><h2>${escapeHtml(opts.companyName)}</h2><p>${title}${dateRange(opts.from, opts.to)}</p>${sections}${grandLine}</body></html>`;
}
