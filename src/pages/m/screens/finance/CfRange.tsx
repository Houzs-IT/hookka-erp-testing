// ---------------------------------------------------------------------------
// Cash Flow › Range (Home Finance v1): six months ending the stepped month, as
// totals, a paired cash in / cash out chart with the net line, and a months-as-rows
// comparison (Cash flow / Balances / Operating) whose rows open that month's
// breakdown. Every figure is the desktop's: net, opening (b/f) and closing (c/f)
// come from the same /cashflow-statement the Month view reads (its month columns),
// cash in / out and the section totals from the dashboard's per-month cash flow
// (/api/accounting/dashboard), the forecast from /cashflow-forecast through
// src/lib/dashboard-forecast.ts — the P&L forecast, the desktop card's default.
// A figure the desktop did not send is shown as "—", never worked out here.
// ---------------------------------------------------------------------------
import { useMemo, useState } from "react";
import { Sigma, Table2, ChartColumnBig } from "lucide-react";
import { useCachedJson } from "@/lib/cached-fetch";
import { cashForecastByBucket, dashCashForecast } from "@/lib/dashboard-forecast";
import type { CfStatementRow } from "@/lib/cashflow-card";
import { cfColumnIndex, cfSectionTotals, monthsBefore } from "./m-finance-lib";
import { FinCard, FinChips, FinSheet } from "./fin-kit";
import { FinTable } from "./fin-table";
import { F, monYear, rm, rmShort } from "./fin-format";
import type { DashFullRow } from "./DashSections";

type Stmt = { columns: { key: string; accum?: boolean }[]; rows: { kind: string; values: (number | null)[] }[] };
type DashResp = { success?: boolean; data?: { rows: DashFullRow[] } };
type FcResp = { success?: boolean; data?: { columns: { key: string }[]; rows: CfStatementRow[] } };
type Set = "flow" | "bal" | "ops";

type Mo = { ym: string; fc: boolean; cin: number | null; cout: number | null; net: number | null; open: number | null; close: number | null; sections: { name: string; value: number }[] };

const mon3 = (ym: string) => monYear(ym).slice(0, 3);

