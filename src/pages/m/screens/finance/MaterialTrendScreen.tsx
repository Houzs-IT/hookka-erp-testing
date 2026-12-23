// ---------------------------------------------------------------------------
// Material Trend on the phone (Home Finance v1). The desktop's Cost Structure
// per-material trend, as its own screen: material chips, a measure switch
// (Spend / Purchase / Closing), a line filter, the latest month's value against
// its plan, six months of bars with the planned tick, an "Actual vs planned"
// table and, for All materials, the breakdown. Every figure comes from the same
// /api/accounting/dashboard payload through src/lib/finance-dashboard-calc.ts
// (see fin-mt-lib.ts); a plan is drawn for Spend only, as on the desktop.
// Opened from the Finance menu or from a Cost Structure row (?mat=&meas=&line=).
// ---------------------------------------------------------------------------
import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { CloudOff, Info, Package, PieChart, Table2, TrendingDown, TrendingUp } from "lucide-react";
import { useCachedJson } from "@/lib/cached-fetch";
import { csCategories, type CsLine, type CsMeasure } from "@/lib/finance-dashboard-calc";
import { CS_COLOURS, dashPeriods } from "@/lib/finance-chart-look";
import { dashMonthLabel, monthName, shareWidths } from "./m-finance-lib";
import { FinBanner, FinCard, FinChips, FinScreen, FinSeg, FinSheet, FinSkel, FinState } from "./fin-kit";
import { FinTable } from "./fin-table";
import { F, barGeometry, rm, rmShort } from "./fin-format";
import { FinFresh } from "./fin-fresh";
import type { DashFullRow } from "./DashSections";
import { MT_LINES, MT_MEASURES, mtBreakdown, mtHasPlan, mtSeries, type MtPoint } from "./fin-mt-lib";
import { useBack } from "../../lib/use-back";

type DashResp = { success?: boolean; error?: string; data?: { rows: DashFullRow[] } };
const URL_MONTH = "/api/accounting/dashboard?granularity=month&periods=12";
const p1 = (v: number | null) => (v === null ? "—" : `${v.toFixed(1)}%`);
const isMeas = (v: string | null): v is CsMeasure => v === "spend" || v === "purchase" || v === "closing";
const isLine = (v: string | null): v is CsLine => v === "all" || v === "bedframe" || v === "sofa";

