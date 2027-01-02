// ---------------------------------------------------------------------------
// Trial Balance on the phone (owner 2026-12-27): total debit and the balanced
// mark, then the Chart of Accounts sections that open to their accounts; an
// account opens its ledger for the same month. GET /api/accounting/trial-balance
// ?asOf= with the computer's own as-at date and sections (finance-reports.ts).
// ---------------------------------------------------------------------------
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { CloudOff, ListTree, Scale } from "lucide-react";
import { useTodayMY, useMonthChoice } from "@/lib/use-today";
import { useCachedJson } from "@/lib/cached-fetch";
import { fmtDocDate } from "@/lib/finance-daily";
import { COMPANY } from "@/lib/constants";
import { asAtDate, checkLabel, monthOptions, periodLabel, tbSections } from "@/lib/finance-reports";
import { trialBalanceExport } from "@/lib/finance-report-exports";
import { orgIdParam, useCompanyOptions } from "@/pages/accounting/shared";
import { FinScreen, FinSkel, FinState } from "./fin-kit";
import { FinFresh } from "./fin-fresh";
import { F, monYear, rm } from "./fin-format";
import { Ladder, MoreSheet, PickRow, PickSheet, ReportHero, SmallNote } from "./report-kit";
import { fileItems, levelItems, moreAction, useFlips } from "./report-actions";
import { fig, isOpen, tbLadder, type LadderNode } from "./report-ladder";
import { useBack } from "../../lib/use-back";

type TbRow = { accountCode: string; accountName: string; type: string; debitSen: number; creditSen: number };
type TbResp = { success?: boolean; error?: string; data?: { rows: TbRow[]; totalDr: number; totalCr: number; balanced: boolean } };

export function TrialBalanceScreen() {
  const back = useBack("/m/finance");
  const navigate = useNavigate();
  const today = useTodayMY();
  const months = monthOptions(today.slice(0, 7), 24);
  const [ym, setYm] = useMonthChoice();
  const asOf = asAtDate(ym, today);
  const companies = useCompanyOptions();
  const real = companies.filter((o) => o.value !== "");
  const [company, setCompany] = useState("");
  const url = `/api/accounting/trial-balance?asOf=${asOf}${orgIdParam(company)}`;
  const { data, loading, error, updating, refresh } = useCachedJson<TbResp>(url);
  const tb = data?.success ? data.data ?? null : null;
  const secs = tb ? tbSections(tb.rows) : [];
  const nodes = tbLadder(secs);
  const failed = data?.success === false || (!!error && !data);
  const flips = useFlips(1);
  const [sheet, setSheet] = useState<"month" | "company" | "more" | null>(null);
  const companyName = (v: string) => (v ? companies.find((o) => o.value === v)?.label ?? v : "All companies");

  // Both sides of a line, the empty one left out.
  const text = (n: LadderNode) => {
    const [dr, cr] = [n.vals[0] ?? 0, n.vals[1] ?? 0];
    return <>{dr || !cr ? <span style={{ display: "block" }}>{fig(dr)} Dr</span> : null}{cr ? <span style={{ display: "block" }}>{fig(cr)} Cr</span> : null}</>;
  };

  return (
    <FinScreen title="Trial Balance" onBack={back} actions={[moreAction(() => setSheet("more"))]}>
      <PickRow picks={[{ l: `As at ${monYear(ym)}`, aria: "Month", onTap: () => setSheet("month") }, ...(real.length ? [{ l: companyName(company), aria: "Company", onTap: () => setSheet("company") }] : [])]} />
      <FinFresh url={url} resp={data} updating={updating} error={error} />
      {loading && !data ? (
        <FinSkel n={2} h={150} />
      ) : failed ? (
        <FinState icon={CloudOff} bg="#FBE7E3" c={F.neg} t="Couldn't load the trial balance." s={data?.error || "The finance service didn't answer."} btn={{ l: "Try again", onTap: () => refresh() }} />
      ) : !tb || !tb.rows.length ? (
        <FinState icon={Scale} bg={F.cream} c={F.gold} t="No figures" s={`No account has a balance at ${fmtDocDate(asOf)}.`} />
      ) : (
        <>
          <ReportHero test="tb-total" k={`Total debit at ${fmtDocDate(asOf)}`} sen={tb.totalDr}
            sub={<>Total credit {rm(tb.totalCr)} · <b style={{ color: tb.balanced ? F.pos : F.neg }}>{tb.balanced ? "Balanced ✓" : checkLabel(tb.totalDr - tb.totalCr)}</b></>} />
          <Ladder test="tb-ladder" nodes={nodes} look={{ ...flips, text, sub: (n, depth) => (depth ? n.code : `${n.kids.length} account${n.kids.length === 1 ? "" : "s"}`), onCode: (n) => navigate(`/m/finance/gl?account=${encodeURIComponent(n.code as string)}&from=${ym}-01&to=${asOf}`) }} />
          <SmallNote>Dr = debit, Cr = credit. Tap an account for its ledger.</SmallNote>
        </>
      )}
      <PickSheet open={sheet === "month"} onClose={() => setSheet(null)} title="Which month end" value={{ ym }} groups={() => [{ key: "ym", opts: months.map((k) => ({ k, l: monYear(k) })) }]} onShow={(v) => setYm(v.ym)} />
      <PickSheet open={sheet === "company"} onClose={() => setSheet(null)} title="Which company" value={{ company }} groups={() => [{ key: "company", opts: companies.map((o) => ({ k: o.value, l: companyName(o.value) })) }]} onShow={(v) => setCompany(v.company)} />
      <MoreSheet open={sheet === "more"} onClose={() => setSheet(null)} items={[
        ...levelItems(2, flips.level, flips.setLevel, ListTree),
        ...fileItems(tb ? () => {
          // As on the computer: the file carries what is open on the screen.
          const { aoa, kinds } = trialBalanceExport(secs, (k) => { const n = nodes.find((x) => x.id === k); return !!n && isOpen(n, 0, flips.level, flips.flipped); }, tb);
          return { file: `trial-balance-${asOf}`, sheet: "Trial Balance", title: "Trial Balance", sub: `As at ${fmtDocDate(asOf)}`, aoa, moneyFormat: true, pdf: { rowKind: (_r: (string | number)[], i: number) => kinds[i], leftCols: [1], company: COMPANY.HOOKKA.name } };
        } : null).map((x) => ({ ...x, s: `With what is open on the screen, ${periodLabel(ym, "")}` })),
      ]} />
    </FinScreen>
  );
}
