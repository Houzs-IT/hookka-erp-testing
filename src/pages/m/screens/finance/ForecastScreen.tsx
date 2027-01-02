// ---------------------------------------------------------------------------
// Forecast P&L on the phone (owner 2026-12-27): one month's forecast as the
// P&L's ladder with the actual figure under each line, every month under names
// that stay, and typing behind "Edit" (the computer's editor, full page).
// GET /api/accounting/pl-monthly?forecast=1, the same months the P&L shows.
// That read is an accounting report: a role with the Forecast page alone keeps
// the full page (FinanceRoute sends it there).
// ---------------------------------------------------------------------------
import { useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { CloudOff, Columns3, ListTree, Pencil, TrendingUp } from "lucide-react";
import { useTodayMY } from "@/lib/use-today";
import { FULL_PAGE_STATE } from "../../lib/phone-screens";
import { FinScreen, FinSkel, FinState } from "./fin-kit";
import { FinFresh } from "./fin-fresh";
import { F, monYear, rm } from "./fin-format";
import { Ladder, MoreSheet, MonthTable, PickRow, PickSheet, ReportHero, ShowButton, SmallNote } from "./report-kit";
import { levelItems, moreAction, useFlips } from "./report-actions";
import { fig, ofSales, pickColumns } from "./report-ladder";
import { actualColumn, resultLine, usePlMonths, ymOfCol } from "./pl-data";
import { useBack } from "../../lib/use-back";

export function ForecastScreen() {
  const back = useBack("/m/finance");
  const back2 = useBack("/m/finance/forecast");
  const navigate = useNavigate();
  const [qs, setQs] = useSearchParams();
  const byMonth = qs.get("view") === "months";
  const ym = useTodayMY().slice(0, 7);
  const m = usePlMonths({ line: "all", basis: "invoice", end: ym, n: 1, forecast: true });
  const flips = useFlips(1);
  const [sheet, setSheet] = useState<"month" | "more" | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const cols = m.joined?.cols ?? [];
  // The months that have a forecast column, newest first.
  const months = cols.map((c, j) => ({ ym: ymOfCol(c), j, f: !!c.forecast && !c.accum })).filter((x) => x.f).sort((a, b) => b.ym.localeCompare(a.ym));
  const at = months.find((x) => x.ym === (picked ?? ym)) ?? months[0];
  const actual = at && at.ym <= ym ? actualColumn(cols, at.ym) : -1;
  const nodes = at && m.joined ? pickColumns(m.joined.nodes, [at.j, actual]) : [];
  const net = resultLine(nodes, "Net profit")?.vals[0] ?? null;
  const sales = nodes.find((n) => n.label === "Sales")?.vals[0] ?? null;
  const edit = () => navigate("/forecast", { state: FULL_PAGE_STATE });

  return (
    <FinScreen title={byMonth ? "Forecast by month" : "Forecast P&L"} onBack={byMonth ? back2 : back} actions={[{ icon: Pencil, aria: "Edit", onTap: edit }, moreAction(() => setSheet("more"))]}>
      {!byMonth && at ? <PickRow picks={[{ l: monYear(at.ym), aria: "Month", onTap: () => setSheet("month") }]} /> : null}
      <FinFresh url={m.url} resp={m.resp} updating={m.updating} error={m.error} />
      {m.loading ? (
        <FinSkel n={2} h={160} />
      ) : m.failed ? (
        <FinState icon={CloudOff} bg="#FBE7E3" c={F.neg} t="Couldn't load the forecast." s={m.message || "The finance service didn't answer."} btn={{ l: "Try again", onTap: m.refresh }} />
      ) : !at ? (
        <FinState icon={TrendingUp} bg={F.cream} c={F.gold} t="No forecast yet" s="Nothing has been forecast for this financial year." btn={{ l: "Edit the forecast", onTap: edit }} />
      ) : byMonth ? (
        <>
          <MonthTable test="fc-months" cols={months.map((x) => ({ key: x.ym, l: monYear(x.ym).slice(0, 3), s: x.ym.slice(0, 4) }))} nodes={pickColumns(m.joined?.nodes ?? [], months.map((x) => x.j))} look={flips}
            onFigure={(_n, j) => () => { setPicked(months[j].ym); setQs({}); }} />
          <SmallNote>Forecast figures, newest month first, in thousands of ringgit. Tap a figure for its month.</SmallNote>
        </>
      ) : (
        <>
          <ReportHero test="fc-net" k={`Forecast net profit · ${monYear(at.ym)}`} sen={net} sub={[ofSales(net, sales), actual >= 0 ? `actual ${at.ym === ym ? "so far " : ""}${rm(resultLine(nodes, "Net profit")?.vals[1])}` : "still ahead"].filter(Boolean).join(" · ")} />
          <Ladder test="fc-ladder" nodes={nodes} look={{ ...flips, bars: true, sub: (n) => (n.vals[1] === null ? undefined : `Actual ${fig(n.vals[1])}`) }} />
          <ShowButton l="Edit" onTap={edit} />
        </>
      )}
      <PickSheet open={sheet === "month"} onClose={() => setSheet(null)} title="Which month" value={{ ym: at?.ym ?? ym }} groups={() => [{ key: "ym", opts: months.map((x) => ({ k: x.ym, l: monYear(x.ym) })) }]} onShow={(v) => setPicked(v.ym)} />
      <MoreSheet open={sheet === "more"} onClose={() => setSheet(null)} items={[
        ...(byMonth ? [] : [{ l: "Months side by side", s: "Every line, month by month", icon: Columns3, onTap: () => setQs({ view: "months" }) }]),
        { l: "Edit", s: "Type the forecast on the full page", icon: Pencil, onTap: edit },
        ...levelItems(4, flips.level, flips.setLevel, ListTree),
      ]} />
    </FinScreen>
  );
}
