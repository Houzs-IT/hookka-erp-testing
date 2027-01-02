// ---------------------------------------------------------------------------
// P&L on the phone (owner 2026-12-27: two drop-downs, one card, a ladder).
//  · This page       GET /api/accounting/pl-statement?period=&line= — months, the
//                    desktop's FY quarters and financial years (useFiscalYears).
//                    Net profit on top with six months of bars, then Sales less
//                    costs down to Net profit; a line opens its groups, a group
//                    its accounts, an account its ledger lines (GET /pl-drill).
//  · ?view=months    Months side by side (PlMonths.tsx).
//  · ?view=cost      Cost structure (PlCost.tsx).
// Both views, the levels, the year to date, PDF and Excel sit behind ⋯.
// Figures are never recomputed: rows and totals are the server's
// (report-ladder.ts turns a cost's sign and nothing else).
// ---------------------------------------------------------------------------
import { useState } from "react";
import { useSearchParams } from "react-router-dom";
import { CalendarRange, CloudOff, Columns3, FileSpreadsheet, ListTree, PieChart } from "lucide-react";
import { useTodayMY } from "@/lib/use-today";
import { useCachedJson } from "@/lib/cached-fetch";
import { monthOptions, periodLabel } from "@/lib/finance-reports";
import { plStatementAoa, plStatementNames } from "@/lib/finance-report-exports";
import { fyKey, fyqKey, fyQuarters } from "@/lib/fiscal-year";
import { useFiscalYears } from "@/pages/accounting/use-fiscal-years";
import { monthsBefore, plHeadline } from "./m-finance-lib";
import { FinScreen, FinSkel, FinState } from "./fin-kit";
import { F, monYear } from "./fin-format";
import { PlDrillSheet } from "./fin-statement";
import { FinFresh } from "./fin-fresh";
import { Change, Ladder, MoreSheet, PickRow, PickSheet, ReportHero, SmallNote, type PickGroup } from "./report-kit";
import { levelItems, fileItems, moreAction, useFlips } from "./report-actions";
import { fig, ofSales, plLadder, turn, type LadderNode } from "./report-ladder";
import { actualColumn, BASIS_OPTS, basisQs, LINES, resultLine, scopeName, usePlMonths, type Line, type PurchaseBasis, type StmtResp } from "./pl-data";
import { PlMonths } from "./PlMonths";
import { PlCost } from "./PlCost";
import { ReceiptShiftsCard } from "./PlReceiptShifts";
import { useBack } from "../../lib/use-back";

export function PlScreen() {
  const [qs, setQs] = useSearchParams();
  const view = qs.get("view");
  const [line, setLine] = useState<Line>("all");
  const [basis, setBasis] = useState<PurchaseBasis>("invoice");
  const [period, setPeriod] = useState<string | null>(null);
  const open = (v: string) => setQs({ view: v });
  const shared = { line, setLine, basis, setBasis };
  if (view === "months") return <PlMonths {...shared} openMonth={(ym) => { setPeriod(ym); setQs({}); }} />;
  if (view === "cost") return <PlCost line={line} setLine={setLine} />;
  return <Statement {...shared} picked={period} setPicked={setPeriod} open={open} />;
}

