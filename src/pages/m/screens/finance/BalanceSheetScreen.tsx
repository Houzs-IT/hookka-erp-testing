// ---------------------------------------------------------------------------
// Balance Sheet on the phone (owner 2026-12-27): net assets first with the
// balanced mark, what we own and what we owe as two bars, then the sections
// that open. Reads the desktop sheet (/api/accounting/pl `balanceSheet`) as at a
// month end; the sums are the desktop's (bsSides). Accounts that share a Chart of
// Accounts parent sit under it (groupBsEntries, as on the desktop); an account
// opens its b/f, the month's lines and c/f (GET /bs-drill). What we owe is
// written with a minus. Six months (?view=months, BsSixMonths.tsx), PDF and Excel
// are behind ⋯. The company choice lists only the companies useCompanyOptions can
// name truthfully (today: the group), and the By company card shows only when a
// real company exists (GroupByCompanyCard). Read-only: no Edit Layout.
// ---------------------------------------------------------------------------
import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Building2, CloudOff, Columns3, ListTree, Scale } from "lucide-react";
import { useCachedJson } from "@/lib/cached-fetch";
import { todayYmdMY } from "@/lib/utils";
import { COMPANY } from "@/lib/constants";
import { checkLabel, monthOptions, periodLabel } from "@/lib/finance-reports";
import { balanceSheetExport } from "@/lib/finance-report-exports";
import { orgIdParam, useCompanyOptions } from "@/pages/accounting/shared";
import type { BalanceSheetEntry } from "@/types";
import { bsSides, netAssets } from "./m-finance-lib";
import { FinCard, FinScreen, FinSkel, FinState } from "./fin-kit";
import { FinFresh } from "./fin-fresh";
import { F, monYear, rm } from "./fin-format";
import { BsDrillSheet } from "./fin-statement";
import { BsSixMonths } from "./BsSixMonths";
import { Ladder, MoreSheet, PartsBar, PickRow, PickSheet, ReportHero, SmallNote } from "./report-kit";
import { fileItems, levelItems, moreAction, useFlips } from "./report-actions";
import { bsLadder, bsParts, type LadderNode } from "./report-ladder";
import { useBack } from "../../lib/use-back";

type BsResp = {
  success?: boolean; error?: string;
  data?: { balanceSheet?: BalanceSheetEntry[]; sheetStock?: { month: string; totalSen: number } | null; sheetStockError?: string | null };
};

