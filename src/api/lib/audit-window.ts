// audit_events.ts is TEXT in more than one shape ("2026-01-05 03:04:05.6+00" from the
// table's default, "2026-01-05T03:04:05.678Z" from older rows), so the exact test is
// `ts::timestamptz`, which no index can answer: it reads the whole table.
const DAY_MS = 86_400_000;
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * A wider test on the text itself, for the index on ts, to stand BESIDE the exact one.
 * Every shape starts with its date, and a time written with an offset is at most a
 * day away from its UTC date, so a day more on both sides leaves no row out.
 */
export function auditTsNear(from: number | string, to?: number | string): { sql: string; binds: string[] } {
  const ms = (v: number | string) => (typeof v === "number" ? v : Date.parse(v));
  const first = day(ms(from) - DAY_MS);
  // "2026-01-06 ..." sorts after "2026-01-06", so the end is the day after the last one.
  return to === undefined
    ? { sql: "ts >= ?", binds: [first] }
    : { sql: "ts >= ? AND ts < ?", binds: [first, day(ms(to) + 2 * DAY_MS)] };
}
