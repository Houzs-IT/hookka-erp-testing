// ---------------------------------------------------------------------------
// AiWeeklyReportCard.tsx — "Weekly AI report" in Settings › AI Connector ›
// Activity › Wrong answers (PR F, owner 2026-12-17, design Main.dc.html).
// "Open last report" shows the newest report built every Monday 09:00. A Super
// Admin gets the full text; everyone else gets the counts-only text, with no
// names and no one's question (server side, /api/mcp-admin/me/weekly-report).
// ---------------------------------------------------------------------------
import { serverWords } from "../../lib/humanize-error";
import { useState } from "react";

type Report = { weekStart: string; createdAt: string; full: boolean; text: string } | null;

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6B5C32] focus-visible:ring-offset-1";

export function AiWeeklyReportCard() {
  const [open, setOpen] = useState(false);
  const [report, setReport] = useState<Report | undefined>(undefined);
  const [error, setError] = useState("");

  const toggle = async () => {
    if (open) return setOpen(false);
    setOpen(true);
    if (report !== undefined) return;
    try {
      const r = await fetch("/api/mcp-admin/me/weekly-report", { credentials: "include" });
      const j = (await r.json().catch(() => null)) as { success?: boolean; data?: { report: Report }; error?: string } | null;
      if (!r.ok || !j?.success) throw new Error(serverWords(j?.error, r.status));
      setReport(j.data?.report ?? null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <section className="rounded-xl border border-[#E2DDD8] bg-white px-5 py-4 shadow-sm" data-testid="ai-weekly-report">
      <div className="flex flex-wrap items-center gap-4">
        <div className="min-w-0 flex-1 basis-[320px]">
          <div className="font-bold">Weekly AI report</div>
          <div className="text-[13px] text-[#5A5550]">Every Monday 09:00: questions asked, wrong answers, fixes, test score.</div>
        </div>
        <button type="button" className={`text-sm font-semibold text-[#6B5C32] underline-offset-2 hover:underline ${FOCUS}`} aria-expanded={open} onClick={() => void toggle()}>
          {open ? "Hide report" : "Open last report →"}
        </button>
      </div>
      {open && (
        <div className="mt-3 border-t border-[#EFEBE2] pt-3">
          {error && <p className="text-sm text-[#B42318]">{error}</p>}
          {!error && report === undefined && <p className="text-sm text-[#6B6B66]">Loading…</p>}
          {!error && report === null && <p className="text-sm text-[#6B6B66]">No report yet. The first one is made next Monday at 09:00.</p>}
          {report && (
            <>
              <pre className="whitespace-pre-wrap break-words font-sans text-sm leading-6 text-[#1F1D1A]">
                {report.text}
              </pre>
              <p className="mt-2 text-xs text-[#5A5550]">
                Made {new Date(report.createdAt).toLocaleString("en-MY", { timeZone: "Asia/Kuala_Lumpur", dateStyle: "medium", timeStyle: "short" })}
                {report.full ? "" : " · counts only; the details are for Super Admin"}
              </p>
            </>
          )}
        </div>
      )}
    </section>
  );
}