export function BalanceSheetScreen() {
  const finBack = useBack("/m/finance");
  const bsBack = useBack("/m/finance/bs");
  const today = todayYmdMY();
  const months = useMemo(() => monthOptions(today.slice(0, 7), 18), [today]);
  // ?period=YYYY-MM (the Finance Dashboard's "Open Balance Sheet") opens that month-end; anything else opens the latest.
  const [qs, setQs] = useSearchParams();
  const [at, setAt] = useState(() => Math.max(0, months.indexOf(qs.get("period") ?? "")));
  const period = months[at];
  const six = qs.get("view") === "months";
  const companies = useCompanyOptions();
  const [company, setCompany] = useState("");
  const bsUrl = company ? `/api/accounting/pl?period=${period}${orgIdParam(company)}` : `/api/accounting/pl?period=${period}`;
  const { data, loading, error, updating, refresh } = useCachedJson<BsResp>(bsUrl, undefined, { retryStale: true });
  const entries = data?.success ? data.data?.balanceSheet ?? [] : [];
  const sides = bsSides(entries);
  const parts = bsParts(entries);
  const nodes = bsLadder(entries);
  const label = periodLabel(period, today);
  const running = label.includes("so far");
  const failed = data?.success === false || (!!error && !data);
  const flips = useFlips(1);
  const [sheet, setSheet] = useState<"period" | "company" | "more" | null>(null);
  const [drill, setDrill] = useState<{ code: string; label: string } | null>(null);
  const stock = data?.success ? data.data?.sheetStock ?? null : null;
  const stockErr = data?.success ? data.data?.sheetStockError ?? null : null;

  const realCompanies = companies.filter((o) => o.value !== "");
  const stockNote = stock
    ? `Stock lines show the P&L's closing stock for ${monYear(stock.month)} (the Stock Summary figure), read live — nothing is posted to the ledger. Current Year Earnings carries the difference from the ledger.`
    : stockErr
      ? `The stock could not be read (${stockErr}) — the stock lines show the ledger's own balance.`
      : undefined;
  const companyName = (v: string) => (v ? companies.find((o) => o.value === v)?.label ?? v : "All companies");
  const both = Math.max(1, Math.abs(parts.ownSen), Math.abs(parts.oweSen));

  const more = [
    { l: "Six months", s: "Every line, month-end by month-end", icon: Columns3, onTap: () => setQs({ view: "months" }) },
    ...levelItems(3, flips.level, flips.setLevel, ListTree),
    ...fileItems(!six && entries.length ? () => {
      const { aoa, kinds } = balanceSheetExport(entries);
      return { file: `balance-sheet-${period}${company ? `-${company}` : ""}`, sheet: "Balance Sheet", title: "Balance Sheet", sub: `As At End Of ${label}`, aoa, moneyFormat: true, pdf: { rowKind: (_r: (string | number)[], i: number) => kinds[i], leftCols: [1], company: COMPANY.HOOKKA.name } };
    } : null),
  ];

  return (
    <FinScreen title={six ? "Balance Sheet by month" : "Balance Sheet"} onBack={six ? bsBack : finBack} actions={[moreAction(() => setSheet("more"))]}>
      <PickRow picks={[
        { l: six ? `6 months to ${monYear(period)}` : `As at ${monYear(period)}`, aria: "Month end", onTap: () => setSheet("period") },
        ...(realCompanies.length && !six ? [{ l: companyName(company), aria: "Company", onTap: () => setSheet("company") }] : []),
      ]} />
      {six ? <BsSixMonths end={period} flips={flips} openMonth={(ym) => { setAt(Math.max(0, months.indexOf(ym))); setQs({}); }} /> : (
        <>
          <FinFresh url={bsUrl} resp={data} updating={updating} error={error} />
          {loading && !data ? (
            <FinSkel n={2} h={160} />
          ) : failed ? (
            <FinState icon={CloudOff} bg="#FBE7E3" c={F.neg} t="Couldn't load the balance sheet." s={data?.error || "The finance service didn't answer."} btn={{ l: "Try again", onTap: () => refresh() }} />
          ) : entries.length === 0 ? (
            <FinState icon={Scale} bg={F.cream} c={F.gold} t="No balance sheet" s={`No balance sheet for ${label}.`} />
          ) : (
            <>
              <ReportHero test="bs-net" k={`Net assets (what we own less what we owe)${running ? " · so far" : ""}`} sen={netAssets(sides)}
                sub={<b data-testid="bs-check" style={{ color: sides.diff === 0 ? F.pos : F.neg }}>{sides.diff === 0 ? "Balanced ✓" : checkLabel(sides.diff)}</b>}>
                <PartsBar title="What we own" sen={parts.ownSen} parts={parts.own} colours={[F.gold, F.goldLight, F.sand]} width={(Math.abs(parts.ownSen) / both) * 100} />
                <PartsBar title="What we owe" sen={parts.oweSen} parts={parts.owe} colours={[F.neg, "#D69A92"]} width={(Math.abs(parts.oweSen) / both) * 100} />
              </ReportHero>
              <Ladder test="bs-statement" nodes={nodes} look={{ ...flips, onCode: (n: LadderNode) => setDrill({ code: n.code as string, label: `${n.code} · ${n.label}` }) }} />
              {stockNote ? <SmallNote>{stockNote}</SmallNote> : null}
              {company === "" && realCompanies.length > 0 ? <ByCompanyCard period={period} companies={realCompanies} onPick={setCompany} /> : null}
            </>
          )}
        </>
      )}
      <BsDrillSheet period={period} account={drill?.code ?? null} orgParam={orgIdParam(company)} label={drill?.label ?? ""} onClose={() => setDrill(null)} />
      <PickSheet open={sheet === "period"} onClose={() => setSheet(null)} title="Which month end" value={{ month: period }} groups={() => [{ key: "month", label: six ? "Six months up to" : "As at the end of", opts: months.map((k) => ({ k, l: monYear(k) })) }]} onShow={(v) => setAt(Math.max(0, months.indexOf(v.month)))} />
      <PickSheet open={sheet === "company"} onClose={() => setSheet(null)} title="Which company" value={{ company }} groups={() => [{ key: "company", opts: companies.map((o) => ({ k: o.value, l: companyName(o.value) })) }]} onShow={(v) => setCompany(v.company)} />
      <MoreSheet open={sheet === "more"} onClose={() => setSheet(null)} items={six ? more.slice(1) : more} />
    </FinScreen>
  );
}

/** Net assets by company (consolidated view only) — the desktop GroupByCompanyCard's read. */
function ByCompanyCard({ period, companies, onPick }: { period: string; companies: { value: string; label: string }[]; onPick: (v: string) => void }) {
  const [rows, setRows] = useState<{ value: string; label: string; equitySen: number }[] | null>(null);
  const key = companies.map((c) => c.value).join(",");
  useEffect(() => {
    let stale = false;
    Promise.all(companies.map(async (co) => {
      try {
        const r = await fetch(`/api/accounting/pl?period=${period}${orgIdParam(co.value)}`);
        const j = (await r.json()) as { data?: { balanceSheet?: { category: string; balance: number }[] } };
        return { value: co.value, label: co.label, equitySen: (j?.data?.balanceSheet ?? []).filter((e) => e.category === "EQUITY").reduce((s, e) => s + (e.balance || 0), 0) };
      } catch {
        return { value: co.value, label: co.label, equitySen: 0 };
      }
    })).then((res) => { if (!stale) setRows(res); });
    return () => { stale = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- key is the stable identity of companies
  }, [period, key]);
  return (
    <FinCard title="By company" icon={Building2} sub="Consolidated view only"
      rows={(rows ?? []).map((r) => ({ key: r.value, l: r.label, s: "Equity", v: rm(r.equitySen), vc: r.equitySen < 0 ? F.neg : F.ink, go: true, onTap: () => onPick(r.value) }))}
      empty={rows ? undefined : "Loading…"} />
  );
}
