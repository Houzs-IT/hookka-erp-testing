// One day's scan times as the phones reported them (routes/fe-rum.ts writes them),
// sorted by lib/scan-times.ts.
import { dayLimitsUtc } from "../../lib/slow-times";
import { SCAN_METRICS, scanRefusals, scanTimes, type ScanTimes } from "../../lib/scan-times";
import type { AskMeasurements } from "./slow-times-read";

export async function readScanTimes(ask: AskMeasurements, day: string): Promise<ScanTimes> {
  const { from, to } = dayLimitsUtc(day);
  const refusedOf = async () => {
    const res = await ask(`
      SELECT blob6 AS code, blob2 AS path, count() AS n
      FROM hookka_erp_metrics
      WHERE blob1 = 'req' AND blob3 LIKE '4%' AND blob2 LIKE '%/scan-complete%'
        AND timestamp >= toDateTime('${from}') AND timestamp < toDateTime('${to}')
      GROUP BY code, path
      LIMIT 5000`);
    return scanRefusals((res.data ?? []).map((r) => ({ code: String(r.code ?? ""), path: String(r.path ?? ""), n: Number(r.n) })));
  };
  const [refused, res] = await Promise.all([refusedOf(), ask(`
      SELECT blob3 AS metric, blob4 AS phone, double1 AS ms
      FROM hookka_erp_metrics
      WHERE blob1 = 'fe_perf' AND blob3 IN (${SCAN_METRICS.map((m) => `'${m}'`).join(", ")})
        AND timestamp >= toDateTime('${from}') AND timestamp < toDateTime('${to}')
      LIMIT 50000`)]);
  const times = scanTimes(day, (res.data ?? []).map((r) => ({ metric: String(r.metric ?? ""), phone: String(r.phone ?? ""), ms: Number(r.ms) })));
  return { ...times, refused };
}
