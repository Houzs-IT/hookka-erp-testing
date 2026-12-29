// ---------------------------------------------------------------------------
// The phone reports' ladders: the server's statement rows arranged as lines
// that open (P&L, Balance Sheet, Cash Flow, Trial Balance, Stock Summary).
// Arranging only. Every figure is one the server sent; a cost is written with
// a minus in front (its figure with the sign turned), so a ladder reads
// downwards: sales, less costs, is the profit. tests/phone-reports.test.mjs
// compares every figure with the rows it came from, to the sen.
// Relative imports only, so the node tests load this file.
// ---------------------------------------------------------------------------
import { groupBsEntries, type BsGroupable } from "../../../../lib/bs-groups";
import type { TbSection } from "../../../../lib/finance-reports";
import { buildBsMatrix, type BsMonthEntry } from "../../../../lib/bs-monthly";

/** One line. `vals` = one figure per column shown, signed as written on the screen; null = the report has no figure there. */
export type LadderNode = {
  /** The line's path in words: the same line keeps its id when another month is shown, so it stays open. */
  id: string;
  label: string;
  /** line = an account or a figure; group opens; result = a profit line; note = a figure repeated from the lines above. */
  kind: "line" | "group" | "result" | "note";
  vals: (number | null)[];
  /** The figures are the server's with the sign turned (a cost). */
  turned: boolean;
  kids: LadderNode[];
  /** The account a line opens. */
  code?: string;
  /** Columns that hold a running-month estimate. */
  est?: boolean[];
};

/** −0 is not a figure. */
export const turn = (v: number | null): number | null => (v === null ? null : v === 0 ? 0 : -v);

const NAMES: Record<string, string> = {
  "SALES": "Sales",
  "COST OF GOODS SOLD": "Cost of goods",
  "GROSS PROFIT / (LOSS)": "Gross profit",
  "OTHER INCOME": "Other income",
  "OPERATING EXPENSES": "Expenses",
  "NET PROFIT / (LOSS)": "Net profit",
  "RAW MATERIALS": "Raw materials",
  "DIRECT LABOUR": "Direct labour",
  "FACTORY OVERHEAD": "Factory overhead",
  "WORK IN PROGRESS": "Work in progress, change",
  "WIP - OPENING": "Work in progress, opening",
  "WIP - CLOSING": "Work in progress, closing",
  "MANUFACTURING COST": "Of which manufacturing cost",
  "OPENING STOCK - FINISHED GOODS": "Finished goods, opening",
  "CLOSING STOCK - FINISHED GOODS": "Finished goods, closing",
  "OPENING STOCK": "Opening stock",
  "PURCHASE": "Purchases",
  "CLOSING STOCK": "Closing stock",
  "CARRIAGE INWARDS": "Carriage inwards",
  "SST CHARGES": "SST charges",
  "SALARIES & CONTRIBUTION": "Salaries and contribution",
};
/** The statement's own headings in plain words; an account keeps the name the books give it. */
export const plainName = (label: string): string => NAMES[label.trim().toUpperCase()] ?? label;

export type StatementRow = { kind: string; depth: number; label: string; accountCode?: string; drillCode?: string };

/** The lines a report adds: everything at the top except sales, other income and the profits. */
const isCost = (label: string) => !/^(SALES|OTHER INCOME)$/i.test(label.trim());

