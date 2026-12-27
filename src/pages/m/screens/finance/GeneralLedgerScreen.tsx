// ---------------------------------------------------------------------------
// General Ledger on the phone (owner 2026-12-27): one Filter button, then the
// accounts closed with their balance; an account opens its entries fifty at a
// time (the page used to be drawn whole, hundreds of screens long). The reads
// are the computer tab's: one account GET /api/accounting/gl?account=, several
// or all GET /gl-report, every entry in one list GET /gl, the customers' and
// suppliers' ledgers GET /debtor-ledger and /creditor-ledger. Opens on this month; a
// link (?account=&from=&to=, the Trial Balance's) opens its own filter.
// ---------------------------------------------------------------------------
import { useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { BookOpen, ChevronRight, CloudOff, Printer, SlidersHorizontal } from "lucide-react";
import { useCachedJson } from "@/lib/cached-fetch";
import { fmtDocDate } from "@/lib/finance-daily";
import { todayYmdMY } from "@/lib/utils";
import { COMPANY } from "@/lib/constants";
import { sourceHref } from "@/lib/finance-reports";
import { glAccountExport, glFlatExport, glGroupedExport } from "@/lib/finance-report-exports";
import { buildPartyLedgerHtml } from "@/lib/print-party-statement";
import type { ChartOfAccount } from "@/types";
import { FinBanner, FinScreen, FinSearch, FinSheet, FinSkel, FinState } from "./fin-kit";
import { FinFresh } from "./fin-fresh";
import { F, dayMon } from "./fin-format";
import { MoreSheet, PickRow, ShowButton, SmallNote } from "./report-kit";
import { fileItems, moreAction } from "./report-actions";
import { drCrText, fig } from "./report-ladder";
import { GL_SCOPES, glPeriodText, glRead, portion, type GlFilter } from "./gl-filter";
import { useBack } from "../../lib/use-back";

type Leg = { id: string; description: string; sourceType: string; sourceId: string; debitSen: number; creditSen: number };
type One = { account: { code: string; name: string; type: string }; debitNormal?: boolean; openingSen: number; closingSen: number; totalDebitSen?: number; totalCreditSen?: number; rows: (Leg & { postedAt: string; runningSen: number })[] };
type Grouped = { capped: boolean; grandDr: number; grandCr: number; accounts: { code: string; name: string; openingSen: number; totalDr: number; totalCr: number; closingSen: number; rows: (Leg & { day: string; deDesc: string; runningSen: number })[] }[] };
type Flat = { rows: (Leg & { postedAt: string; accountCode: string; accountName: string })[]; totalRows: number; capped: boolean };
type Party = { from: string | null; to: string | null; parties: { party: { id: string; name: string; code: string }; openingSen: number; closingSen: number; rows: { date: string; ref: string; type: string; debitSen: number; creditSen: number; runningSen: number }[] }[] };
type Resp = { success?: boolean; error?: string; data?: unknown };

/** One ledger as the page draws it, whichever read it came from. */
type Entry = { key: string; day: string; l: string; s: string; dr: number; cr: number; bal: string | null; href: string | null };
type Book = { key: string; title: string; code: string; open: string; close: string; dr: number; cr: number; rows: Entry[] };

export function GeneralLedgerScreen() {
  const today = todayYmdMY();
  const [qs] = useSearchParams();
  const linked = qs.get("account");
  const start: GlFilter = { scope: "all", accounts: [], from: `${today.slice(0, 7)}-01`, to: "", view: "grouped" };
  const [f, setF] = useState<GlFilter>(linked ? { ...start, accounts: [linked], from: qs.get("from") ?? "", to: qs.get("to") ?? "" } : start);
  // A new read is a new page: the ledgers' answers differ in shape, so the last filter's answer is never drawn as this one's.
  return <Ledger key={glRead(f).url} f={f} setF={setF} />;
}

function Ledger({ f, setF }: { f: GlFilter; setF: (f: GlFilter) => void }) {
  const back = useBack("/m/finance");
  const navigate = useNavigate();
  const [filterOpen, setFilterOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const { url, kind } = glRead(f);
  const { data, loading, error, updating, refresh } = useCachedJson<Resp>(url);
  const { data: coa } = useCachedJson<{ success?: boolean; data?: ChartOfAccount[] }>("/api/accounting/coa");
  const accounts = coa?.success ? coa.data ?? [] : [];
  const failed = data?.success === false || (!!error && !data);
  const ok = data?.success ? data.data : undefined;
  const one = kind === "one" ? (ok as One | undefined) : undefined;
  const grouped = kind === "grouped" ? (ok as Grouped | undefined) : undefined;
  const flat = kind === "flat" ? (ok as Flat | undefined) : undefined;
  const party = kind === "party" ? (ok as Party | undefined) : undefined;
  // One account runs in its natural direction: a credit-normal account turns round, so every balance reads Dr / Cr.
  const natural = one ? one.debitNormal ?? ["ASSET", "EXPENSE", "COST"].includes(one.account.type) : true;
  const drCr = (sen: number) => (natural ? sen : -sen);

  const leg = (r: Leg, i: number, day: string, extra: string, bal: string | null): Entry => ({ key: `${r.id}:${i}`, day, l: r.description || r.sourceType, s: [r.sourceType.replace(/_/g, " "), extra].filter(Boolean).join(" · "), dr: r.debitSen, cr: r.creditSen, bal, href: sourceHref(r.sourceType, r.sourceId) });
  const books: Book[] = one
    ? [{ key: one.account.code, code: one.account.code, title: one.account.name, open: drCrText(drCr(one.openingSen)), close: drCrText(drCr(one.closingSen)), dr: one.totalDebitSen ?? 0, cr: one.totalCreditSen ?? 0, rows: one.rows.map((r, i) => leg(r, i, String(r.postedAt).slice(0, 10), "", drCrText(drCr(r.runningSen)))) }]
    : grouped
      ? grouped.accounts.map((a) => ({ key: a.code, code: a.code, title: a.name, open: drCrText(a.openingSen), close: drCrText(a.closingSen), dr: a.totalDr, cr: a.totalCr, rows: a.rows.map((r, i) => leg(r, i, r.day, r.deDesc, drCrText(r.runningSen))) }))
      : party
        ? party.parties.map((p) => ({
            key: p.party.id, code: p.party.code, title: p.party.name, open: fig(p.openingSen), close: fig(p.closingSen),
            dr: p.rows.reduce((s, r) => s + (r.debitSen || 0), 0), cr: p.rows.reduce((s, r) => s + (r.creditSen || 0), 0),
            rows: p.rows.map((r, i) => ({ key: `${r.ref}:${i}`, day: r.date, l: r.ref, s: r.type.replace(/_/g, " ").toLowerCase(), dr: r.debitSen, cr: r.creditSen, bal: fig(r.runningSen), href: null })),
          }))
        : [];
  const list: Entry[] = flat ? flat.rows.map((r, i) => leg(r, i, String(r.postedAt).slice(0, 10), `${r.accountCode} ${r.accountName}`, null)) : [];

  // Closed until tapped; one account asked for opens by itself.
  const [cur, setSeen] = useState<{ open: Record<string, number>; books: number; list: number }>({ open: {}, books: 1, list: 1 });
  const pagesOf = (b: Book) => cur.open[b.key] ?? (books.length === 1 ? 1 : 0);
  const setPages = (k: string, n: number) => setSeen({ ...cur, open: { ...cur.open, [k]: n } });

  const names = new Map(accounts.map((a) => [a.code, a.name]));
  const what = f.scope === "sales" || f.scope === "purchase" ? GL_SCOPES.find((s) => s.k === f.scope)!.l
    : f.accounts.length === 1 ? names.get(f.accounts[0]) ?? f.accounts[0]
    : f.accounts.length ? `${f.accounts.length} accounts` : f.scope === "general" ? "General" : "All accounts";
  const period = glPeriodText(f, fmtDocDate);
  const diff = grouped ? grouped.grandDr - grouped.grandCr : 0;

  const file = () => {
    const x = one ? glAccountExport(one, drCr) : grouped ? glGroupedExport(grouped) : flat ? glFlatExport(flat) : null;
    if (!x) return null;
    const acc = f.accounts.length === 1 ? f.accounts[0] : "";
    return {
      file: `general-ledger${acc ? `-${acc}` : ""}${f.from ? `-${f.from}` : ""}${f.to ? `-${f.to}` : ""}`, sheet: "General Ledger", title: "General Ledger", sub: `${period}${f.scope === "general" ? " · General" : ""}`, aoa: x.aoa, moneyFormat: true,
      pdf: { rowKind: (_r: (string | number)[], i: number) => x.kinds[i], leftCols: one ? [1, 2] : grouped ? [1, 2, 3, 4] : [1, 2, 3], company: COMPANY.HOOKKA.name },
    };
  };
  const printParty = () => {
    const w = party ? window.open("", "_blank") : null;
    if (!w || !party) return;
    // Every party name / ref is escaped by the builder.
    w.document.write(buildPartyLedgerHtml({ companyName: COMPANY.HOOKKA.name, title: f.scope === "sales" ? "Debtor Ledger" : "Creditor Ledger", from: party.from, to: party.to, parties: party.parties }));
    w.document.close();
  };

  return (
    <FinScreen title="General Ledger" onBack={back} actions={[moreAction(() => setMoreOpen(true))]}>
      <PickRow picks={[{ l: `Filter · ${what} · ${period}`, aria: "Filter", onTap: () => setFilterOpen(true) }]} />
      <FinFresh url={url} resp={data} updating={updating} error={error} />
      {loading && !data ? (
        <FinSkel n={3} h={72} />
      ) : failed ? (
        <FinState icon={CloudOff} bg="#FBE7E3" c={F.neg} t="Couldn't load the ledger." s={data?.error || "The finance service didn't answer."} btn={{ l: "Try again", onTap: () => refresh() }} />
      ) : !books.length && !list.length ? (
        <FinState icon={BookOpen} bg={F.cream} c={F.gold} t="No entries" s="Nothing was posted for this filter." btn={{ l: "Change the filter", onTap: () => setFilterOpen(true) }} />
      ) : (
        <>
          {grouped ? <SmallNote>{grouped.accounts.length} account{grouped.accounts.length === 1 ? "" : "s"} · total debit {fig(grouped.grandDr)} · total credit {fig(grouped.grandCr)} · <b style={{ color: diff === 0 ? F.pos : F.neg }}>{diff === 0 ? "no difference" : `difference ${fig(diff)}`}</b></SmallNote> : null}
          {party ? <SmallNote>{books.length} {f.scope === "sales" ? "customer" : "supplier"}{books.length === 1 ? "" : "s"} · total debit {fig(books.reduce((s, b) => s + b.dr, 0))} · total credit {fig(books.reduce((s, b) => s + b.cr, 0))} · balance {fig(party.parties.reduce((s, p) => s + p.closingSen, 0))}</SmallNote> : null}
          {flat ? <SmallNote>{flat.totalRows} entries{flat.capped ? `, the latest ${flat.rows.length} here; choose fewer days to see older ones` : ""}.</SmallNote> : null}
          {grouped?.capped ? <FinBanner tone="warn" icon={BookOpen} t="Not every entry is here" s="The report stops at 4,000 entries. Choose fewer days to see every account." /> : null}
          {books.length ? (
            <section data-testid="gl-books" style={{ borderRadius: 18, background: F.card, boxShadow: `0 0 0 1px ${F.line}`, overflow: "hidden" }}>
              {portion(books, cur.books).map((b, i) => {
                const pages = pagesOf(b);
                return (
                  <div key={b.key} style={{ borderTop: i ? `1px solid ${F.line}` : "none" }}>
                    <button type="button" aria-expanded={pages > 0} onClick={() => setPages(b.key, pages > 0 ? 0 : 1)}
                      style={{ display: "flex", alignItems: "center", gap: 6, width: "100%", minHeight: 48, padding: "8px 14px", border: "none", background: pages ? F.cream : "none", font: "inherit", color: "inherit", textAlign: "left", cursor: "pointer" }}>
                      <ChevronRight size={14} strokeWidth={2.4} color={F.goldMid} style={{ flex: "none", transform: pages ? "rotate(90deg)" : "none" }} />
                      <span style={{ flex: 1, minWidth: 0 }}><span style={{ display: "block", fontSize: 13.5, fontWeight: 700, overflowWrap: "anywhere" }}>{b.title}</span><span style={{ display: "block", fontSize: 11.5, color: F.muted }}>{b.code} · {b.rows.length} entr{b.rows.length === 1 ? "y" : "ies"}</span></span>
                      <span style={{ flex: "none", fontSize: 13, fontWeight: 700, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>{b.close}</span>
                    </button>
                    {pages ? (
                      <>
                        <Total l="Balance at the start" v={b.open} />
                        <Entries rows={portion(b.rows, pages)} go={navigate} />
                        <More all={b.rows.length} pages={pages} onTap={() => setPages(b.key, pages + 1)} />
                        <Total l="Total debit" v={fig(b.dr)} />
                        <Total l="Total credit" v={fig(b.cr)} />
                        <Total l="Balance at the end" v={b.close} strong />
                      </>
                    ) : null}
                  </div>
                );
              })}
              <More all={books.length} pages={cur.books} onTap={() => setSeen({ ...cur, books: cur.books + 1 })} />
            </section>
          ) : (
            <section data-testid="gl-list" style={{ borderRadius: 18, background: F.card, boxShadow: `0 0 0 1px ${F.line}`, overflow: "hidden" }}>
              <Entries rows={portion(list, cur.list)} go={navigate} />
              <More all={list.length} pages={cur.list} onTap={() => setSeen({ ...cur, list: cur.list + 1 })} />
            </section>
          )}
        </>
      )}
      <FinSheet open={filterOpen} onClose={() => setFilterOpen(false)} title="Filter">
        {filterOpen ? <FilterBody f={f} accounts={accounts} onShow={(n) => { setF(n); setFilterOpen(false); }} /> : null}
      </FinSheet>
      <MoreSheet open={moreOpen} onClose={() => setMoreOpen(false)} items={[
        { l: "Filter", s: what, icon: SlidersHorizontal, onTap: () => setFilterOpen(true) },
        ...(party ? [{ l: "Print", s: "One section for each name", icon: Printer, onTap: printParty }] : fileItems(ok ? file : null)),
      ]} />
    </FinScreen>
  );
}

const line = { display: "flex", alignItems: "center", gap: 8, width: "100%", padding: "7px 14px 7px 34px", borderWidth: "1px 0 0", borderStyle: "dashed", borderColor: F.line } as const;

function Total({ l, v, strong }: { l: string; v: string; strong?: boolean }) {
  return <div style={{ ...line, fontSize: 12.5, fontWeight: strong ? 800 : 600, color: strong ? F.ink : F.muted, boxSizing: "border-box" }}><span style={{ flex: 1 }}>{l}</span><span style={{ fontVariantNumeric: "tabular-nums" }}>{v}</span></div>;
}

function Entries({ rows, go }: { rows: Entry[]; go: (to: string) => void }) {
  return (
    <>
      {rows.map((r) => (
        <button key={r.key} type="button" disabled={!r.href} onClick={r.href ? () => go(r.href as string) : undefined}
          style={{ ...line, minHeight: 48, background: "none", font: "inherit", color: "inherit", textAlign: "left", cursor: r.href ? "pointer" : "default", padding: "7px 14px" }}>
          <span style={{ flex: 1, minWidth: 0 }}>
            <span style={{ display: "block", fontSize: 13, fontWeight: 600, overflowWrap: "anywhere" }}>{r.l}</span>
            <span style={{ display: "block", fontSize: 11.5, color: F.muted, overflowWrap: "anywhere" }}>{dayMon(r.day, true)} · {r.s}</span>
          </span>
          <span style={{ flex: "none", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
            {r.dr || !r.cr ? <span style={{ display: "block", fontSize: 13, fontWeight: 700 }}>{fig(r.dr)} Dr</span> : null}
            {r.cr ? <span style={{ display: "block", fontSize: 13, fontWeight: 700 }}>{fig(r.cr)} Cr</span> : null}
            {r.bal ? <span style={{ display: "block", fontSize: 11.5, color: F.muted }}>{r.bal}</span> : null}
          </span>
        </button>
      ))}
    </>
  );
}

function More({ all, pages, onTap }: { all: number; pages: number; onTap: () => void }) {
  const left = all - pages * 50;
  return left > 0 ? <button type="button" onClick={onTap} style={{ width: "100%", minHeight: 44, border: "none", borderTop: `1px solid ${F.line}`, background: F.cream, font: "inherit", fontSize: 13, fontWeight: 700, color: F.gold, cursor: "pointer" }}>Show {Math.min(50, left)} more of {all}</button> : null;
}

const FIELD = { width: "100%", height: 44, boxSizing: "border-box", padding: "0 12px", borderRadius: 12, border: `1px solid ${F.line}`, background: F.card, color: F.ink, font: "inherit", fontSize: 16 } as const;
const LAB = { display: "block", fontSize: 12, color: F.muted, fontWeight: 600, margin: "2px 0 6px" } as const;

function Chips<K extends string>({ opts, cur, set, aria }: { opts: readonly { k: K; l: string }[]; cur: K; set: (k: K) => void; aria: string }) {
  return (
    <div role="group" aria-label={aria} style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
      {opts.map((o) => <button key={o.k} type="button" aria-pressed={o.k === cur} onClick={() => set(o.k)} style={{ height: 40, padding: "0 14px", border: "none", borderRadius: 999, font: "inherit", fontSize: 13.5, fontWeight: o.k === cur ? 700 : 600, background: o.k === cur ? F.grad : F.card, color: o.k === cur ? "#FFFFFF" : F.ink, boxShadow: o.k === cur ? "none" : `inset 0 0 0 1px ${F.line}`, cursor: "pointer" }}>{o.l}</button>)}
    </div>
  );
}

function FilterBody({ f, accounts, onShow }: { f: GlFilter; accounts: ChartOfAccount[]; onShow: (f: GlFilter) => void }) {
  const [n, setN] = useState(f);
  const [q, setQ] = useState("");
  const party = n.scope === "sales" || n.scope === "purchase";
  const needle = q.trim().toLowerCase();
  const inScope = accounts.filter((a) => n.scope !== "general" || (a.specialAccountType !== "SDC" && a.specialAccountType !== "SCC")).sort((a, b) => a.code.localeCompare(b.code));
  const hits = needle ? inScope.filter((a) => a.code.toLowerCase().startsWith(needle) || a.name.toLowerCase().includes(needle)) : [];
  const flip = (code: string) => setN({ ...n, accounts: n.accounts.includes(code) ? n.accounts.filter((c) => c !== code) : [...n.accounts, code] });
  const name = (code: string) => accounts.find((a) => a.code === code)?.name ?? "";
  const row = (code: string, l: string, on: boolean) => (
    <button key={code} type="button" aria-pressed={on} onClick={() => flip(code)} style={{ display: "flex", alignItems: "center", gap: 10, width: "100%", minHeight: 44, padding: "4px 4px", border: "none", borderTop: `1px solid ${F.hair}`, background: "none", font: "inherit", fontSize: 13.5, color: F.ink, textAlign: "left", cursor: "pointer" }}>
      <span aria-hidden style={{ width: 20, height: 20, flex: "none", borderRadius: 6, background: on ? F.grad : F.card, boxShadow: on ? "none" : `inset 0 0 0 1.5px ${F.chev}`, color: "#FFFFFF", fontSize: 13, lineHeight: "20px", textAlign: "center" }}>{on ? "✓" : ""}</span>
      <span style={{ flex: 1, minWidth: 0 }}>{l} <span style={{ color: F.muted, fontSize: 11.5 }}>{code}</span></span>
    </button>
  );
  return (
    <>
      {/* Another ledger clears the accounts picked: they may not be in it. */}
      <div><span style={LAB}>Ledger</span><Chips aria="Ledger" opts={GL_SCOPES} cur={n.scope} set={(scope) => setN({ ...n, scope, accounts: [] })} /></div>
      <div style={{ display: "flex", gap: 10 }}>
        <label style={{ flex: 1, minWidth: 0 }}><span style={LAB}>From</span><input type="date" value={n.from} onChange={(e) => setN({ ...n, from: e.target.value })} style={FIELD} /></label>
        <label style={{ flex: 1, minWidth: 0 }}><span style={LAB}>To</span><input type="date" value={n.to} onChange={(e) => setN({ ...n, to: e.target.value })} style={FIELD} /></label>
      </div>
      {party ? null : (
        <>
          <div><span style={LAB}>Shown</span><Chips aria="Shown" opts={[{ k: "grouped", l: "By account" }, { k: "flat", l: "One list" }]} cur={n.view} set={(view) => setN({ ...n, view })} /></div>
          <div>
            <span style={LAB}>Accounts{n.accounts.length ? ` · ${n.accounts.length} picked` : " · all"}</span>
            <FinSearch v={q} on={setQ} ph="Name or first digits of the code" />
            {n.accounts.map((c) => row(c, name(c), true))}
            {hits.length > 1 ? <button type="button" onClick={() => setN({ ...n, accounts: [...new Set([...n.accounts, ...hits.map((a) => a.code)])] })} style={{ width: "100%", minHeight: 44, border: "none", background: "none", font: "inherit", fontSize: 13, fontWeight: 700, color: F.gold, textAlign: "left", cursor: "pointer" }}>Pick all {hits.length} found</button> : null}
            {hits.filter((a) => !n.accounts.includes(a.code)).slice(0, 50).map((a) => row(a.code, a.name, false))}
            {needle && !hits.length ? <SmallNote>No account with that name or code.</SmallNote> : null}
          </div>
        </>
      )}
      <ShowButton onTap={() => onShow(n)} />
      <button type="button" onClick={() => setN({ scope: "all", accounts: [], from: "", to: "", view: n.view })} style={{ minHeight: 44, border: "none", background: "none", font: "inherit", fontSize: 13.5, fontWeight: 700, color: F.gold, cursor: "pointer" }}>Clear: every account, every date</button>
    </>
  );
}
