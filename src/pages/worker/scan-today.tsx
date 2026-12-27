// What this worker finished today, under the scanner: hours, credited time,
// efficiency, and one line per piece. Data: GET /api/worker/history for today.
import { useT } from "@/lib/worker-i18n";
import { deptLabel } from "@/lib/status-labels";
import { deriveWipName } from "@/lib/wip-name";
import { fmtHours } from "./hours-model";
import { fill } from "@/lib/scan/rack-said";
import type { TodaySnapshot } from "./use-today";

const tone = (pct: number) => (pct >= 80 ? "text-[#2A6B4A]" : pct >= 60 ? "text-[#9C6F1E]" : "text-[#9A3A2D]");

export function TodayFigures({ today }: { today: TodaySnapshot }) {
  const t = useT();
  // One line per piece: two pieces of one card are two lines, each with its share.
  const pieces = today.completed.flatMap((c) => {
    const mine = Math.max(1, c.piecesWorked || 1);
    const total = Math.max(mine, c.totalPieces || mine);
    const minutes = Math.round((c.myMinutes ?? c.estMinutes) / mine);
    return Array.from({ length: mine }, (_, i) => ({ ...c, key: `${c.jobCardId}::${i + 1}`, no: i + 1, total, minutes }));
  });
  return (
    <>
      <div className="grid grid-cols-3 gap-2">
        <Kpi
          label={t("home.colWorkingHrs")}
          value={fmtHours(today.totals.totalMinutes ?? today.totals.workedMinutes)}
          sub={(today.totals.overtimeMinutes ?? 0) > 0 ? t("home.inclOt").replace("{h}", fmtHours(today.totals.overtimeMinutes ?? 0)) : undefined}
        />
        {/* The credited minutes: Home calls them Standard Production Duration, and
            "Production Hours" there is the time spent in production departments. */}
        <Kpi label={t("home.colStdDuration")} value={fmtHours(today.totals.effProductionMinutes ?? today.totals.productionMinutes)} />
        <Kpi
          label={t("team.colEfficiency")}
          value={today.totals.isHelper ? "—" : `${today.totals.efficiencyPct}%`}
          color={today.totals.isHelper ? undefined : tone(today.totals.efficiencyPct)}
        />
      </div>
      <div className="overflow-hidden rounded-xl border border-[#D8D2CC] bg-white">
        <p className="bg-[#1B2B44] px-3 py-2 text-sm font-bold leading-relaxed text-white">{fill(t("scan.doneToday"), { n: pieces.length })}</p>
        {pieces.length === 0 ? (
          <p className="px-3 py-4 text-center text-sm leading-relaxed text-[#8A8680]">{t("scan.doneTodayNone")}</p>
        ) : (
          <ul className="divide-y divide-[#F0ECE9] px-3">
            {pieces.map((r) => (
              <li key={r.key} className="flex items-center gap-2 py-2 text-sm">
                <span className="min-w-0 flex-1 break-words">
                  {deriveWipName(r)}
                  {r.total > 1 && <span className="ml-1 text-xs text-[#8A8680]">({r.no}/{r.total})</span>}
                  <span className="block text-xs text-[#8A8680]">{deptLabel(r.departmentCode)}</span>
                </span>
                <span className="shrink-0 font-semibold tabular-nums">{fill(t("scan.minutes"), { n: r.minutes })}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </>
  );
}

function Kpi({ label, value, sub, color = "text-[#1F1D1B]" }: { label: string; value: string; sub?: string; color?: string }) {
  return (
    <div className="rounded-xl border border-[#D8D2CC] bg-white p-3 text-center">
      <p className="text-[10px] font-semibold uppercase tracking-wide text-[#8A8680]">{label}</p>
      <p className={`mt-1 text-2xl font-bold ${color}`}>{value}</p>
      {sub && <p className="text-[11px] tabular-nums text-[#5A5550]">{sub}</p>}
    </div>
  );
}