/** The P&L rows as a tree. `vals` picks a row's figures (one per column), `est` its estimates. */
export function plLadder<R extends StatementRow>(rows: readonly R[], vals: (r: R) => (number | null | undefined)[], est?: (r: R) => boolean[]): LadderNode[] {
  const top: LadderNode[] = [];
  const open: { depth: number; node: LadderNode }[] = [];
  for (const r of rows) {
    if (r.kind === "gap") continue;
    while (open.length && open[open.length - 1].depth >= r.depth) open.pop();
    const parent = open[open.length - 1]?.node;
    const turned = parent ? parent.turned : r.kind === "group" && isCost(r.label);
    const list = parent ? parent.kids : top;
    const code = r.kind === "line" ? r.drillCode ?? r.accountCode : undefined;
    const path = `${parent ? `${parent.id}>` : ""}${r.accountCode ?? ""}|${r.label}`;
    const same = list.filter((n) => n.id === path || n.id.startsWith(`${path}#`)).length;
    const e = est?.(r);
    const node: LadderNode = {
      id: same ? `${path}#${same}` : path,
      label: plainName(r.label),
      kind: r.kind === "group" ? "group" : r.kind === "grandtotal" ? "result" : r.kind === "total" ? "note" : "line",
      vals: vals(r).map((v) => (v === undefined || v === null ? null : turned ? turn(v) : v)),
      turned, kids: [],
      ...(code ? { code } : {}),
      ...(e?.some(Boolean) ? { est: e } : {}),
    };
    list.push(node);
    if (r.kind === "group") open.push({ depth: r.depth, node });
  }
  return top;
}

/** Two ladders of the same report side by side (two financial years, each with its own accounts): `a`'s columns, then
 *  `b`'s. A line only one of them has shows no figure in the other's columns. */
export function joinLadders(a: readonly LadderNode[], b: readonly LadderNode[], wa: number, wb: number): LadderNode[] {
  const none = (n: number) => Array.from({ length: n }, () => null);
  const pad = (n: LadderNode, before: number, after: number): LadderNode => ({
    ...n,
    vals: [...none(before), ...n.vals, ...none(after)],
    ...(n.est ? { est: [...Array<boolean>(before).fill(false), ...n.est, ...Array<boolean>(after).fill(false)] } : {}),
    kids: n.kids.map((k) => pad(k, before, after)),
  });
  const out: LadderNode[] = [];
  let at = 0;
  for (const n of a) {
    const j = b.findIndex((x) => x.id === n.id);
    // Lines only the other year has keep their place in front of the next line both have.
    if (j >= at) { for (; at < j; at++) if (!a.some((x) => x.id === b[at].id)) out.push(pad(b[at], wa, 0)); at = j + 1; }
    const m = j < 0 ? undefined : b[j];
    if (!m) { out.push(pad(n, 0, wb)); continue; }
    const est = n.est || m.est ? [...(n.est ?? Array<boolean>(wa).fill(false)), ...(m.est ?? Array<boolean>(wb).fill(false))] : undefined;
    out.push({ ...n, vals: [...n.vals, ...m.vals], ...(est ? { est } : {}), kids: joinLadders(n.kids, m.kids, wa, wb) });
  }
  for (; at < b.length; at++) if (!a.some((x) => x.id === b[at].id)) out.push(pad(b[at], wa, 0));
  return out;
}

/** The columns of a ladder in another order (or fewer of them). */
export function pickColumns(nodes: readonly LadderNode[], js: readonly number[]): LadderNode[] {
  return nodes.map((n) => ({ ...n, vals: js.map((j) => n.vals[j] ?? null), ...(n.est ? { est: js.map((j) => !!n.est?.[j]) } : {}), kids: pickColumns(n.kids, js) }));
}

/** Which lines are open: "Level 1" opens nothing, each level opens one step more; a tap turns one line round. */
export function isOpen(node: LadderNode, depth: number, level: number, flipped: ReadonlySet<string>): boolean {
  return node.kids.length > 0 && (depth < level - 1) !== flipped.has(node.id);
}

/** Every line of a ladder, in reading order. */
export function flatLadder(nodes: readonly LadderNode[]): LadderNode[] {
  return nodes.flatMap((n) => [n, ...flatLadder(n.kids)]);
}

/** Widths in % for the thin bars under the top lines: each line against the largest one. */
export function shareOfLargest(nodes: readonly LadderNode[], j = 0): (n: LadderNode) => number {
  const top = Math.max(1, ...nodes.filter((n) => n.kind === "group").map((n) => Math.abs(n.vals[j] ?? 0)));
  return (n) => Math.min(100, (Math.abs(n.vals[j] ?? 0) / top) * 100);
}

