// ---------------------------------------------------------------------------
// Missed daily production target (owner 2026-11-30): when a working day's
// production revenue ends under the Daily production revenue card's dashed
// "average per working day" line, everyone who can see that card gets a modal
// on their next visit, once per user per missed day.
//
// Same figures as the card (DailyProductionRevenueCard / prodRevenueView):
//   day value   = the Upholstery row (Bedframe + Sofa + Other), dept-revenue.ts
//   working day = a day on which any department produced something
//   target      = that month's average per working day, over its working days
//                 up to and including the missed day (the line as it stood at
//                 the end of that day, so the alert's figure never moves later)
// Only the last working day before today is checked: no backfill of older days.
// ---------------------------------------------------------------------------
import type { Env } from "../worker";
import type { DeptRevenueRow } from "./dept-revenue";
import { memoizeSelfApply, runSelfApply } from "./self-apply";

type Db = Env["Variables"]["DB"];

export type MissedTarget = { day: string; totalSen: number; avgSen: number; bedframeSen: number; sofaSen: number; otherSen: number };

/** The last working day before `today`, if its Upholstery value is under its month's average per working day. */
export function missedTargetDay(rows: readonly DeptRevenueRow[], today: string): MissedTarget | null {
  const prod = new Map<string, { total: number; bedframe: number; sofa: number }>();
  const active = new Set<string>();
  for (const r of rows) {
    if (r.date >= today) continue;
    if (r.totalSen > 0) active.add(r.date);
    if (r.deptCode !== "UPHOLSTERY") continue;
    const p = prod.get(r.date) ?? { total: 0, bedframe: 0, sofa: 0 };
    p.total += r.totalSen;
    if (r.category === "BEDFRAME") p.bedframe += r.totalSen;
    if (r.category === "SOFA") p.sofa += r.totalSen;
    prod.set(r.date, p);
  }
  const day = [...active].sort().pop();
  if (!day) return null;
  const month = [...active].filter((d) => d.slice(0, 7) === day.slice(0, 7) && d <= day);
  // Rounded before comparing, so an alert never reads "short by RM 0.00".
  const avg = Math.round(month.reduce((a, d) => a + (prod.get(d)?.total ?? 0), 0) / month.length);
  const p = prod.get(day) ?? { total: 0, bedframe: 0, sofa: 0 };
  if (p.total >= avg) return null;
  return { day, totalSen: p.total, avgSen: avg, bedframeSen: p.bedframe, sofaSen: p.sofa, otherSen: p.total - p.bedframe - p.sofa };
}

/** First day of the month a month before `today`: the last working day's whole month, even after a long holiday. */
export function missedTargetFrom(today: string): string {
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 31);
  return `${d.toISOString().slice(0, 7)}-01`;
}

let _mig: Promise<void> | null = null;
/** One row per (user, missed day) once the user closed the alert. Self-applied: migrations don't run on deploy. */
export function ensureTargetAlertSeenTable(db: Db): Promise<void> {
  return memoizeSelfApply(
    () => _mig,
    (p) => { _mig = p; },
    () =>
      runSelfApply(db, "production_target_alert_seen", [
        `CREATE TABLE IF NOT EXISTS production_target_alert_seen (
           org_id   TEXT NOT NULL,
           user_id  TEXT NOT NULL,
           day      TEXT NOT NULL,
           seen_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
           PRIMARY KEY (org_id, user_id, day)
         )`,
      ]),
  );
}
