// The day's waits as the browsers reported them to Cloudflare Analytics Engine (routes/fe-rum.ts writes them), sorted
// by lib/slow-times.ts into the parts of the working day.
import { DEFAULT_PAY_RULES, resolvePayRulesAsOf } from "../../lib/pay-rules";
import { dayLimitsUtc, slowTimes, type SlowTimes } from "../../lib/slow-times";
import { loadPayRuleVersions } from "./pay-rules-store";

type Rows = { data?: Record<string, unknown>[] };
export type AskMeasurements = (sql: string) => Promise<Rows>;

/** What fe-rum.ts reports as slow (API_SLOW_MS there); the same rows also hold calls that failed fast. */
const SLOW_MS = 3000;

const text = (v: unknown): string => String(v ?? "");
const num = (v: unknown): number => Number(v) || 0;

export async function readSlowTimes(ask: AskMeasurements, db: D1Database, day: string): Promise<SlowTimes> {
  const { from, to } = dayLimitsUtc(day);
  const thatDay = `timestamp >= toDateTime('${from}') AND timestamp < toDateTime('${to}')`;
  const [waits, opens, rules] = await Promise.all([
    ask(`
      SELECT toStartOfInterval(timestamp, INTERVAL '1' MINUTE) AS bucket,
             blob1 AS kind, blob2 AS route, blob3 AS endpoint, blob5 AS who, blob6 AS status, blob7 AS why,
             count() AS n, max(double1) AS worst
      FROM hookka_erp_metrics
      WHERE (blob1 = 'fe_stuck' OR (blob1 = 'fe_api' AND double1 >= ${SLOW_MS})) AND ${thatDay}
      GROUP BY bucket, kind, route, endpoint, who, status, why
      LIMIT 50000`),
    ask(`
      SELECT toStartOfInterval(timestamp, INTERVAL '15' MINUTE) AS bucket, blob2 AS route, count() AS n
      FROM hookka_erp_metrics
      WHERE blob1 = 'fe_perf' AND blob3 = 'nav' AND ${thatDay}
      GROUP BY bucket, route
      LIMIT 50000`),
    // Without the pay rules the day is cut around the usual shift.
    loadPayRuleVersions(db).then((v) => resolvePayRulesAsOf(v, day)).catch(() => DEFAULT_PAY_RULES),
  ]);
  return slowTimes(
    day,
    (waits.data ?? []).map((r) => ({ at: text(r.bucket), blank: r.kind === "fe_stuck", route: text(r.route), who: text(r.who), endpoint: text(r.endpoint), n: num(r.n), worstMs: num(r.worst), lost: r.kind === "fe_api" && text(r.status) === "0" && r.why !== "left", broken: r.why === "broken" })),
    (opens.data ?? []).map((r) => ({ at: text(r.bucket), route: text(r.route), n: num(r.n) })),
    { startMin: rules.shiftStartMin, endMin: rules.shiftEndMin },
  );
}
