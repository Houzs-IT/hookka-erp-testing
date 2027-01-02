// ---------------------------------------------------------------------------
// Stock Summary on the phone (owner 2026-12-27): the month's closing stock, then
// raw materials (opening to the material groups), work in progress and finished
// goods, each with what it started with, what was bought and what was used; then
// the month's cost by product line, and the orders behind work in progress.
// GET /api/accounting/stock-summary, /cost-by-line and /wip-detail — the
// computer page's own reads; a part that could not be read says so.
// ---------------------------------------------------------------------------
import { useState } from "react";
import { Boxes, CloudOff, Hammer, ListTree } from "lucide-react";
import { useTodayMY, useMonthChoice } from "@/lib/use-today";
import { useCachedJson } from "@/lib/cached-fetch";
import { formatDateDMY } from "@/lib/utils";
import { COMPANY } from "@/lib/constants";
import { monthOptions, periodLabel } from "@/lib/finance-reports";
import { stockSummaryExport, stockTotals, type StockSummaryData } from "@/lib/finance-report-exports";
import { FinCard, FinScreen, FinSheet, FinSkel, FinState } from "./fin-kit";
import { FinFresh } from "./fin-fresh";
import { F, monYear, rm } from "./fin-format";
import { Change, Ladder, MoreSheet, PickRow, PickSheet, ReportHero, ShowButton, SmallNote } from "./report-kit";
import { fileItems, levelItems, moreAction, useFlips } from "./report-actions";
import { stockLadder } from "./report-ladder";
import { useBack } from "../../lib/use-back";

type Cost = { materialSen: number; labourSen: number };
type ByLine = { sofa: Cost; bedframe: Cost; unallocated: Cost; totalMaterialSen: number; totalLabourSen: number; salesByLine: { sofa: number; bedframe: number } };
type Wip = {
  asOf: string; basis: "production-orders" | "stock-take" | "none"; asOfDate: string | null; ratio: number | null; lineSen: number; totalSen: number;
  rows: { orderId: string; poNo: string | null; productCode: string | null; productName: string | null; qty: number; completion: number; valueAtPriceSen: number; wipSen: number }[];
};
type Resp<T> = { success?: boolean; error?: string; data?: T };
const PORTION = 50;