// ---- Balance Sheet -------------------------------------------------------------
/** The unclosed earnings line: the P&L's result, not an account, so it opens nothing. */
export const EARNINGS_CODE = "NP-CURRENT";
type BsEntry = BsGroupable & { category: string };
const BS_LINES: { cat: string; label: string; owed: boolean }[] = [
  { cat: "CURRENT_ASSET", label: "Current assets", owed: false },
  { cat: "FIXED_ASSET", label: "Fixed assets", owed: false },
  { cat: "CURRENT_LIABILITY", label: "Current liabilities", owed: true },
  { cat: "LONG_TERM_LIABILITY", label: "Non-current liabilities", owed: true },
  { cat: "EQUITY", label: "Equity", owed: false },
];

/** The sheet's sections with their accounts. What we owe is written with a minus; a section with no account is left out. */
export function bsLadder(entries: readonly BsEntry[]): LadderNode[] {
  return bsMonthsLadder(["now"], { now: entries.map((e) => ({ ...e, parentCode: e.parentCode ?? null, parentName: e.parentName ?? null })) });
}

/** The same sections with one column per month-end. */
export function bsMonthsLadder(months: readonly string[], byMonth: Readonly<Record<string, readonly BsMonthEntry[] | undefined>>): LadderNode[] {
  const m = buildBsMatrix(months, byMonth);
  const have = months.map((ym) => byMonth[ym] !== undefined);
  return BS_LINES.flatMap(({ cat, label, owed }) => {
    const sec = m.sections[cat as keyof typeof m.sections];
    if (!sec.rows.length) return [];
    const show = (vs: readonly number[]) => vs.map((v, i) => (have[i] ? (owed ? turn(v) : v) : null));
    const line = (r: { accountCode: string; accountName: string; values: number[] }): LadderNode => ({
      id: `${cat}>${r.accountCode}`, label: r.accountName, kind: "line", vals: show(r.values), turned: owed, kids: [],
      ...(r.accountCode === EARNINGS_CODE ? {} : { code: r.accountCode }),
    });
    const items = groupBsEntries(sec.rows.map((r) => ({ ...r, balance: 0 })));
    const kids = items.map((it): LadderNode => it.kind === "line" ? line(it.entry) : {
      id: `${cat}>group:${it.code}`, label: it.name, kind: "group", turned: owed, kids: it.members.map(line),
      vals: show(months.map((_, i) => it.members.reduce((s, x) => s + x.values[i], 0))),
    });
    return [{ id: cat, label, kind: "group" as const, vals: show(sec.totals), turned: owed, kids }];
  });
}

/** What we own and what we owe, each in up to three parts, for the two bars. Customers and suppliers are the accounts whose
 *  own or parent name says debtor / creditor; everything not named is in Others, so the parts add up to the total. */
export function bsParts(entries: readonly BsEntry[]): { own: { label: string; sen: number }[]; owe: { label: string; sen: number }[]; ownSen: number; oweSen: number } {
  const words = (e: BsEntry) => `${e.accountName} ${e.parentName ?? ""}`;
  const sum = (list: readonly BsEntry[]) => list.reduce((s, e) => s + e.balance, 0);
  const own = entries.filter((e) => e.category === "FIXED_ASSET" || e.category === "CURRENT_ASSET");
  const owe = entries.filter((e) => e.category === "CURRENT_LIABILITY" || e.category === "LONG_TERM_LIABILITY");
  const split = (list: readonly BsEntry[], names: [string, RegExp][]) => {
    let rest = list;
    const parts = names.map(([label, re]) => {
      const hit = rest.filter((e) => re.test(words(e)));
      rest = rest.filter((e) => !re.test(words(e)));
      return { label, sen: sum(hit) };
    });
    return [...parts, { label: "Others", sen: sum(rest) }].filter((p) => p.sen !== 0);
  };
  return {
    own: split(own, [["Customers owe us", /\bdebtors?\b|receivable/i], ["Stock", /\bstocks?\b|inventor|work in progress|finished goods/i]]),
    owe: split(owe, [["Suppliers", /\bcreditors?\b|payable/i]]),
    ownSen: sum(own), oweSen: sum(owe),
  };
}