export function MaterialTrendScreen() {
  const finBack = useBack("/m/finance");
  const [q, setQ] = useSearchParams();
  const meas: CsMeasure = isMeas(q.get("meas")) ? (q.get("meas") as CsMeasure) : "spend";
  const line: CsLine = isLine(q.get("line")) ? (q.get("line") as CsLine) : "all";
  const mat = q.get("mat") ?? "";
  const [tab, setTab] = useState<"amt" | "pct">("amt");
  const [sheet, setSheet] = useState<MtPoint | null>(null);
  // The selection lives in the URL (replace, so Back leaves the screen rather than stepping through chips).
  const put = (o: Record<string, string>) => setQ((p) => { const n = new URLSearchParams(p); for (const [k, v] of Object.entries(o)) { if (v) n.set(k, v); else n.delete(k); } return n; }, { replace: true });

  const { data: resp, loading, error, updating, refresh } = useCachedJson<DashResp>(URL_MONTH, undefined, { retryStale: true });
  const rows = resp?.success ? resp.data?.rows ?? [] : [];
  const months = dashPeriods(rows, { span: 12, granularity: "month", explicit: false }).slice(-6);
  const cats = csCategories(months);
  const cat = mat && cats.includes(mat) ? mat : null;
  const failed = !!error || resp?.success === false;
  const series = mtSeries(months, cat, meas, line);
  const cur = series[series.length - 1];
  const curRow = months[months.length - 1];
  const plan = mtHasPlan(meas);
  const colour = cat ? CS_COLOURS[cats.indexOf(cat) % CS_COLOURS.length] : F.gold;
  const measWord = MT_MEASURES.find((m) => m.k === meas)!;
  const lineWord = MT_LINES.find((l) => l.k === line)!;
  const name = cat ?? "All materials";
  const geo = barGeometry(series.map((s) => s.amount), plan ? series.map((s) => s.plan) : null);
  const over = cur && cur.plan !== null ? cur.amount > cur.plan : null;
  const diff = cur && cur.plan !== null ? cur.amount - cur.plan : null;
  const monthKey = (k: string) => dashMonthLabel(k, false);

  return (
    <FinScreen title="Material Trend" onBack={finBack}>
      {loading && !resp ? (
        <FinSkel n={3} h={160} />
      ) : failed ? (
        <FinState icon={CloudOff} bg="#FBE7E3" c={F.neg} t="Couldn't load Material Trend." s={resp?.error || "The finance service didn't answer."} btn={{ l: "Try again", onTap: () => refresh() }} />
      ) : !cur || !curRow || cats.length === 0 ? (
        <FinState icon={Package} bg={F.cream} c={F.gold} t="No material figures yet" s="No month with material cost figures has been recorded." />
      ) : (
        <>
          <FinChips opts={[{ k: "", l: "All materials" }, ...cats.map((c, i) => ({ k: c, l: c, dot: CS_COLOURS[i % CS_COLOURS.length] }))]} cur={cat ?? ""} set={(k) => put({ mat: k })} />
          <FinSeg opts={MT_MEASURES.map((m) => ({ k: m.k, l: m.l }))} cur={meas} set={(k) => put({ meas: k })} aria="Measure" h={40} />
          <FinChips opts={MT_LINES.map((l) => ({ k: l.k, l: l.l }))} cur={line} set={(k) => put({ line: k })} />
          {updating ? <div role="status" aria-live="polite" style={{ fontSize: 11.5, color: F.muted, textAlign: "right", marginTop: -4 }}>Updating…</div> : null}
          <FinFresh url={URL_MONTH} resp={resp} error={error} />
          <FinCard
            test="mt-value"
            title={`${name} · ${measWord.word}`}
            icon={Package}
            sub={`${monthName(curRow)}${line === "all" ? "" : ` · ${lineWord.word}`}`}
            val={{
              v: rm(cur.amount),
              s: plan ? `${p1(cur.pct)} of revenue${cur.planPct !== null ? ` · planned ${p1(cur.planPct)}` : ""}` : `${p1(cur.pct)} of revenue`,
              d: diff === null ? undefined : `${over ? "Over" : "Under"} plan by ${rm(Math.abs(diff))}`,
              dc: over === null ? undefined : over ? F.neg : F.pos,
              di: over === null ? undefined : over ? TrendingUp : TrendingDown,
            }}
            bars={series.map((s, i) => ({
              l: monthKey(s.key),
              sel: i === series.length - 1,
              v: rmShort(s.amount),
              tip: rm(s.amount),
              h: geo[i].h,
              fh: plan ? geo[i].fh : undefined,
              c: i === series.length - 1 ? colour : `color-mix(in srgb, ${colour} 60%, transparent)`,
              aria: `${monthName(months[i])}: ${rm(s.amount)}${s.plan !== null ? `, planned ${rm(s.plan)}` : ""}`,
              onTap: () => setSheet(s),
            }))}
            barLegend={plan}
            barPlanWord="Planned"
            barAxis={{ top: rmShort(Math.max(1, ...series.flatMap((x) => [x.amount, plan ? x.plan ?? 0 : 0]))), mid: rmShort(Math.max(1, ...series.flatMap((x) => [x.amount, plan ? x.plan ?? 0 : 0])) / 2) }}
          />
          {plan ? (
            <FinTable
              icon={Table2}
              title="Actual vs planned"
              sub={`${monthKey(series[0].key)} – ${monthName(curRow)} · tap a month for detail`}
              seg={{ opts: [{ k: "amt", l: "Amounts" }, { k: "pct", l: "% of revenue" }], cur: tab, set: setTab, aria: "Figures shown" }}
              heads={tab === "amt" ? ["Revenue", "Actual", "Planned"] : ["Actual %", "Planned %", "Variance"]}
              rows={[...series].reverse().map((s, ri) => {
                const pd = s.pct !== null && s.planPct !== null ? s.pct - s.planPct : null;
                return {
                  key: s.key,
                  m: monthKey(s.key),
                  cur: ri === 0,
                  aria: `${monthName(months[series.indexOf(s)])} actual vs planned`,
                  cells: tab === "amt"
                    ? [{ t: rmShort(s.revenue) }, { t: rmShort(s.amount) }, { t: s.plan === null ? "—" : rmShort(s.plan), c: F.muted }]
                    : [{ t: p1(s.pct) }, { t: p1(s.planPct), c: F.muted }, { t: pd === null ? "—" : `${pd > 0 ? "+" : "−"}${Math.abs(pd).toFixed(1)}%`, c: pd === null ? F.muted : pd > 0 ? F.neg : F.pos }],
                  onTap: () => setSheet(s),
                };
              })}
              note={`Variance is actual minus planned; positive means more than planned. Amounts in RM${tab === "amt" ? " (k = thousand, M = million)" : ""}, latest month first.`}
            />
          ) : (
            <FinTable
              icon={Table2}
              title="By month"
              sub={`${monthKey(series[0].key)} – ${monthName(curRow)} · tap a month for detail`}
              seg={{ opts: [{ k: "amt", l: "Amounts" }], cur: "amt", set: () => undefined, aria: "Figures shown" }}
              heads={["Revenue", measWord.l, "% of revenue"]}
              rows={[...series].reverse().map((s, ri) => ({
                key: s.key, m: monthKey(s.key), cur: ri === 0, aria: `${monthName(months[series.indexOf(s)])} ${measWord.word}`,
                cells: [{ t: rmShort(s.revenue) }, { t: rmShort(s.amount) }, { t: p1(s.pct) }],
                onTap: () => setSheet(s),
              }))}
              note="No plan exists for this measure; the desktop plans Spend only. Amounts in RM, latest month first."
            />
          )}
          {!cat ? (
            <FinCard
              test="mt-breakdown"
              title={`Breakdown · ${dashMonthLabel(curRow.key, false)}`}
              icon={PieChart}
              sub="Tap a material to see its trend"
              stack={shareWidths(mtBreakdown(curRow, cats, meas, line).map((b) => b.amount)).map((w, i) => ({ w, c: CS_COLOURS[i % CS_COLOURS.length] }))}
              rows={mtBreakdown(curRow, cats, meas, line).map((b, i) => ({
                key: b.cat, l: b.cat, s: cur.amount ? `${((b.amount / cur.amount) * 100).toFixed(1)}% of total` : "—",
                v: rm(b.amount), rail: CS_COLOURS[i % CS_COLOURS.length], go: true, onTap: () => put({ mat: b.cat }),
              }))}
            />
          ) : null}
          {meas === "closing" ? <FinBanner tone="info" icon={Info} t="Closing stock" s="is the month-end stock value, not what was spent." /> : null}
        </>
      )}
      <FinSheet open={!!sheet} onClose={() => setSheet(null)} title={sheet ? `${name} · ${dashMonthLabel(sheet.key, true)}` : ""} sub={`${measWord.word}${line === "all" ? "" : ` · ${lineWord.word}`}`}
        rows={sheet ? [
          { key: "rev", l: "Revenue", v: rm(sheet.revenue) },
          { key: "act", l: "Actual", v: rm(sheet.amount), w: 700 },
          ...(plan ? [
            { key: "plan", l: "Planned", v: rm(sheet.plan) },
            { key: "var", l: "Variance", v: sheet.plan === null ? "—" : `${sheet.amount - sheet.plan > 0 ? "+" : "−"}${rm(Math.abs(sheet.amount - sheet.plan))}`, vc: sheet.plan === null ? undefined : sheet.amount > sheet.plan ? F.neg : F.pos },
          ] : []),
          { key: "pa", l: "Actual % of revenue", v: p1(sheet.pct) },
          ...(plan ? [{ key: "pp", l: "Planned % of revenue", v: p1(sheet.planPct) }] : []),
        ] : null}
        note="Same figures as the desktop Cost Structure card." />
    </FinScreen>
  );
}