export function StockSummaryScreen() {
  const back = useBack("/m/finance");
  const today = useTodayMY();
  const months = monthOptions(today.slice(0, 7), 18);
  const [ym, setYm] = useMonthChoice();
  const url = `/api/accounting/stock-summary?period=${ym}`;
  const { data, loading, error, updating, refresh } = useCachedJson<Resp<StockSummaryData>>(url);
  const line = useCachedJson<Resp<ByLine>>(`/api/accounting/cost-by-line?period=${ym}`);
  const d = data?.success ? data.data ?? null : null;
  const byLine = line.data?.success ? line.data.data ?? null : null;
  const lineFailed = line.data?.success === false || (!!line.error && !line.data);
  const total = stockTotals(d);
  const failed = data?.success === false || (!!error && !data);
  const flips = useFlips(1);
  const [sheet, setSheet] = useState<"month" | "more" | "wip" | null>(null);
  const [many, setMany] = useState(PORTION);
  const wipRead = useCachedJson<Resp<Wip>>(sheet === "wip" ? `/api/accounting/wip-detail?asOf=${ym}` : null);
  const wip = wipRead.data?.success && wipRead.data.data?.asOf === ym ? wipRead.data.data : null;
  const wipFailed = wipRead.data?.success === false || (!!wipRead.error && !wipRead.data);
  const noRatio = wip?.ratio === 0;

  const lad = d ? stockLadder(d, { ...total, purchasesSen: d.totals.purchasesSen, consumptionSen: d.totals.consumptionSen }) : null;
  const lineRow = (key: string, l: string, c: Cost, sales: number | null) => ({ key, l, s: `Labour ${rm(c.labourSen)}${sales === null ? "" : ` · sales ${rm(sales)}`}`, v: rm(c.materialSen), vc: c.materialSen < 0 ? F.neg : F.ink });

  return (
    <FinScreen title="Stock Summary" onBack={back} actions={[moreAction(() => setSheet("more"))]}>
      <PickRow picks={[{ l: monYear(ym), aria: "Month", onTap: () => setSheet("month") }]} />
      <FinFresh url={url} resp={data} updating={updating} error={error} />
      {loading && !data ? (
        <FinSkel n={2} h={150} />
      ) : failed ? (
        <FinState icon={CloudOff} bg="#FBE7E3" c={F.neg} t="Couldn't load the stock summary." s={data?.error || "The finance service didn't answer."} btn={{ l: "Try again", onTap: () => refresh() }} />
      ) : !d || !lad ? (
        <FinState icon={Boxes} bg={F.cream} c={F.gold} t="No figures" s={`No stock figures for ${monYear(ym)}.`} />
      ) : (
        <>
          <ReportHero test="stock-total" k={`Total stock${periodLabel(ym, today).includes("so far") ? " · so far" : ` at the end of ${monYear(ym)}`}`} sen={total.closingSen}
            sub={<><Change sen={total.closingSen - total.openingSen} /> since the start of the month</>} />
          <Ladder test="stock-ladder" nodes={lad.nodes} look={{ ...flips, bars: true, sub: (n) => lad.under[n.id] }} />
          <SmallNote>Start plus bought less used is the closing stock. The Balance Sheet and the P&L show the same closing figure.</SmallNote>
        </>
      )}
      {byLine ? (
        <FinCard title="By product line" icon={Hammer} sub="Material used and labour, by the production order they went into" test="stock-by-line"
          rows={[
            lineRow("sofa", "Sofa (with accessories)", byLine.sofa, byLine.salesByLine.sofa),
            lineRow("bedframe", "Bedframe", byLine.bedframe, byLine.salesByLine.bedframe),
            lineRow("none", "Not tied to an order", byLine.unallocated, null),
            { ...lineRow("total", "Total", { materialSen: byLine.totalMaterialSen, labourSen: byLine.totalLabourSen }, null), w: 800, bg: F.cream },
          ]} />
      ) : lineFailed ? <FinState icon={CloudOff} bg="#FBE7E3" c={F.neg} t="Couldn't load the cost by product line." btn={{ l: "Try again", onTap: () => line.refresh() }} /> : null}
      <FinSheet open={sheet === "wip"} onClose={() => setSheet(null)} title="Work in progress by order"
        sub={wip && wip.basis !== "none" ? `${wip.asOfDate ? `As of ${formatDateDMY(wip.asOfDate)} · ` : ""}${wip.rows.length} order${wip.rows.length === 1 ? "" : "s"}` : monYear(ym)}
        rows={wip && wip.basis !== "none" && wip.rows.length ? [
          ...wip.rows.slice(0, many).map((r) => ({ key: r.orderId, l: r.poNo || r.orderId, s: `${[r.productCode, r.productName].filter(Boolean).join(" · ") || "—"} · ${r.qty} · ${Math.round(r.completion * 100)}% done`, v: rm(noRatio ? r.valueAtPriceSen : r.wipSen) })),
          ...(noRatio ? [] : [{ key: "total", l: "All orders", v: rm(wip.totalSen), w: 800 }]),
        ] : null}
        note={wip?.basis === "stock-take" ? `This month's figure was keyed in at the stock take: ${rm(wip.lineSen)}${noRatio ? "" : `, ${rm(wip.lineSen - wip.totalSen)} apart from the orders`}. The orders are shown to compare${noRatio ? ", at selling price because there is no cost ratio yet" : ""}.` : undefined}>
        {wipFailed ? <><SmallNote>The orders could not be read.</SmallNote><ShowButton l="Try again" onTap={() => wipRead.refresh()} /></> : !wip ? <SmallNote>Loading the orders…</SmallNote> : wip.basis === "none" || !wip.rows.length ? <SmallNote>No production order is in progress.</SmallNote>
          : wip.rows.length > many ? <ShowButton l={`Show ${Math.min(PORTION, wip.rows.length - many)} more of ${wip.rows.length}`} onTap={() => setMany(many + PORTION)} /> : null}
      </FinSheet>
      <PickSheet open={sheet === "month"} onClose={() => setSheet(null)} title="Which month" value={{ ym }} groups={() => [{ key: "ym", opts: months.map((k) => ({ k, l: monYear(k) })) }]} onShow={(v) => { setYm(v.ym); setMany(PORTION); }} />
      <MoreSheet open={sheet === "more"} onClose={() => setSheet((s) => (s === "more" ? null : s))} items={[
        { l: "Work in progress by order", s: "The orders behind the figure", icon: Hammer, onTap: () => setSheet("wip") },
        ...levelItems(2, flips.level, flips.setLevel, ListTree),
        ...fileItems(d ? () => { const { aoa, kinds } = stockSummaryExport(d); return { file: `stock-summary-${ym}`, sheet: "Stock Summary", title: "Stock Summary", sub: periodLabel(ym, today), aoa, moneyFormat: true, pdf: { rowKind: (_r: (string | number)[], i: number) => kinds[i], leftCols: [1], company: COMPANY.HOOKKA.name } }; } : null),
      ]} />
    </FinScreen>
  );
}