// ---- Cash Flow -----------------------------------------------------------------
export type CfLadderRow = { kind: string; label: string; section?: string; groupId?: string; lineKey?: string; values: (number | null)[] };
const CF_NAMES: Record<string, string> = {
  REVENUE_COLLECTION: "Customers paid", RAW_MATERIALS: "Raw materials", TRADE_FINANCE: "Trade finance", DIRECT_LABOUR: "Direct labour",
  FACTORY_OVERHEAD: "Factory overhead", GENERAL_EXPENSE: "General expense", TAXATION: "Tax", FINANCE_COST: "Finance cost",
  CAPEX: "Machines and other assets", DEPOSIT: "Deposits", LOAN: "Loans", UNALLOCATED: "Unallocated", PLANNED: "Planned payments",
};

/** The month's statement lines, split by their own sign: lines that brought money in, lines that took money out. Each side is
 *  grouped as the statement groups it. `bank` = the month's money in and out as the bank saw it (the dashboard's figures, before
 *  a refund is netted inside its line): when it ties to the statement, what was netted is added as one line on both sides, so
 *  this screen, the six-month view and the dashboard say the same figure. */
export function cfInOut(rows: readonly CfLadderRow[], ci: number, bank?: { inflow: number; outflow: number } | null): { in: LadderNode; out: LadderNode; tied: boolean } {
  const names = new Map(rows.filter((r) => r.kind === "group" && r.groupId?.includes(">")).map((r) => [r.groupId as string, r.label]));
  const side = (sign: 1 | -1): LadderNode => {
    const root: LadderNode = { id: sign > 0 ? "in" : "out", label: sign > 0 ? "Money in" : "Money out", kind: "group", vals: [0], turned: false, kids: [] };
    const under = (parent: LadderNode, id: string, label: string) => {
      let n = parent.kids.find((k) => k.id === id);
      if (!n) { n = { id, label, kind: "group", vals: [0], turned: false, kids: [] }; parent.kids.push(n); }
      return n;
    };
    for (const r of rows) {
      const v = r.kind === "line" ? r.values[ci] ?? 0 : 0;
      if (v === 0 || Math.sign(v) !== sign) continue;
      const sec = r.section ?? r.groupId?.split(">")[0] ?? "UNALLOCATED";
      const path = [root, under(root, `${root.id}>${sec}`, CF_NAMES[sec] ?? sec)];
      if (r.groupId?.includes(">")) path.push(under(path[1], `${root.id}>${r.groupId}`, names.get(r.groupId) ?? r.groupId));
      for (const n of path) n.vals[0] = (n.vals[0] ?? 0) + v;
      const at = path[path.length - 1];
      at.kids.push({ id: `${at.id}>${r.lineKey ?? r.label}`, label: r.label, kind: "line", vals: [v], turned: false, kids: [], ...(r.lineKey ? { code: r.lineKey } : {}) });
    }
    return root;
  };
  const inn = side(1), out = side(-1);
  const netted = bank ? bank.inflow - (inn.vals[0] ?? 0) : 0;
  const tied = !!bank && netted >= 0 && bank.outflow === (out.vals[0] ?? 0) - netted;
  if (tied && netted > 0) {
    for (const [n, v] of [[inn, netted], [out, -netted]] as const) {
      n.vals[0] = (n.vals[0] ?? 0) + v;
      n.kids.push({ id: `${n.id}>netted`, label: "In and out again within the lines", kind: "line", vals: [v], turned: false, kids: [] });
    }
  }
  return { in: inn, out, tied };
}

