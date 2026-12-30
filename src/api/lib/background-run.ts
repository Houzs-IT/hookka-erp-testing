// ---------------------------------------------------------------------------
// The five-minute job (POST /api/internal/warm-lists) finishes what a save could
// not: hours of a clock-out, goods of a finished order. A step that failed only
// said so in a log nobody reads. Its last run is kept here, with the time since
// when each step fails, and the health report reads it. In KV, not in kv_config:
// a write there every 5 minutes would throw away the stored dashboard and P&L.
// ---------------------------------------------------------------------------
const KEY = "background-run";

export type BackgroundRun = { at: string; failing: Record<string, string> };

/** What each step does, in words for the health page. */
const STEP: Record<string, string> = {
  punches: "hours of clock-outs",
  finishedGoods: "goods of finished orders",
  fibreWithPacking: "Fibre of packed orders",
  ordersSetBack: "orders set back",
  barcodes: "printed codes",
  overdueCounts: "overdue counts",
  doValueMap: "delivery order values",
  compliance: "Daily Report",
  missedTarget: "missed target",
  revenueSplit: "revenue cards",
  deptCompleted: "department counts",
  workerPages: "worker pages",
};
export const stepWords = (step: string): string => STEP[step] ?? step;

/** "overdueCounts x3", "revenueSplit 2026-12": the step alone. */
const stepOf = (noted: string): string => noted.split(" ")[0]!;

/** A step left for the next run keeps what was known about it. */
export function nextRun(last: BackgroundRun | null, failed: string[], deferred: string[], at: string): BackgroundRun {
  const failing: Record<string, string> = {};
  for (const step of failed.map(stepOf)) failing[step] = last?.failing[step] ?? at;
  for (const step of deferred.map(stepOf)) if (last?.failing[step]) failing[step] = last.failing[step];
  return { at, failing };
}

export async function readRun(kv: KVNamespace): Promise<BackgroundRun | null> {
  const v = await kv.get<Partial<BackgroundRun>>(KEY, "json");
  return v?.at ? { at: v.at, failing: v.failing ?? {} } : null;
}

export async function keepRun(kv: KVNamespace, failed: string[], deferred: string[], at = new Date().toISOString()): Promise<void> {
  await kv.put(KEY, JSON.stringify(nextRun(await readRun(kv).catch(() => null), failed, deferred, at)));
}
