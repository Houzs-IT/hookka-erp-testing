// One day's scan times as the phones reported them (routes/fe-rum.ts writes them),
// sorted by lib/scan-times.ts.
import { dayLimitsUtc } from "../../lib/slow-times";
import { SCAN_METRICS, scanTimes, type ScanTimes } from "../../lib/scan-times";
import type { AskMeasurements } from "./slow-times-read";

export async function readScanTimes(ask: AskMeasurements, day: string): Promise<ScanTimes> {
  const { from, to } = dayLimitsUtc(day);
  const res = await ask(`
      SELECT blob3 AS metric, blob4 AS phone, double1 AS ms
      FROM hookka_erp_metrics
      WHERE blob1 = 'fe_perf' AND blob3 IN (${SCAN_METRICS.map((m) => `'${m}'`).join(", ")})
        AND timestamp >= toDateTime('${from}') AND timestamp < toDateTime('${to}')
      LIMIT 50000`);
  return scanTimes(day, (res.data ?? []).map((r) => ({ metric: String(r.metric ?? ""), phone: String(r.phone ?? ""), ms: Number(r.ms) })));
}