// ---- Trial Balance -------------------------------------------------------------
/** Sections with their accounts; two columns, debit and credit. */
export function tbLadder<R extends { accountCode: string; accountName: string; debitSen: number; creditSen: number }>(secs: readonly TbSection<R>[]): LadderNode[] {
  return secs.map((s) => ({
    id: s.key, label: s.label, kind: "group", vals: [s.debitSen, s.creditSen], turned: false,
    kids: s.rows.map((r) => ({ id: `${s.key}>${r.accountCode}`, label: r.accountName, kind: "line", vals: [r.debitSen, r.creditSen], turned: false, kids: [], code: r.accountCode })),
  }));
}

// ---- figures -------------------------------------------------------------------
/** "1,234.56", a negative with a real minus sign; no figure is a dash. */
export function fig(sen: number | null | undefined): string {
  if (sen === null || sen === undefined || !Number.isFinite(sen)) return "–";
  const t = (Math.abs(sen) / 100).toLocaleString("en-MY", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return sen < 0 ? `−${t}` : t;
}
/** The same with a plus in front of money added. */
export const figSigned = (sen: number | null | undefined): string => (sen && sen > 0 ? `+${fig(sen)}` : fig(sen));
/** RM '000 for the side-by-side table: "1,235"; a figure under RM 500 reads 0, none reads a dash. */
export function thousands(sen: number | null | undefined): string {
  if (sen === null || sen === undefined || !Number.isFinite(sen)) return "–";
  const n = Math.round(Math.abs(sen) / 100000);
  return `${sen < 0 && n > 0 ? "−" : ""}${n.toLocaleString("en-MY")}`;
}
/** "30.0% of sales"; "" without sales. */
export const ofSales = (sen: number | null | undefined, salesSen: number | null | undefined): string =>
  sen === null || sen === undefined || !salesSen || salesSen <= 0 ? "" : `${sen < 0 ? "−" : ""}${(Math.abs(sen) / salesSen * 100).toFixed(1)}% of sales`;

// ---- Stock Summary -------------------------------------------------------------
type StockMove = { openingSen: number; closingSen: number; purchasesSen?: number; consumptionSen?: number };
/** Closing stock: raw materials (opening to its groups), work in progress, finished goods, then the total. `under` says how
 *  each line got from the opening to the closing figure. */
export function stockLadder(d: {
  rows: readonly (StockMove & { group: string; description: string })[]; wip: StockMove; fg: StockMove; totals: StockMove;
}, total: StockMove): { nodes: LadderNode[]; under: Record<string, string> } {
  const under: Record<string, string> = {};
  const say = (id: string, m: StockMove) => {
    under[id] = [`Start ${fig(m.openingSen)}`, ...(m.purchasesSen === undefined ? [] : [`bought ${fig(m.purchasesSen)}`]), ...(m.consumptionSen === undefined ? [] : [`used ${fig(m.consumptionSen)}`])].join(" · ");
  };
  const node = (id: string, label: string, m: StockMove, kind: LadderNode["kind"], kids: LadderNode[] = []): LadderNode => {
    say(id, m);
    return { id, label, kind, vals: [m.closingSen], turned: false, kids };
  };
  return {
    under,
    nodes: [
      node("rm", "Raw materials", d.totals, "group", d.rows.map((r) => node(`rm>${r.group}`, r.description || r.group, r, "line"))),
      node("wip", "Work in progress", { openingSen: d.wip.openingSen, closingSen: d.wip.closingSen }, "group"),
      node("fg", "Finished goods", { openingSen: d.fg.openingSen, closingSen: d.fg.closingSen }, "group"),
      node("total", "Total stock", total, "result"),
    ],
  };
}

/** A ledger balance, debit minus credit: "1,234.56 Dr" / "1,234.56 Cr". */
export const drCrText = (sen: number): string => (sen === 0 ? fig(0) : `${fig(Math.abs(sen))} ${sen > 0 ? "Dr" : "Cr"}`);
