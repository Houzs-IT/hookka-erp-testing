// ---------------------------------------------------------------------------
// Forecasting › Board Report — /board-report?month=YYYY-MM (owner 2026-11-10:
// "every figure from live ERP data; nobody should have to ask Claude each
// month"). Twelve A4 portrait pages plus the full statements as
// appendices, all from ONE read: GET /api/reports/board (accounting:read),
// which reads the ERP's own report endpoints and arranges their figures
// (src/lib/board-report.ts). Default month = the last closed month.
//
// PDF = the browser's print to PDF: every <BrPage> is exactly one A4 page
// (board-report.css: @page A4, a page break after each), app chrome is
// hidden in print by DashboardLayout, and "Download PDF" calls window.print().
// On a phone (owner 2026-12-27) the same pages read as one page at phone width: the .brp-phone rules in the css, screen
// only. Download PDF puts the A4 sheets back first, so the file is the computer's.
// Page 13 (notes) is no longer rendered (owner review 2026-11-15); notes stay stored in
// kv_config `board_report_notes:<YYYY-MM>` via PUT /api/reports/board/notes.
// ---------------------------------------------------------------------------
import { useTodayMY } from "@/lib/use-today";
import { humanizeError } from "@/lib/humanize-error";
import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { FileDown, RefreshCw } from "lucide-react";
import { FinancePageTitle } from "@/components/finance/page-title";
import { addMonths, lastClosedMonth, longMonth, YM_RE } from "@/lib/board-report";
import { onPhonePage } from "@/lib/phone-page";
import { CoverPage, IncomePage, LabourPage, MaterialsPage, TrendPage, BalancePage, CashFlowPage } from "./pages-finance";
import { CashForecastPage, CustomersPage, NewModelsPage, OperationsPage, OutlookPage } from "./pages-business";
import { Appendices } from "./appendix";
import { keptReport, newestReport, type BoardPayload } from "./renew";
import "./board-report.css";

