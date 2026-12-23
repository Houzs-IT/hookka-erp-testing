// helper-scan.ts — a helper's efficiency over the days they scanned (owner rule 2026-11-18; desktop's `helperScanEff`, employees.tsx ~4066).
// Read from `GET /api/department-performance?view=summary` → data.workers[]: only workers with `workerDayWorkingMinutes > 0` count; the
// figure is the server's own `efficiencyPct`, earned = `workerDayProductionMinutes`. A helper with no scan day is simply absent ("—").
import type { HelperScanMap } from "./efficiency-model";

type PerfWorker = { workerId?: string; efficiencyPct?: number; workerDayWorkingMinutes?: number; workerDayProductionMinutes?: number };

export function helperScanOf(resp: unknown): HelperScanMap | null {
  const workers = (resp as { data?: { workers?: unknown } } | null)?.data?.workers;
  if (!Array.isArray(workers)) return null;
  const m = new Map<string, { pct: number; workingMin: number; earnedMin: number }>();
  for (const w of workers as PerfWorker[]) {
    const working = Number(w.workerDayWorkingMinutes) || 0;
    if (!w.workerId || working <= 0) continue;
    m.set(w.workerId, { pct: Number(w.efficiencyPct) || 0, workingMin: working, earnedMin: Number(w.workerDayProductionMinutes) || 0 });
  }
  return m;
}
