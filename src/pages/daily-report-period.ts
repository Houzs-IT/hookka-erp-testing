// Which week or month the Weekly / Monthly Report shows (daily-report.tsx).
import { shiftMonth } from "@/pages/dashboards/dashboard-shared-lib";

function shiftYmd(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * One step back or forward from `anchor`, never past `today`; null when there is no
 * later one. Forward stops ON today: from 31 Dec a month later is 31 Jan, and while
 * that was refused as "in the future" January could not be opened until the 31st.
 */
export function stepReportAnchor(edition: "weekly" | "monthly", anchor: string, dir: -1 | 1, today: string): string | null {
  if (edition === "weekly") {
    if (dir > 0 && anchor >= today) return null;
    const next = shiftYmd(anchor, dir * 7);
    return next > today ? today : next;
  }
  const month = shiftMonth(anchor.slice(0, 7), dir);
  const thisMonth = today.slice(0, 7);
  if (dir > 0 && month > thisMonth) return null;
  return month === thisMonth ? today : `${month}-01`;
}
