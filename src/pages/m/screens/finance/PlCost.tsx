// ---------------------------------------------------------------------------
// P&L › Cost structure: GET /api/accounting/cost-structure[?fy=] — the financial
// year's material groups, split by product line with the desktop table's own rule
// (csGroupsFor). A group opens its last six months.
// ---------------------------------------------------------------------------
import { useMemo, useState } from "react";
import { CloudOff, PieChart } from "lucide-react";
import { useTodayMY } from "@/lib/use-today";
import { useCachedJson } from "@/lib/cached-fetch";
import { CS_COLOURS } from "@/lib/finance-chart-look";
import { useFiscalYears } from "@/pages/accounting/use-fiscal-years";
import { FinCard, FinScreen, FinSheet, FinSkel, FinState, type SheetRow } from "./fin-kit";
import { F, monYear, pctOf, rm } from "./fin-format";
import { FinFresh } from "./fin-fresh";
import { csGroupsFor, type CsData } from "./fin-cs";
import { PickRow, PickSheet } from "./report-kit";
import { LINES, scopeName, type Line } from "./pl-data";
import { useBack } from "../../lib/use-back";

type Meas = "spend" | "purchase" | "closing";
const MEAS: { k: Meas; l: string }[] = [{ k: "spend", l: "Spend" }, { k: "purchase", l: "Purchase" }, { k: "closing", l: "Closing stock" }];
export function PlCost({ line, setLine }: { line: Line; setLine: (l: Line) => void }) {
  const back = useBack("/m/finance/pl");
  const today = useTodayMY();
  const thisMonth = today.slice(0, 7);
  const fiscal = useFiscalYears();
  const recent = useMemo(() => (fiscal?.years ?? []).filter((y) => y.startYm <= thisMonth).slice(-2), [fiscal, thisMonth]);
  // ?fy=YYYY = the financial year starting in that year; none = the one holding today (server's pick).
  const fyOpts = [
    { k: "", l: recent[recent.length - 1]?.name ?? "This FY" },
    ...(recent.length > 1 ? [{ k: recent[0].startYm.slice(0, 4), l: recent[0].name }] : []),
  ];
  const [fy, setFy] = useState("");
  const [meas, setMeas] = useState<Meas>("spend");
  const [sheet, setSheet] = useState<"year" | "scope" | null>(null);
  const [trend, setTrend] = useState<string | null>(null);
  const url = `/api/accounting/cost-structure${fy ? `?fy=${fy}` : ""}`;
  const { data, loading, error, updating, refresh } = useCachedJson<{ success?: boolean; error?: string; data?: CsData }>(url, undefined, { retryStale: true });
  const d = data?.success ? data.data : undefined;
  // A refresh that failed keeps the figures on screen (FinFresh says so); only a read with no copy at all is an error page.
  const failed = data?.success === false || (!!error && !data);
  // The months to date (the desktop table's Total row covers these).
  const toDate = d ? d.cols.map((m, i) => (m <= thisMonth ? i : -1)).filter((i) => i >= 0) : [];
  const last = toDate[toDate.length - 1];
  const groups = d ? csGroupsFor(d, line) : [];
  const amountOf = (g: (typeof groups)[number], i: number) => (meas === "closing" ? g.months[i].closing : meas === "purchase" ? g.months[i].purchase : g.months[i].spend);
  const totalOf = (g: (typeof groups)[number]) => (meas === "closing" ? (last === undefined ? 0 : g.months[last].closing) : toDate.reduce((s, i) => s + amountOf(g, i), 0));
  const items = groups.map((g, i) => ({ g, v: totalOf(g), c: CS_COLOURS[i % CS_COLOURS.length] })).filter((x) => x.v !== 0).sort((a, b) => b.v - a.v);
  const total = items.reduce((s, x) => s + x.v, 0);
  const pos = items.reduce((s, x) => s + Math.max(0, x.v), 0);
  const trendGroup = groups.find((g) => g.group === trend);
  const trendRows: SheetRow[] = trendGroup ? toDate.slice(-6).map((i) => ({ key: d!.cols[i], l: monYear(d!.cols[i]), v: rm(amountOf(trendGroup, i)), w: 600 })) : [];
  const measWord = { spend: "spent on materials", purchase: "purchased", closing: last !== undefined && d ? `closing stock at ${monYear(d.cols[last])}` : "closing stock" }[meas];
  return (
    <FinScreen title="Cost structure" onBack={back}>
      <PickRow picks={[{ l: `${MEAS.find((x) => x.k === meas)?.l} · ${fyOpts.find((o) => o.k === fy)?.l ?? "This FY"}`, aria: "Figure and year", onTap: () => setSheet("year") }, { l: scopeName(line), aria: "Product line", onTap: () => setSheet("scope") }]} />
      <FinFresh url={url} resp={data} updating={updating} error={error} />
      {loading && !data ? (
        <FinSkel n={1} h={280} />
      ) : failed ? (
        <FinState icon={CloudOff} bg="#FBE7E3" c={F.neg} t="Couldn't load the cost structure." s={data?.error || "The finance service didn't answer."} btn={{ l: "Try again", onTap: () => refresh() }} />
      ) : (
        <FinCard
          title="By material"
          icon={PieChart}
          sub={d?.fyLabel ?? ""}
          val={{ v: rm(total), s: meas === "closing" ? measWord : `${measWord} · FY to date` }}
          stack={pos > 0 ? items.map((x) => ({ w: (Math.max(0, x.v) / pos) * 100, c: x.c })) : undefined}
          rows={items.map((x) => ({ key: x.g.group, l: x.g.description || x.g.group, s: `${pctOf(x.v, total)} of total`, v: rm(x.v), rail: x.c, go: true, onTap: () => setTrend(x.g.group) }))}
          empty={items.length ? undefined : "No material cost in this financial year yet."}
          note={line !== "all" ? "Shared materials are split into Sofa and Bedframe by each month's sales, as on the desktop." : undefined}
        />
      )}
      <FinSheet open={!!trendGroup} onClose={() => setTrend(null)} title={`${trendGroup?.description || trendGroup?.group || ""} · trend`} sub="Last 6 months" rows={trendRows} />
      <PickSheet open={sheet === "year"} onClose={() => setSheet(null)} title="What to show" value={{ meas, fy }} groups={() => [{ key: "meas", label: "Figure", opts: MEAS }, { key: "fy", label: "Financial year", opts: fyOpts }]}
        onShow={(v) => { setMeas(v.meas as Meas); setFy(v.fy); }} />
      <PickSheet open={sheet === "scope"} onClose={() => setSheet(null)} title="Which products" groups={() => [{ key: "line", opts: LINES }]} value={{ line }} onShow={(v) => setLine(v.line as Line)} />
    </FinScreen>
  );
}