function Statement({ line, setLine, basis, setBasis, picked, setPicked, open }: {
  line: Line; setLine: (l: Line) => void; basis: PurchaseBasis; setBasis: (b: PurchaseBasis) => void;
  picked: string | null; setPicked: (p: string) => void; open: (view: string) => void;
}) {
  const back = useBack("/m/finance");
  const today = useTodayMY();
  const ym = today.slice(0, 7);
  const months = monthOptions(ym, 18);
  const fiscal = useFiscalYears();
  // The desktop's financial years: this one and the one before, their quarters so far.
  const recent = (fiscal?.years ?? []).filter((y) => y.startYm <= ym).slice(-2);
  const quarters = [...recent].reverse().flatMap((y) => fyQuarters(y).filter((q) => q.startYm <= ym).reverse().map((q) => fyqKey(y, q.q)));
  const thisFy = recent.length ? fyKey(recent[recent.length - 1]) : null;
  const lastFy = recent.length > 1 ? fyKey(recent[0]) : null;
  const period = picked ?? months[0];
  const isMonth = months.includes(period);
  const url = `/api/accounting/pl-statement?period=${period}&line=${line}${basisQs(basis)}`;
  // retryStale: the first open after a quiet night is answered with the older snapshot; ask again until the rebuilt one lands.
  const { data, loading, error, updating, refresh } = useCachedJson<StmtResp>(url, undefined, { retryStale: true });
  const d = data?.success ? data.data : undefined;
  const rows = d?.rows ?? [];
  const net = d?.netSalesSen ?? 0;
  const ytdNet = d?.ytdNetSalesSen ?? 0;
  const head = plHeadline(rows, net);
  const label = periodLabel(period, today);
  const running = label.includes("so far");
  // A refresh that failed keeps the figures on screen (FinFresh says so); only a read with no copy at all is an error page.
  const failed = data?.success === false || (!!error && !data);
  const nodes = plLadder(rows, (r) => [r.periodSen, r.ytdSen], (r) => [!!r.estSen, false]);

  // Six bars: the last six months, or the six ending at an older month shown.
  const end = isMonth && !months.slice(0, 6).includes(period) ? period : months[0];
  const m = usePlMonths({ line, basis, end, n: 7, skip: !isMonth });
  const netLine = m.joined ? resultLine(m.joined.nodes, "Net profit") : undefined;
  const monthNet = (k: string): number | null => {
    const j = m.joined ? actualColumn(m.joined.cols, k) : -1;
    return j >= 0 ? netLine?.vals[j] ?? null : null;
  };
  const before = isMonth ? monthsBefore(period, 1) : null;
  const beforeNet = before ? monthNet(before) : null;
  const bars = netLine && isMonth ? [5, 4, 3, 2, 1, 0].map((i) => monthsBefore(end, i)).map((k) => ({
    key: k, l: monYear(k).slice(0, 3), on: k === period,
    // The month on the card shows the card's own figure.
    sen: k === period ? head.net?.sen ?? null : monthNet(k), onTap: k === period ? undefined : () => setPicked(k),
  })) : undefined;

  const [sheet, setSheet] = useState<"period" | "scope" | "more" | null>(null);
  const [drill, setDrill] = useState<{ code: string; label: string } | null>(null);
  const [ytd, setYtd] = useState(false);
  const flips = useFlips(1);

  const kindOf = (p: string) => (months.includes(p) ? "m" : p === thisFy ? "fy" : p === lastFy ? "fyp" : "q");
  const groups = (v: Record<string, string>): PickGroup[] => [
    { key: "kind", opts: [{ k: "m", l: "Month" }, ...(quarters.length ? [{ k: "q", l: "Quarter" }] : []), ...(thisFy ? [{ k: "fy", l: "This FY" }] : []), ...(lastFy ? [{ k: "fyp", l: "Last FY" }] : [])] },
    ...(v.kind === "m" ? [{ key: "month", label: "Month", opts: months.map((k) => ({ k, l: monYear(k) })) }] : []),
    ...(v.kind === "q" ? [{ key: "quarter", label: "Quarter", opts: quarters.map((k) => ({ k, l: periodLabel(k, "") })) }] : []),
    { key: "basis", label: "Material counted", opts: BASIS_OPTS },
  ];
  const show = (v: Record<string, string>) => {
    setPicked(v.kind === "fy" && thisFy ? thisFy : v.kind === "fyp" && lastFy ? lastFy : v.kind === "q" ? v.quarter : v.month);
    setBasis(v.basis as PurchaseBasis);
  };

  const sub = (n: LadderNode, depth: number): string | undefined => {
    const own = (j: number) => (n.turned ? turn(n.vals[j]) : n.vals[j]);
    const pct = depth === 0 && n.label !== "Sales" ? ofSales(own(0), net) : "";
    const year = ytd && n.vals[1] !== null ? `FY to date ${fig(n.vals[1])}${ytdNet > 0 && n.label !== "Sales" ? ` · ${ofSales(own(1), ytdNet)}` : ""}` : "";
    return [pct, year].filter(Boolean).join(" · ") || undefined;
  };

  const warn = d?.materialWarnings;
  const neg = warn?.negatives.length ?? 0;
  const unres = warn?.unresolved.length ?? 0;
  const notes = [
    rows.some((r) => !!r.estSen) ? "Estimate: worked out for the running month; it changes when the month closes." : "",
    neg || unres ? `Stock check: ${neg} material${neg === 1 ? "" : "s"} went below zero${unres ? ` and ${unres} item code${unres === 1 ? "" : "s"} could not be matched` : ""}, so the material cost may be off. The list is on the computer's P&L.` : "",
  ].filter(Boolean);

  const names = plStatementNames({ line, period, fyLabel: d?.fyLabel, received: basis === "received" });
  const more = [
    { l: "Months side by side", s: "Every line, month by month", icon: Columns3, onTap: () => open("months") },
    { l: "Cost structure", s: "Which materials the money went to", icon: PieChart, onTap: () => open("cost") },
    { l: "Financial year to date", s: "Shown small under every line", icon: CalendarRange, on: ytd, onTap: () => setYtd(!ytd) },
    ...levelItems(4, flips.level, flips.setLevel, ListTree),
    ...fileItems(d ? () => ({ file: names.file, sheet: names.title.slice(0, 28), title: names.title, sub: names.sub, aoa: plStatementAoa({ rows, period, net, ytdNet }) }) : null),
  ];

  return (
    <FinScreen title="P&L" onBack={back} actions={[moreAction(() => setSheet("more"))]}>
      <PickRow picks={[{ l: periodLabel(period, ""), aria: "Period", onTap: () => setSheet("period") }, { l: scopeName(line), aria: "Product line", onTap: () => setSheet("scope") }]} />
      <FinFresh url={url} resp={data} updating={updating} error={error} />
      {loading && !data ? (
        <FinSkel n={2} h={170} />
      ) : failed ? (
        <FinState icon={CloudOff} bg="#FBE7E3" c={F.neg} t="Couldn't load the statement." s={data?.error || "The finance service didn't answer."} btn={{ l: "Try again", onTap: () => refresh() }} />
      ) : rows.length === 0 ? (
        <FinState icon={FileSpreadsheet} bg={F.cream} c={F.gold} t="No figures" s={`No figures for ${label}.`} />
      ) : (
        <>
          <ReportHero test="pl-net" k={`Net profit${running ? " · so far" : ""}${basis === "received" ? " · by goods received" : ""}`} sen={head.net?.sen ?? null} bars={bars}
            sub={<>
              {before && beforeNet !== null && head.net ? <><Change sen={head.net.sen - beforeNet} /> against {running ? "the whole of " : ""}{monYear(before).slice(0, 3)} · </> : null}
              {ofSales(head.net?.sen, net) || "No sales"}
              {isMonth && (m.failed || m.olderFailed) ? <> · <button type="button" onClick={m.refresh} style={{ border: "none", background: "none", padding: 0, font: "inherit", color: F.gold, textDecoration: "underline" }}>earlier months could not be read, try again</button></> : null}
            </>} />
          <Ladder test="pl-statement" nodes={nodes} look={{ ...flips, bars: true, sub, onCode: (n) => setDrill({ code: n.code as string, label: n.label }) }} />
          {notes.map((n) => <SmallNote key={n}>{n}</SmallNote>)}
          {basis === "received" ? <ReceiptShiftsCard shifts={d?.receiptShifts ?? []} /> : null}
        </>
      )}
      <PlDrillSheet period={period} account={drill?.code ?? null} label={drill?.label ?? ""} onClose={() => setDrill(null)} />
      <PickSheet open={sheet === "period"} onClose={() => setSheet(null)} title="Which period" groups={groups} onShow={show}
        value={{ kind: kindOf(period), month: isMonth ? period : months[0], quarter: quarters.includes(period) ? period : quarters[0] ?? "", basis }} />
      <PickSheet open={sheet === "scope"} onClose={() => setSheet(null)} title="Which products" groups={() => [{ key: "line", opts: LINES }]} value={{ line }} onShow={(v) => setLine(v.line as Line)} />
      <MoreSheet open={sheet === "more"} onClose={() => setSheet(null)} items={more} />
    </FinScreen>
  );
}
