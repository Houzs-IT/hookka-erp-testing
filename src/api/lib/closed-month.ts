// A period that ended before the current month is computed once, stored, and
// read back after (owner 2026-12-25). The running month is never stored.
import { withSnapshot } from "./snapshot";
import { freshReads } from "./db-reads";
import { parseDashPeriod } from "../lib/dash-period";

export const CLOSED_MONTH_TABLE = "closed_month_reports";

// Line tables carry no change timestamp and a few inputs can change without
// one, so no copy is trusted for longer than a day.
const MAX_AGE_MS = 86_400_000;

// Month, quarter or year whose last month is before today's month.
export function isClosedPeriod(period: string, todayYmd: string): boolean {
  const dp = parseDashPeriod(period);
  return dp.kind !== "all" && dp.lastYm < todayYmd.slice(0, 7);
}

async function ensureClosedMonthTable(db: D1Database): Promise<void> {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS closed_month_reports (
         org_id TEXT NOT NULL,
         cache_key TEXT NOT NULL DEFAULT '',
         data TEXT NOT NULL,
         built_from TEXT NOT NULL,
         built_at TEXT NOT NULL DEFAULT '',
         refresh_count INTEGER NOT NULL DEFAULT 0,
         source_rows BIGINT,
         PRIMARY KEY (org_id, cache_key)
       )`,
    )
    .run();
}

// The stored copy is used only while the newest change and the row count of
// `sourceTables` are what they were when it was built, so a backdated edit or a
// delete rebuilds it on the next read, before that read is answered.
export async function closedMonthReport<T extends Record<string, unknown>>(
  db: D1Database,
  orgId: string,
  spec: {
    report: string;
    period: string;
    params: Record<string, string>;
    sourceTables: readonly string[];
    todayYmd: string;
  },
  compute: (db: D1Database) => Promise<T>,
): Promise<T> {
  if (!isClosedPeriod(spec.period, spec.todayYmd)) return compute(db);
  await ensureClosedMonthTable(db);
  const params = new URLSearchParams(spec.params);
  params.sort();
  // Hyperdrive keeps a plain SELECT for 60 s: a copy built from it would be
  // stored as current (bug class C29).
  const fresh = freshReads(db);
  return withSnapshot(
    fresh,
    { tableName: CLOSED_MONTH_TABLE, sourceTables: spec.sourceTables },
    orgId,
    () => compute(fresh),
    `${spec.report}:${spec.period}:${params}`,
    undefined,
    { maxAgeMs: MAX_AGE_MS },
  );
}
