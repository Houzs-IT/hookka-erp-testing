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
import { humanizeError } from "@/lib/humanize-error";
import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { FileDown, RefreshCw } from "lucide-react";
import { FinancePageTitle } from "@/components/finance/page-title";
import { responseErrorMessage } from "@/lib/response-error";
import { addMonths, lastClosedMonth, longMonth, YM_RE, type BoardReport } from "@/lib/board-report";
import { onPhonePage } from "@/lib/phone-page";
import { todayYmdMY } from "@/lib/utils";
import { CoverPage, IncomePage, LabourPage, MaterialsPage, TrendPage, BalancePage, CashFlowPage } from "./pages-finance";
import { CashForecastPage, CustomersPage, NewModelsPage, OperationsPage, OutlookPage } from "./pages-business";
import { Appendices } from "./appendix";
import "./board-report.css";

type Payload = BoardReport & { canEditNotes?: boolean; cached?: boolean };

// While a build runs in the background the page asks again every few seconds
// (owner 2026-11-10: generate, leave, come back and download).
const POLL_MS = 5000;
const POLL_GIVE_UP_MS = 4 * 60_000;

export default function BoardReportPage() {
  const [params, setParams] = useSearchParams();
  const today = todayYmdMY();
  const fallback = lastClosedMonth(today);
  const q = params.get("month") ?? "";
  const month = YM_RE.test(q) && q <= today.slice(0, 7) ? q : fallback;
  const [reloadKey, setReloadKey] = useState(0);
  // A poll after "building" re-reads WITHOUT rebuilding; only Refresh rebuilds.
  const [poll, setPoll] = useState(0);
  const [buildingSince, setBuildingSince] = useState<number | null>(null);
  // The answer for one request (month + reload count); loading = no answer
  // for the request in view yet. A failed load is kept as its reason, never
  // shown as an empty report.
  const reqKey = `${month}#${reloadKey}`;
  const [result, setResult] = useState<{ key: string; data: Payload | null; error: string | null } | null>(null);
  const current = result?.key === reqKey ? result : null;
  const loading = current === null;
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
    let timer: ReturnType<typeof setTimeout> | null = null;
    (async () => {
      try {
        // The first read after Refresh rebuilds; polls only re-read.
        // Polls say so, so the server waits for the running build instead of
        // handing back the previous copy.
        const rebuild = reloadKey > 0 && poll === 0 ? "&rebuild=1" : poll > 0 ? "&poll=1" : "";
        const res = await fetch(`/api/reports/board?month=${reqKey.split("#")[0]}${rebuild}`);
        if (!res.ok) throw new Error(await responseErrorMessage(res, "The board report could not be loaded"));
        const json = (await res.json()) as { success?: boolean; data?: Payload; error?: string; building?: boolean };
        if (json.success && json.building) {
          // Being built in the background — ask again shortly.
          if (!alive) return;
          const since = buildingSince ?? Date.now();
          if (buildingSince == null) setBuildingSince(since);
          if (Date.now() - since > POLL_GIVE_UP_MS) {
            throw new Error("The report is taking unusually long. Press Refresh to try again.");
          }
          // eslint-disable-next-line no-restricted-syntax -- one-shot re-poll, cleared on unmount below
          timer = setTimeout(() => setPoll((n) => n + 1), POLL_MS);
          return;
        }
        if (!json.success || !json.data) throw new Error(json.error || "The board report could not be loaded");
        if (alive) {
          setBuildingSince(null);
          setResult({ key: reqKey, data: json.data, error: null });
        }
      } catch (e) {
        if (alive) {
          setBuildingSince(null);
          setResult({ key: reqKey, data: null, error: humanizeError(e) });
        }
      }
    })();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- buildingSince is read, not a trigger
  }, [reqKey, poll]);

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
                onClick={() => { setPoll(0); setBuildingSince(null); setReloadKey((k) => k + 1); }}
                disabled={loading}
                title="Rebuild from the latest figures"
              >
                <RefreshCw size={14} /> Refresh
              </button>
              <button type="button" className="brp-btn" onClick={() => (phone ? setPrinting(true) : window.print())} disabled={!data || loading}>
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
          Building the board report for {longMonth(month)} from live figures…
          {buildingSince != null
            ? " It is being built in the background — you can leave this page; it will be ready to download when you come back."
            : " Usually 10–30 seconds."}
        </div>
      )}
      {!loading && data && (
        <p className="brp-hint print:hidden">
          Built {new Date(data.generatedAt).toLocaleString("en-MY", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })} — press Refresh for the latest figures.
        </p>
      )}
      {!loading && error && (
        <div className="brp-state error print:hidden">
          <strong>The board report could not be built.</strong> {error}
          <div><button type="button" className="brp-btn" onClick={() => setReloadKey((k) => k + 1)}>Try again</button></div>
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
