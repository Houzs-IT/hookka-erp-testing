// ---------------------------------------------------------------------------
// The phone General Ledger's filter: which read answers it (the computer tab's
// own rule) and how many rows are drawn. No imports, so the node tests load it.
// ---------------------------------------------------------------------------
export type GlScope = "all" | "general" | "sales" | "purchase";
export type GlFilter = { scope: GlScope; accounts: string[]; from: string; to: string; view: "grouped" | "flat" };
export const GL_SCOPES: readonly { k: GlScope; l: string }[] = [
  { k: "all", l: "All" }, { k: "general", l: "General" }, { k: "sales", l: "Customers" }, { k: "purchase", l: "Suppliers" },
];

/** One account: its own ledger. Several or none: by account, or one list. Customers / suppliers: a ledger per name. */
export function glRead(f: GlFilter): { url: string; kind: "one" | "grouped" | "flat" | "party" } {
  const p = new URLSearchParams();
  if (f.scope === "sales" || f.scope === "purchase") {
    if (f.from) p.set("from", f.from);
    if (f.to) p.set("to", f.to);
    return { url: `/api/accounting/${f.scope === "sales" ? "debtor" : "creditor"}-ledger?${p}`, kind: "party" };
  }
  const one = f.accounts.length === 1 ? f.accounts[0] : "";
  if (f.accounts.length > 1) p.set("accounts", f.accounts.join(","));
  if (f.scope !== "all") p.set("ledger", f.scope);
  if (f.from) p.set("from", f.from);
  if (f.to) p.set("to", f.to);
  if (one) p.set("account", one);
  const kind = one ? "one" : f.view;
  return { url: `/api/accounting/${kind === "grouped" ? "gl-report" : "gl"}?${p}`, kind };
}

/** The filter an address holds. A link to one account without a date starts from its beginning; nothing asked: this month. */
export function glFromQuery(qs: URLSearchParams, today: string): GlFilter {
  const accounts = (qs.get("account") ?? "").split(",").filter(Boolean);
  return {
    scope: GL_SCOPES.find((s) => s.k === qs.get("scope"))?.k ?? "all",
    accounts,
    from: qs.get("from") ?? (accounts.length ? "" : `${today.slice(0, 7)}-01`),
    to: qs.get("to") ?? "",
    view: qs.get("view") === "flat" ? "flat" : "grouped",
  };
}
export const glToQuery = (f: GlFilter): Record<string, string> => ({ scope: f.scope, account: f.accounts.join(","), from: f.from, to: f.to, view: f.view });

/** "01/12/2026 – today". */
export const glPeriodText = (f: GlFilter, day: (ymd: string) => string): string => `${f.from ? day(f.from) : "From the start"} – ${f.to ? day(f.to) : "today"}`;

/** Rows are drawn fifty at a time. */
export const PORTION = 50;
export const portion = <T,>(rows: readonly T[], pages: number): T[] => rows.slice(0, pages * PORTION);