export default function BoardReportPage() {
  const [params, setParams] = useSearchParams();
  const today = useTodayMY();
  const fallback = lastClosedMonth(today);
  const q = params.get("month") ?? "";
  const month = YM_RE.test(q) && q <= today.slice(0, 7) ? q : fallback;
  // Refresh was pressed for this month, so many times.
  const [refresh, setRefresh] = useState({ month: "", n: 0 });
  const again = () => setRefresh((r) => ({ month, n: r.n + 1 }));
  // The kept report is shown at once; when it is older than ten minutes the newest figures are collected behind it and
  // take its place (owner 2026-12-30: figures stayed old and Refresh did not help).
  const [result, setResult] = useState<{ month: string; data: BoardPayload | null; error: string | null } | null>(null);
  const [renewing, setRenewing] = useState(false);
  const [notRenewed, setNotRenewed] = useState<string | null>(null);
  const current = result?.month === month ? result : null;
  const loading = !current || (renewing && !current.data);
  const data = current?.data ?? null;
  const error = current?.error ?? null;

  // Phone width until the PDF is asked for: the A4 sheets are laid out, their charts measured again, then printed.
  const [phone] = useState(onPhonePage);
  const [printing, setPrinting] = useState(false);
  useEffect(() => {
    if (!printing) return;
    const back = () => setPrinting(false);
    window.addEventListener("afterprint", back);
    // eslint-disable-next-line no-restricted-syntax -- one-shot wait for the charts to draw at A4 size; cleared on unmount
    const t = setTimeout(() => {
      window.print();
      // A browser that never says "afterprint" goes back to the phone page at the next touch.
      window.addEventListener("pointerdown", back, { once: true });
    }, 400);
    return () => {
      clearTimeout(t);
      window.removeEventListener("afterprint", back);
      window.removeEventListener("pointerdown", back);
    };
  }, [printing]);

  // The twelve months up to the running one, newest first.
  const months = useMemo(() => Array.from({ length: 13 }, (_, i) => addMonths(today.slice(0, 7), -i)), [today]);

  useEffect(() => {
    let alive = true;
    const pressed = refresh.month === month;
    (async () => {
      let shown = pressed ? data : null;
      setNotRenewed(null);
      setRenewing(pressed);
      try {
        if (!shown) {
          shown = await keptReport(month);
          if (!alive) return;
          if (shown) setResult({ month, data: shown, error: null });
          if (shown && !shown.old && !pressed) return;
          setRenewing(true);
        }
        const newest = await newestReport(month, shown?.generatedAt ?? null, () => alive);
        if (alive && newest) setResult({ month, data: newest, error: null });
      } catch (e) {
        if (!alive) return;
        if (shown) setNotRenewed(humanizeError(e));
        else setResult({ month, data: null, error: humanizeError(e) });
      } finally {
        if (alive) setRenewing(false);
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the report on the screen is read, not a trigger
  }, [month, refresh]);

  return (
    <div className="brp-root" data-theme="light" data-swipe-tables>
      <div className="print:hidden">
        <FinancePageTitle
          title="Board Report"
          explain="The monthly board report, built from live ERP figures each time it is opened: income statement, labour, materials, trend, balance sheet, cash flow and its forecast, customers, new models, operations and outlook, then the full statements. Download PDF prints it as A4 pages."
          links={[
            { label: "Financial Dashboard", to: "/finance-dashboard" },
            { label: "Forecast P&L", to: "/forecast" },
            { label: "P&L", to: "/accounting?tab=pl" },
          ]}
          actions={
            <div className="brp-toolbar">
              <label htmlFor="brp-month">Month</label>
              <select id="brp-month" value={month} onChange={(e) => setParams({ month: e.target.value }, { replace: true })}>
                {months.map((m) => (
                  <option key={m} value={m}>{longMonth(m)}{m === today.slice(0, 7) ? " (to date)" : m === fallback ? " (last closed)" : ""}</option>
                ))}
              </select>
              <button
                type="button"
                className="brp-btn ghost"
                onClick={again}
                disabled={loading || renewing}
                title="Rebuild from the latest figures"
              >
                <RefreshCw size={14} /> Refresh
              </button>
              <button type="button" className="brp-btn" onClick={() => (phone ? setPrinting(true) : window.print())} disabled={!data || loading || renewing}>
                <FileDown size={14} /> Download PDF
              </button>
            </div>
          }
        />
        {month === today.slice(0, 7) && <p className="brp-banner">This month is still running — every figure is to date, not final.</p>}
        <p className="brp-hint">In the print dialog choose “Save as PDF”, paper A4, margins None, and tick Background graphics.</p>
      </div>
      {loading && (
        <div className="brp-state print:hidden">
          {renewing
            ? `Building the board report for ${longMonth(month)} from live figures… Usually 30–60 seconds; you can leave this page and come back.`
            : `Opening the board report for ${longMonth(month)}…`}
        </div>
      )}
      {!loading && data && (
        <p className="brp-hint print:hidden">
          Built {new Date(data.generatedAt).toLocaleString("en-MY", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}
          {renewing ? " — collecting the newest figures; this page changes by itself when they are ready." : notRenewed ? ` — ${notRenewed}` : ". Press Refresh for the latest figures."}
        </p>
      )}
      {!loading && error && (
        <div className="brp-state error print:hidden">
          <strong>The board report could not be built.</strong> {error}
          <div><button type="button" className="brp-btn" onClick={again}>Try again</button></div>
        </div>
      )}
      {!loading && data && (
        <div className={`brp-pages${phone && !printing ? " brp-phone" : ""}`}>
          <CoverPage r={data} />
          <IncomePage r={data} />
          <LabourPage r={data} />
          <MaterialsPage r={data} />
          <TrendPage r={data} />
          <BalancePage r={data} />
          <CashFlowPage r={data} />
          <CashForecastPage r={data} />
          <CustomersPage r={data} />
          <NewModelsPage r={data} />
          <OperationsPage r={data} />
          <OutlookPage r={data} />
          {/* Owner review 2026-11-15: page 13 (automatic checks + Finance
              notes) is left out of the report entirely. The notes API and
              stored notes are untouched; NotesPage / NotesEditor stay in
              pages-business.tsx should it come back. */}
          <Appendices r={data} />
        </div>
      )}
    </div>
  );
}
