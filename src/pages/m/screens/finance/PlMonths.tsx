// ---------------------------------------------------------------------------
// P&L › Months side by side: every line of the Monthly P&L with one column per
// month, newest first, the names staying while the months swipe. Six months or a
// whole financial year up to the month picked; the Forecast beside the Actual
// (Overall only, as on the computer) and the past months' forecasts hidden on
// request sit behind ⋯. A figure opens what it is made of; a profit opens its
// month. GET /api/accounting/pl-monthly through usePlMonths.
// ---------------------------------------------------------------------------
import { useState } from "react";
import { CalendarRange, CloudOff, EyeOff, ListTree, TrendingUp } from "lucide-react";
import { useTodayMY } from "@/lib/use-today";
import { monthOptions } from "@/lib/finance-reports";
import { plMonthlyAoa } from "@/lib/finance-report-exports";
import { monthsBefore } from "./m-finance-lib";
import { FinScreen, FinSheet, FinSkel, FinState } from "./fin-kit";
import { F, monYear, rm } from "./fin-format";
import { FinFresh } from "./fin-fresh";
import { PlDrillSheet } from "./fin-statement";
import { useFinToast } from "./fin-toast";
import { MoreSheet, MonthTable, PickRow, PickSheet, SmallNote, type TableCol } from "./report-kit";
import { fileItems, levelItems, moreAction, useFlips } from "./report-actions";
import { flatLadder, pickColumns, type LadderNode } from "./report-ladder";
import { BASIS_OPTS, LINES, scopeName, usePlMonths, ymOfCol, type Line, type MonthlyCol, type PurchaseBasis } from "./pl-data";
import { ReceiptShiftsCard } from "./PlReceiptShifts";
import { useBack } from "../../lib/use-back";

