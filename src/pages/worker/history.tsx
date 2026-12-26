// ============================================================
// /worker/history — Daily attendance (mobile)
//
// Per-day punch records for one MONTH: working hours, production hours,
// efficiency, clock in/out, OT, late, and the department split. Moved here
// from the bottom of the Pay page (owner 2026-10-05) so it has its own tab
// right after Home.
// ============================================================
import { WorkerSlowLoad } from "@/components/worker/slow-load";
import { useEffect, useState } from "react";
import { useT } from "@/lib/worker-i18n";
import { workerFetch } from "@/layouts/WorkerLayout";
import { asMonthHistory, fmtHours, isStillIn, type MonthHistory } from "./hours-model";

// ---------- helpers ----------
function fmtDay(iso: string): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return iso;
  return d.toLocaleDateString("en-MY", { day: "2-digit", month: "short" });
}
const MONTH_NAMES = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];
function monthLabel(period: string): string {
  const m = /^(\d{4})-(\d{2})$/.exec(period);
  if (!m) return period;
  return `${MONTH_NAMES[Number(m[2]) - 1] ?? m[2]} ${m[1]}`;
}
// The current month in Malaysia time, then the 11 before it, newest first.
function last12Months(): string[] {
  const now = new Date(Date.now() + 8 * 3600000);
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  return Array.from({ length: 12 }, (_, i) => {
    const d = new Date(Date.UTC(y, m - i, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  });
}

// ---------- types ----------
type Translate = (key: string) => string;

// ============================================================
export default function WorkerHistoryPage() {
  const t = useT();
  const [months] = useState(last12Months);
  const [period, setPeriod] = useState(months[0]);
  const [hist, setHist] = useState<MonthHistory | null>(null);
  const [loading, setLoading] = useState(true);
  const [retryKey, setRetryKey] = useState(0);
  const [error, setError] = useState(false);

  /* eslint-disable react-hooks/set-state-in-effect -- loading/error flags reset synchronously when the month changes; setHist lands inside the async callback (same pattern as team.tsx) */
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(false);
    (async () => {
      try {
        const [yy, mm] = period.split("-").map(Number);
        const last = new Date(yy, mm, 0).getDate();
        const res = await workerFetch(
          `/api/worker/history?from=${period}-01&to=${period}-${String(last).padStart(2, "0")}`,
        );
        const j = asMonthHistory(await res.json());
        if (!cancelled) {
          setHist(j);
          setError(!j);
        }
      } catch {
        if (!cancelled) {
          setHist(null);
          setError(true);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [period, retryKey]);
  /* eslint-enable react-hooks/set-state-in-effect */

  return (
    <div className="space-y-4 pt-2">
      <div className="flex items-center justify-between gap-3">
        <h1 className="text-xl font-bold">{t("nav.history")}</h1>
        <select
          aria-label="Month"
          value={period}
          onChange={(e) => setPeriod(e.target.value)}
          className="h-9 shrink-0 rounded-lg border border-[#D8D2CC] bg-white px-3 text-sm font-semibold tabular-nums text-[#1F1D1B]"
        >
          {months.map((p, i) => (
            <option key={p} value={p}>
              {monthLabel(p)}
              {i === 0 ? " · now" : ""}
            </option>
          ))}
        </select>
      </div>

      {loading ? (
        <WorkerSlowLoad loading onRetry={() => setRetryKey((k) => k + 1)} t={t} />
      ) : error ? (
        <div className="pt-8 text-center text-[#9A3A2D]">{t("common.error")}</div>
      ) : hist && hist.daily.length > 0 ? (
        <DailyAttendanceCard hist={hist} t={t} />
      ) : (
        <div className="bg-white rounded-xl p-6 text-center text-sm text-[#8A8680] border border-[#D8D2CC]">
          —
        </div>
      )}
    </div>
  );
}

// Per-day table: Date / Working / Production / Std duration / Eff%. Under it one
// line with why the whole day is OT (Sunday, public holiday), the punch, the OT
// and the lateness — identical facts to the office Working Hours + Attendance views.
function DailyAttendanceCard({ hist, t }: { hist: MonthHistory; t: Translate }) {
  return (
    <div className="bg-white rounded-xl border border-[#D8D2CC] overflow-hidden">
      <div className="bg-[#1F2A3C] px-4 py-2.5">
        <p className="text-[11px] font-bold uppercase tracking-wider text-white">
          {t("pay.dailyAttendance")}
        </p>
      </div>
      <div className="px-4 pb-2">
        <div className="grid grid-cols-[auto_1fr_1fr_1fr_1fr] gap-2 py-2 text-[10px] font-semibold uppercase tracking-wide text-[#8A8680] border-b border-[#E5E0DB]">
          <span>{t("pay.colDate")}</span>
          <span className="text-right">{t("home.colWorkingHrs")}</span>
          <span className="text-right">{t("home.colProductionHrs")}</span>
          <span className="text-right">{t("home.colStdDuration")}</span>
          <span className="text-right">{t("home.efficiencyPct")}</span>
        </div>
        {hist.daily.map((r) => {
          // Same formula as the Home tiles: Standard Production Duration ÷
          // Production Hours (production departments only).
          const prodHrsMins = r.prodDeptMinutes;
          // Helper / 杂工 (owner 2026-11-11): no personal efficiency — "—".
          const eff =
            prodHrsMins > 0 && !hist.isHelper
              ? Math.round((r.productionMinutes / prodHrsMins) * 100)
              : null;
          const effTone =
            eff == null
              ? "text-[#9CA3AF]"
              : eff >= 80
                ? "text-[#2A6B4A]"
                : eff >= 60
                  ? "text-[#9C6F1E]"
                  : "text-[#9A3A2D]";
          const att = hist.attendance.find(
            (a) => a.date === r.date && (a.clockIn || a.clockOut),
          );
          const stillIn = isStillIn(att, r.totalMinutes);
          const facts = [
            r.dayType === "SUNDAY" ? <span key="day" className="font-medium text-[#6B5C32]">{t("history.sunday")}</span> : null,
            r.dayType === "HOLIDAY" ? <span key="day" className="font-medium text-[#6B5C32]">{t("history.publicHoliday")}</span> : null,
            att ? <span key="punch">{att.clockIn ?? "—"} → {att.clockOut ?? "—"}</span> : null,
            r.overtimeMinutes > 0 ? <span key="ot" className="font-medium text-[#3E6570]">OT {fmtHours(r.overtimeMinutes)}h</span> : null,
            att && att.lateMinutes > 0 ? <span key="late" className="font-medium text-[#9A3A2D]">{t("home.lateBy")} {att.lateMinutes}m</span> : null,
          ].filter((x) => x !== null);
          return (
            <div key={r.date} className="py-2.5 border-b border-[#F0ECE9] last:border-b-0">
              <div className="grid grid-cols-[auto_1fr_1fr_1fr_1fr] gap-2 text-sm items-center">
                <span className="font-medium text-[#1F1D1B]">{fmtDay(r.date)}</span>
                <span className="tabular-nums text-right font-semibold">
                  {stillIn ? "—" : fmtHours(r.totalMinutes)}
                </span>
                <span className="tabular-nums text-right font-semibold">
                  {stillIn ? "—" : fmtHours(prodHrsMins)}
                </span>
                <span className="tabular-nums text-right font-semibold text-[#3E6570]">
                  {fmtHours(r.productionMinutes)}
                </span>
                <span className={`tabular-nums text-right font-semibold ${effTone}`}>
                  {eff == null ? "—" : `${eff}%`}
                </span>
              </div>
              {facts.length > 0 && (
                <p className="mt-1 flex flex-wrap gap-x-2 text-xs text-[#8A8680] tabular-nums">{facts}</p>
              )}
              {r.deptHours.length > 0 && (
                <p className="mt-0.5 text-xs text-[#6B5C32] tabular-nums">
                  {r.deptHours
                    .map(
                      (d) =>
                        `${d.name}${
                          d.category
                            ? ` · ${d.category.charAt(0)}${d.category.slice(1).toLowerCase()}`
                            : ""
                        } ${d.hours.toFixed(2)}h`,
                    )
                    .join("  ·  ")}
                </p>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
