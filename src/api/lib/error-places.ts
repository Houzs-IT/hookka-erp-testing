// Where the last day's server errors and screen errors happened, for the problem list of the report to the IT Hub
// (health-hub.ts). The report only carried their number, so nobody could start on them without opening System Health.
import { titleForPath } from "../../lib/route-titles";
import { isOver, maskRoute, OVER_AFTER_HOURS, scrubError, type HubProblem } from "./health-hub";
import type { AskMeasurements } from "./slow-times-read";

const MAX_SERVER = 10;
const MAX_SCREEN = 8;
const text = (v: unknown): string => String(v ?? "").trim();

type Place = { where: string; error: string; n: number; last: string };

/** Paths and messages that differ only by a record's id are one place. */
function places(rows: Record<string, unknown>[], where: (r: Record<string, unknown>) => string, max: number): Place[] {
  const found = new Map<string, Place>();
  for (const r of rows) {
    const p: Place = { where: where(r), error: scrubError(r.msg), n: Number(r.n) || 0, last: text(r.last_at) };
    const key = `${p.where}|${p.error}`;
    const seen = found.get(key);
    if (!seen) found.set(key, p);
    else {
      seen.n += p.n;
      if (p.last > seen.last) seen.last = p.last;
    }
  }
  return [...found.values()].sort((a, b) => b.n - a.n).slice(0, max);
}

/** The measurements keep UTC as "YYYY-MM-DD HH:MM:SS". */
const isoOf = (at: string): string => (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(at) ? `${at.replace(" ", "T")}.000Z` : at);

const problem = (one: string, nowMs: number) => (p: Place): HubProblem => {
  const at = isoOf(p.last);
  const n = `${p.n} ${one}${p.n === 1 ? "" : "s"} in 24 hours`;
  return {
    at,
    what: isOver(at, nowMs) ? `Over: ${n}, none in the last ${OVER_AFTER_HOURS}` : n,
    where: p.where,
    error: p.error || null,
  };
};

export async function readErrorPlaces(ask: AskMeasurements, nowMs = Date.now()): Promise<HubProblem[]> {
  const day = "timestamp > NOW() - INTERVAL '1' DAY";
  const [server, screen] = await Promise.all([
    ask(`
      SELECT blob2 AS route, blob5 AS method, blob6 AS msg, count() AS n, MAX(timestamp) AS last_at
      FROM hookka_erp_metrics
      WHERE blob1 = 'req' AND blob3 LIKE '5%' AND ${day}
      GROUP BY route, method, msg
      ORDER BY n DESC
      LIMIT 200`),
    ask(`
      SELECT blob2 AS route, blob3 AS msg, count() AS n, MAX(timestamp) AS last_at
      FROM hookka_erp_metrics
      WHERE blob1 = 'fe_error' AND ${day}
      GROUP BY route, msg
      ORDER BY n DESC
      LIMIT 200`),
  ]);
  return [
    ...places(server.data ?? [], (r) => `${text(r.method)} ${maskRoute(text(r.route))}`.trim(), MAX_SERVER).map(problem("server error", nowMs)),
    ...places(screen.data ?? [], (r) => `${titleForPath(text(r.route))}, ${maskRoute(text(r.route))}`, MAX_SCREEN).map(problem("screen error", nowMs)),
  ];
}