export function CfRange({ end, latest, stmt, forecast, setForecast }: {
  end: string; latest: string; stmt: Stmt | undefined; forecast: boolean; setForecast: (v: boolean) => void;
}) {
  const [set, setSet] = useState<Set>("flow");
  const [sheet, setSheet] = useState<Mo | null>(null);
  const { data: dash } = useCachedJson<DashResp>("/api/accounting/dashboard?granularity=month&periods=12", undefined, { retryStale: true });
  const canFc = end === latest;
  const { data: fcResp } = useCachedJson<FcResp>(forecast && canFc ? "/api/accounting/cashflow-forecast" : null);
  const dashRows = dash?.success ? dash.data?.rows ?? [] : [];
  const fcBy = useMemo(() => (fcResp?.success && fcResp.data ? cashForecastByBucket(dashCashForecast(fcResp.data), "month") : {}), [fcResp]);

  const val = (kind: string, ym: string): number | null => {
    if (!stmt) return null;
    const ci = cfColumnIndex(stmt.columns, ym);
    const r = stmt.rows.find((x) => x.kind === kind);
    return ci >= 0 && r ? r.values[ci] ?? null : null;
  };
  const actual: Mo[] = [0, 1, 2, 3, 4, 5].map((n) => {
    const ym = monthsBefore(end, n);
    const d = dashRows.find((r) => r.key === ym);
    const cf = d?.cashFlow;
    return {
      ym, fc: false,
      cin: cf?.inflow ?? null,
      cout: cf?.outflow == null ? null : Math.abs(cf.outflow),
      net: val("total", ym) ?? cf?.net ?? null,
      open: val("bf", ym), close: val("cf", ym),
      sections: cfSectionTotals(cf?.lines),
    };
  });
  const ahead: Mo[] = forecast && canFc
    ? Object.keys(fcBy).filter((k) => k > end).sort().map((ym) => ({ ym, fc: true, cin: null, cout: null, net: (fcBy[ym].pnl ?? fcBy[ym].docs)?.net ?? null, open: null, close: null, sections: [] }))
    : [];
  const all = [...[...actual].reverse(), ...ahead]; // oldest → newest, forecast last
  // A total over months with no figure at all is "—", never RM 0.00 (that would say the cash flow was nil).
  const sum = (f: (m: Mo) => number | null): number | null => (actual.some((m) => f(m) !== null) ? actual.reduce((s, m) => s + (f(m) ?? 0), 0) : null);
  const tin = sum((m) => m.cin);
  const tout = sum((m) => m.cout);
  const tnet = sum((m) => m.net);
  const closing = actual[0].close;

  const heads = set === "flow" ? ["Cash in", "Cash out", "Net"] : set === "bal" ? ["Opening", "Net", "Closing"] : ["Collections", "Materials", "Labour"];
  const sec = (m: Mo, name: string) => m.sections.find((s) => s.name === name)?.value ?? null;
  const cells = (m: Mo) => {
    const t = (v: number | null, neg = false) => ({ t: v === null ? "—" : rmShort(neg ? -v : v), c: v !== null && (neg ? -v : v) < 0 ? F.neg : F.ink });
    if (set === "flow") return [t(m.cin), t(m.cout, true), t(m.net)];
    if (set === "bal") return [t(m.open), t(m.net), t(m.close)];
    return [t(sec(m, "Revenue collection")), t(sec(m, "Raw materials")), t(sec(m, "Direct labour"))];
  };

  // ---- chart ---------------------------------------------------------------
  const nets = all.map((m) => m.net).filter((v): v is number => v !== null);
  const top = Math.max(1, ...all.flatMap((m) => [m.cin ?? 0, m.cout ?? 0]), ...nets);
  const bot = Math.min(0, ...nets);
  const y = (v: number) => ((top - v) / (top - bot)) * 100;
  const gw = 100 / all.length;
  const px = (i: number) => i * gw + gw / 2;
  const line = (ms: { i: number; m: Mo }[]) => ms.map(({ i, m }) => `${px(i)},${y(m.net as number)}`).join(" ");
  const actPts = all.map((m, i) => ({ i, m })).filter(({ m }) => !m.fc && m.net !== null);
  const fcPts = all.map((m, i) => ({ i, m })).filter(({ m }) => m.fc && m.net !== null);
  const bridge = fcPts.length && actPts.length ? [actPts[actPts.length - 1], ...fcPts] : fcPts;

  return (
    <>
      {canFc ? <FinChips opts={[{ k: "fc", l: "Forecast" }]} cur={null} on={() => forecast} set={() => setForecast(!forecast)} /> : null}
      <FinCard
        title="Six-month totals"
        icon={Sigma}
        sub="Actual months only"
        cols={2}
        tiles={[
          { k: "Cash in", v: tin === null ? "—" : rm(tin), rail: F.pos },
          { k: "Cash out", v: tout === null ? "—" : rm(-tout), c: tout === null ? undefined : F.neg, rail: F.neg },
          { k: "Net cash flow", v: tnet === null ? "—" : rm(tnet), c: tnet !== null && tnet < 0 ? F.neg : F.ink, rail: tnet !== null && tnet < 0 ? F.neg : F.pos },
          { k: "Closing balance", v: rm(closing), s: `at ${mon3(end)}`, rail: F.teal },
        ]}
      />
      <FinCard title="Cash in and out" icon={ChartColumnBig} sub={`${mon3(all[0].ym)} – ${monYear(end)}${ahead.length ? " · with forecast" : ""}`}>
        <div style={{ display: "flex", flexWrap: "wrap", gap: "6px 12px", marginTop: 10, fontSize: 11.5, color: F.body }}>
          <span style={{ display: "flex", alignItems: "center", gap: 5 }}><span style={{ width: 12, height: 8, borderRadius: 2, background: F.pos }} />Cash in</span>
          <span style={{ display: "flex", alignItems: "center", gap: 5 }}><span style={{ width: 12, height: 8, borderRadius: 2, background: F.neg }} />Cash out</span>
          <span style={{ display: "flex", alignItems: "center", gap: 5 }}><span style={{ width: 12, height: 0, borderTop: `2px solid ${F.ink}` }} />Net</span>
          {ahead.length ? <span style={{ display: "flex", alignItems: "center", gap: 5 }}><span style={{ width: 12, height: 0, borderTop: `2px dashed ${F.ink}` }} />Forecast net</span> : null}
        </div>
        <div style={{ marginTop: 10, padding: "10px 8px 8px", borderRadius: 16, background: F.panel, boxShadow: F.panelSh }}>
          <div style={{ position: "relative", height: 150 }}>
            {[0, 50, 100].map((g) => <div key={g} style={{ position: "absolute", left: 0, right: 0, top: `${g}%`, borderTop: `1px ${g === 100 ? "solid" : "dashed"} ${F.line}` }} />)}
            {all.map((m, i) => !m.fc ? (
              <div key={m.ym}>
                {m.cin ? <div style={{ position: "absolute", left: `${i * gw + gw * 0.14}%`, width: `${gw * 0.34}%`, top: `${y(m.cin)}%`, height: `${y(0) - y(m.cin)}%`, borderRadius: "5px 5px 2px 2px", background: F.pos, opacity: m.ym === end ? 1 : 0.7 }} /> : null}
                {m.cout ? <div style={{ position: "absolute", left: `${i * gw + gw * 0.52}%`, width: `${gw * 0.34}%`, top: `${y(m.cout)}%`, height: `${y(0) - y(m.cout)}%`, borderRadius: "5px 5px 2px 2px", background: F.neg, opacity: m.ym === end ? 1 : 0.7 }} /> : null}
              </div>
            ) : null)}
            <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true" style={{ position: "absolute", inset: 0, width: "100%", height: "100%", overflow: "visible" }}>
              {actPts.length > 1 ? <polyline points={line(actPts)} fill="none" stroke="var(--fin-ink)" strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke" /> : null}
              {bridge.length > 1 ? <polyline points={line(bridge)} fill="none" stroke="var(--fin-ink)" strokeWidth="2" strokeDasharray="4 4" vectorEffect="non-scaling-stroke" /> : null}
            </svg>
            {[...actPts, ...fcPts].map(({ i, m }) => <span key={m.ym} style={{ position: "absolute", left: `${px(i)}%`, top: `${y(m.net as number)}%`, width: 9, height: 9, margin: "-4.5px 0 0 -4.5px", borderRadius: "50%", background: m.fc ? F.amber : (m.net as number) < 0 ? F.neg : F.ink, boxShadow: "0 0 0 2px var(--fin-paper)" }} />)}
            {all.map((m, i) => <button key={m.ym} type="button" aria-label={`${monYear(m.ym)} cash flow details`} onClick={() => setSheet(m)} disabled={m.fc} style={{ position: "absolute", top: 0, bottom: 0, left: `${i * gw}%`, width: `${gw}%`, border: "none", background: "transparent", padding: 0, cursor: m.fc ? "default" : "pointer" }} />)}
          </div>
          <div style={{ display: "flex", marginTop: 6 }}>
            {all.map((m) => <span key={m.ym} style={{ flex: 1, minWidth: 0, textAlign: "center", fontSize: 10.5, fontWeight: m.ym === end ? 800 : 600, color: m.fc ? F.amber : m.ym === end ? F.ink : F.muted, whiteSpace: "nowrap" }}>{mon3(m.ym)}{m.fc ? " F" : ""}</span>)}
          </div>
        </div>
      </FinCard>
      <FinTable<Set>
        icon={Table2}
        title="Monthly comparison"
        sub="Tap a month for every line"
        seg={{ opts: [{ k: "flow", l: "Cash flow" }, { k: "bal", l: "Balances" }, { k: "ops", l: "Operating" }], cur: set, set: setSet, aria: "Figures shown" }}
        heads={heads}
        rows={[...all].reverse().map((m) => ({
          key: m.ym, m: `${mon3(m.ym)}${m.fc ? " F" : ""}`, cur: !m.fc && m.ym === end, fc: m.fc,
          aria: `${monYear(m.ym)}${m.fc ? " forecast" : ""} cash flow`,
          cells: m.fc ? (set === "flow" ? [{ t: "—" }, { t: "—" }, { t: m.net === null ? "—" : rmShort(m.net) }] : set === "bal" ? [{ t: "—" }, { t: m.net === null ? "—" : rmShort(m.net) }, { t: "—" }] : [{ t: "—" }, { t: "—" }, { t: "—" }]) : cells(m),
          onTap: m.fc ? undefined : () => setSheet(m),
        }))}
        note={`${ahead.length ? "F = forecast: only the net is forecast. " : forecast ? "" : "Turn on Forecast to add the months the desktop forecast reaches. "}Amounts in RM (k = thousand, M = million). Latest month first.`}
      />
      <FinSheet open={!!sheet} onClose={() => setSheet(null)} title={sheet ? monYear(sheet.ym) : ""} sub="Cash flow by section"
        rows={sheet ? [
          { key: "o", l: "Balance brought forward", v: rm(sheet.open), w: 700 },
          ...sheet.sections.map((s) => ({ key: s.name, l: s.name, v: rm(s.value), vc: s.value < 0 ? F.neg : undefined, w: 500 })),
          { key: "n", l: "Net change", v: rm(sheet.net), vc: (sheet.net ?? 0) < 0 ? F.neg : undefined, w: 800 },
          { key: "c", l: "Balance carried forward", v: rm(sheet.close), w: 800 },
          { key: "i", l: "Cash in", v: rm(sheet.cin) },
          { key: "t", l: "Cash out", v: sheet.cout === null ? "—" : rm(-sheet.cout), vc: F.neg },
        ] : null} />
    </>
  );
}