export function PlMonths({ line, setLine, basis, setBasis, openMonth }: {
  line: Line; setLine: (l: Line) => void; basis: PurchaseBasis; setBasis: (b: PurchaseBasis) => void; openMonth: (ym: string) => void;
}) {
  const back = useBack("/m/finance/pl");
  const thisMonth = useTodayMY().slice(0, 7);
  const ends = monthOptions(thisMonth, 18);
  const [end, setEnd] = useState(ends[0]);
  const [span, setSpan] = useState<"six" | "year">("six");
  // Forecast beside the Actual: off on load, Overall only (desktop MonthlyPlTab).
  const [forecast, setForecast] = useState(false);
  const fcOn = forecast && line === "all";
  const [hidePast, setHidePast] = useState(false);
  const toast = useFinToast();
  const m = usePlMonths({ line, basis, end, n: span === "six" ? 6 : 1, forecast: fcOn });
  const flips = useFlips(1);
  const [sheet, setSheet] = useState<"months" | "scope" | "more" | null>(null);
  const [at, setAt] = useState<{ id: string; key: string } | null>(null);
  const [drill, setDrill] = useState<{ ym: string; code: string; label: string } | null>(null);

  const past = (c: MonthlyCol) => !!c.forecast && !c.accum && ymOfCol(c) < thisMonth;
  const from = monthsBefore(end, 5);
  const all = m.joined?.cols ?? [];
  // Newest month first; a month's Actual before its Forecast; the year to date last.
  const shown = all.map((c, j) => ({ c, j }))
    .filter(({ c }) => (c.accum ? span === "year" && !c.key.startsWith("prev:") : span === "year" || ymOfCol(c) >= from) && !(hidePast && fcOn && past(c)))
    .sort((x, y) => Number(x.c.accum) - Number(y.c.accum) || ymOfCol(y.c).localeCompare(ymOfCol(x.c)) || Number(!!x.c.forecast) - Number(!!y.c.forecast));
  const cols: TableCol[] = shown.map(({ c }) => ({
    key: c.key, l: c.accum ? "Year to date" : monYear(ymOfCol(c)).slice(0, 3), s: c.forecast ? "Forecast" : fcOn ? "Actual" : c.accum ? undefined : ymOfCol(c).slice(0, 4), soft: !!c.forecast,
  }));
  const nodes = pickColumns(m.joined?.nodes ?? [], shown.map((x) => x.j));
  const ymAt = (j: number): string | null => { const c = shown[j]?.c; return c && !c.accum && !c.forecast && !c.future ? ymOfCol(c) : null; };
  const colName = (j: number) => { const c = shown[j]?.c; return !c ? "" : c.accum ? "Year to date" : `${monYear(ymOfCol(c))}${c.forecast ? " forecast" : ""}`; };

  // What a figure opens: an account its ledger lines, a group its lines, a profit its month.
  const tapOf = (n: LadderNode, j: number): (() => void) | undefined => {
    const ym = ymAt(j);
    if (n.kids.length) return () => setAt({ id: n.id, key: cols[j].key });
    if (n.code && ym) return () => { setAt(null); setDrill({ ym, code: n.code as string, label: n.label }); };
    return n.kind === "result" && ym ? () => openMonth(ym) : undefined;
  };
  const atNode = at ? flatLadder(nodes).find((n) => n.id === at.id) : undefined;
  const atJ = at ? cols.findIndex((c) => c.key === at.key) : -1;

  const d = m.data;
  const fileCols = d ? d.columns.map((c, j) => [c, j] as const).filter(([c]) => !(hidePast && fcOn && past(c))) : [];
  const more = [
    { l: "Forecast beside the actual", s: line === "all" ? "Overall only" : "Only for Overall", icon: TrendingUp, on: fcOn, onTap: () => { if (line !== "all") { toast.show("Forecast is for Overall only"); return; } setForecast(!forecast); setHidePast(false); } },
    ...(fcOn ? [{ l: "Hide past forecasts", s: "The actual figures stay", icon: EyeOff, on: hidePast, onTap: () => setHidePast(!hidePast) }] : []),
    ...levelItems(4, flips.level, flips.setLevel, ListTree),
    ...fileItems(d ? () => ({
      file: `monthly-pl-${d.anchor ?? end}-${line}${basis === "received" ? "-received" : ""}`, sheet: "Monthly P&L", title: "Monthly P&L",
      sub: `${d.fyLabel} · ${line}${hidePast && fcOn ? " · past months' forecasts hidden" : ""}${basis === "received" ? " · Purchases by goods received" : ""}`, aoa: plMonthlyAoa(fileCols, d.rows),
    }) : null),
  ];

  return (
    <FinScreen title="P&L by month" onBack={back} actions={[moreAction(() => setSheet("more"))]}>
      <PickRow picks={[
        { l: span === "year" ? d?.fyLabel ?? "Whole year" : end === ends[0] ? "Last 6 months" : `6 months to ${monYear(end)}`, aria: "Months", onTap: () => setSheet("months") },
        { l: scopeName(line), aria: "Product line", onTap: () => setSheet("scope") },
      ]} />
      <FinFresh url={m.url} resp={m.resp} updating={m.updating} error={m.error} />
      {m.loading ? (
        <FinSkel n={1} h={320} />
      ) : m.failed ? (
        <FinState icon={CloudOff} bg="#FBE7E3" c={F.neg} t="Couldn't load the monthly P&L." s={m.message || "The finance service didn't answer."} btn={{ l: "Try again", onTap: m.refresh }} />
      ) : !nodes.length || !cols.length ? (
        <FinState icon={CalendarRange} bg={F.cream} c={F.gold} t="No months to show" s={`No monthly figures up to ${monYear(end)}.`} />
      ) : (
        <>
          {m.olderFailed ? <FinState icon={CloudOff} bg="#FBE7E3" c={F.neg} t="Couldn't load the months before the year end." s="The months that were read are shown." btn={{ l: "Try again", onTap: m.refresh }} /> : null}
          <MonthTable test="pl-months" cols={cols} nodes={nodes} look={flips} onFigure={tapOf} />
          <SmallNote>Newest month first, in thousands of ringgit; swipe for older months. Tap a figure to see its accounts.{flatLadder(nodes).some((n) => n.est?.some(Boolean)) ? " * includes an estimate for the running month." : ""} PDF and Excel are under ⋯.</SmallNote>
          {basis === "received" ? <ReceiptShiftsCard shifts={d?.receiptShifts ?? []} /> : null}
        </>
      )}
      <FinSheet open={!!atNode && atJ >= 0} onClose={() => setAt(null)} title={atNode?.label ?? ""} sub={atJ >= 0 ? colName(atJ) : undefined}
        rows={atNode && atJ >= 0 ? [
          ...atNode.kids.map((k) => ({ key: k.id, l: k.label, v: rm(k.vals[atJ]), vc: (k.vals[atJ] ?? 0) < 0 && !k.turned ? F.neg : undefined, w: k.kind === "note" ? 500 : 600, onTap: tapOf(k, atJ) })),
          { key: "total", l: "Total", v: rm(atNode.vals[atJ]), vc: (atNode.vals[atJ] ?? 0) < 0 && !atNode.turned ? F.neg : undefined, w: 800 },
        ] : null} />
      <PlDrillSheet period={drill?.ym ?? end} account={drill?.code ?? null} label={drill?.label ?? ""} onClose={() => setDrill(null)} />
      <PickSheet open={sheet === "months"} onClose={() => setSheet(null)} title="Which months" value={{ span, end, basis }}
        groups={() => [
          { key: "span", opts: [{ k: "six", l: "6 months" }, { k: "year", l: "Financial year" }] },
          { key: "end", label: "Up to", opts: ends.map((k) => ({ k, l: monYear(k) })) },
          { key: "basis", label: "Material counted", opts: BASIS_OPTS },
        ]}
        onShow={(v) => { setSpan(v.span as "six" | "year"); setEnd(v.end); setBasis(v.basis as PurchaseBasis); }} />
      <PickSheet open={sheet === "scope"} onClose={() => setSheet(null)} title="Which products" groups={() => [{ key: "line", opts: LINES }]} value={{ line }} onShow={(v) => { setLine(v.line as Line); if (v.line !== "all") setHidePast(false); }} />
      <MoreSheet open={sheet === "more"} onClose={() => setSheet(null)} items={more} />
      {toast.node}
    </FinScreen>
  );
}
