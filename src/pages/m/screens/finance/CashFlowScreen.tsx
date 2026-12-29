// ---------------------------------------------------------------------------
// Cash Flow on the phone (owner 2026-12-27): start of the month, money in,
// money out, now — each opens down to the payments behind it. Reads the desktop
// statement (/api/accounting/cashflow-statement), one month at a time — the
// engine's own rows and the figure in that month's column. A month the engine
// did not send a column for says so; another month's figures are never shown.
//  · Money in / out are the statement's lines by their own sign, brought to the
//    bank's in and out of the month (the dashboard's figures, GET /dashboard),
//    so this page, Six months and the dashboard say the same (cfInOut).
//  · Six months (?view=range, CfRange.tsx) in the period drop-down's sheet.
//  · Full statement (?view=statement, CfStatement.tsx) with the forecast, the
//    levels, PDF and Excel behind ⋯.
// Read-only: no Edit Layout, no capex inputs.
// ---------------------------------------------------------------------------
import { useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { CalendarRange, CalendarX, CloudOff, ListTree, Table2, TrendingUp } from "lucide-react";
import { useCachedJson } from "@/lib/cached-fetch";
import { todayYmdMY } from "@/lib/utils";
import { monthOptions, periodLabel } from "@/lib/finance-reports";
import { cashFlowAoa } from "@/lib/finance-report-exports";
import { cfCleanRows, cfColumnIndex, monthsBefore } from "./m-finance-lib";
import { FinScreen, FinSkel, FinState } from "./fin-kit";
import { FinFresh } from "./fin-fresh";
import { F, monYear, rm } from "./fin-format";
import { CfDrillSheet } from "./fin-statement";
import { CfRange } from "./CfRange";
import { CfStatement, type CfResp } from "./CfStatement";
import { Change, Ladder, MoreSheet, PickRow, PickSheet, ReportHero, SmallNote } from "./report-kit";
import { fileItems, levelItems, moreAction, useFlips, type MoreItem } from "./report-actions";
import { cfInOut, fig, figSigned, type LadderNode } from "./report-ladder";
import { useBack } from "../../lib/use-back";
import type { DashFullRow } from "./DashSections";

type View = "month" | "range" | "statement";
type DashResp = { success?: boolean; data?: { rows: DashFullRow[] } };

export function CashFlowScreen() {
  const finBack = useBack("/m/finance");
  const cfBack = useBack("/m/finance/cashflow");
  const today = todayYmdMY();
  const months = useMemo(() => monthOptions(today.slice(0, 7), 18), [today]);
  // ?period=YYYY-MM (the Finance Dashboard's "Open Cash Flow") opens that month; anything else opens the latest.
  const [qs, setQs] = useSearchParams();
  const [at, setAt] = useState(() => Math.max(0, months.indexOf(qs.get("period") ?? "")));
  const v0 = qs.get("view");
  const mode: View = v0 === "range" || v0 === "statement" ? v0 : "month";
  const period = months[at];
  const [forecast, setForecast] = useState(false);
  const cfUrl = `/api/accounting/cashflow-statement?period=${period}`;
  const { data, loading, error, updating, refresh } = useCachedJson<CfResp>(cfUrl, undefined, { retryStale: true });
  const stmt = data?.success ? data.data : undefined;
  const ci = stmt ? cfColumnIndex(stmt.columns, period) : -1;
  const label = periodLabel(period, today);
  const running = label.includes("so far");
  const failed = data?.success === false || (!!error && !data);
  const { data: dash } = useCachedJson<DashResp>("/api/accounting/dashboard?granularity=month&periods=12", undefined, { retryStale: true });
  const bankRow = dash?.success ? dash.data?.rows.find((r) => r.key === period)?.cashFlow : undefined;
  const bank = bankRow?.inflow != null && bankRow.outflow != null ? { inflow: bankRow.inflow, outflow: bankRow.outflow } : null;

  const val = (kind: string): number | null => {
    const r = stmt?.rows.find((x) => x.kind === kind);
    return r && ci >= 0 ? r.values[ci] ?? null : null;
  };
  const net = val("total");
  const sides = stmt && ci >= 0 ? cfInOut(stmt.rows, ci, bank) : null;
  const point = (id: string, l: string, v: number | null): LadderNode => ({ id, label: l, kind: "result", vals: [v], turned: false, kids: [] });
  const nodes: LadderNode[] = sides ? [point("bf", "Start of the month", val("bf")), sides.in, sides.out, point("cf", running ? "Now" : "End of the month", val("cf"))] : [];

  const flips = useFlips(1);
  const [sheet, setSheet] = useState<"period" | "more" | null>(null);
  const [drill, setDrill] = useState<{ key: string; label: string } | null>(null);
  const go = (v: View) => setQs(v === "month" ? {} : { view: v });

  const file = fileItems(stmt ? () => ({
    file: `CashFlow-${period}`, sheet: "Statement of Cash Flow", title: "Statement of Cash Flow", sub: `Period: ${period}`, aoa: cashFlowAoa(stmt.columns, cfCleanRows(stmt.rows, true), null),
  }) : null);
  const more: MoreItem[] = [
    ...(mode === "month" ? [] : [{ l: "This month", s: "Start, in, out and now", icon: CalendarX, onTap: () => go("month") }]),
    ...(mode === "range" ? [] : [{ l: "Six months", s: "In, out and net, month by month", icon: CalendarRange, onTap: () => go("range") }]),
    ...(mode === "statement" ? [] : [{ l: "Full statement", s: "In the order of the computer's report", icon: Table2, onTap: () => go("statement") }]),
    { l: "Forecast", s: "Beside each figure of the full statement, and in Six months", icon: TrendingUp, on: forecast, onTap: () => { setForecast(!forecast); if (!forecast && mode === "month") go("statement"); } },
    ...(mode === "range" ? [] : levelItems(4, flips.level, flips.setLevel, ListTree)),
    ...file,
  ];

  return (
    <FinScreen title="Cash Flow" onBack={mode === "month" ? finBack : cfBack} actions={[moreAction(() => setSheet("more"))]}>
      <PickRow picks={[{ l: mode === "range" ? `${monYear(monthsBefore(period, 5))} – ${monYear(period)}` : monYear(period), aria: "Period", onTap: () => setSheet("period") }]} />
      <FinFresh url={cfUrl} resp={data} updating={updating} error={error} />
      {loading && !data ? (
        <FinSkel n={2} h={150} />
      ) : failed ? (
        <FinState icon={CloudOff} bg="#FBE7E3" c={F.neg} t="Couldn't load the cash flow." s={data?.error || "The finance service didn't answer."} btn={{ l: "Try again", onTap: () => refresh() }} />
      ) : mode === "range" ? (
        <CfRange end={period} latest={months[0]} stmt={stmt} forecast={forecast} />
      ) : !stmt || ci < 0 || stmt.rows.length === 0 ? (
        <FinState icon={CalendarX} bg={F.track} c={F.muted} t="No cash flow for selected month" s={<>No cash flow for {label}. Pick another month.</>} />
      ) : mode === "statement" ? (
        <CfStatement actual={stmt} period={period} forecast={forecast} flips={flips} onLine={(key, l) => setDrill({ key, label: l })} />
      ) : (
        <>
          <ReportHero test="cf-now" k={running ? "Cash now · so far" : `Cash at the end of ${monYear(period)}`} sen={val("cf")}
            sub={net === null ? undefined : <><Change sen={net} /> {running ? "this month" : `in ${monYear(period)}`}</>} />
          <Ladder test="cf-ladder" nodes={nodes} look={{
            ...flips, bars: true,
            text: (n) => (n.kind === "result" ? fig(n.vals[0]) : figSigned(n.vals[0])),
            colour: (n) => (n.kind === "result" || !n.vals[0] ? undefined : n.vals[0] > 0 ? F.pos : F.neg),
            barColour: (n) => (n.id === "in" ? F.pos : F.neg),
            onCode: (n) => setDrill({ key: n.code as string, label: n.label }),
          }} />
          <SmallNote>{sides?.tied
            ? "Money in and out as they went through the bank. Moves between our own accounts are left out."
            : `Money in and out are the statement's lines; a refund is taken off inside its line.${bank ? ` Through the bank: in ${rm(bank.inflow)}, out ${rm(bank.outflow)}.` : ""}`} {sides?.in.kids.some((k) => k.id.endsWith(">netted")) ? `"In and out again" is money that came in and went back out inside the same line, ${rm(sides.in.kids.find((k) => k.id.endsWith(">netted"))?.vals[0])} on both sides.` : ""}</SmallNote>
        </>
      )}
      <CfDrillSheet period={period} lineKey={drill?.key ?? null} label={drill?.label ?? ""} onClose={() => setDrill(null)} />
      <PickSheet open={sheet === "period"} onClose={() => setSheet(null)} title="Which period" value={{ view: mode === "range" ? "range" : "month", month: period }}
        groups={(v) => [
          { key: "view", opts: [{ k: "month", l: "Month" }, { k: "range", l: "Six months" }] },
          { key: "month", label: v.view === "range" ? "Up to" : "Month", opts: months.map((k) => ({ k, l: monYear(k) })) },
        ]}
        onShow={(v) => { setAt(Math.max(0, months.indexOf(v.month))); if ((v.view === "range") !== (mode === "range")) go(v.view as View); }} />
      <MoreSheet open={sheet === "more"} onClose={() => setSheet(null)} items={more} />
    </FinScreen>
  );
}
