// ---------------------------------------------------------------------------
// older-list.ts — the way past a capped list: `q` searches every record on the
// server, `before` reads the next older page. Used by service cases, service
// orders and delivery returns (and `before` alone by stock adjustments).
//
// A request with neither reads what it always read, plus `nextCursor`; only
// then is X-List-Truncated sent (list-cap.ts), for tabs on the last release.
// ---------------------------------------------------------------------------
import type { Context } from "hono";
import { decodeKeysetCursor, keysetPage, keysetResult, type KeysetCursor } from "./keyset";
import { capList } from "./list-cap";

export const OLDER_PAGE = 500;
const NO_TIME = "1970-01-01";

/** created_at with a row that has none sorted last, so a cursor can pass it. */
export const CREATED_AT = `COALESCE(NULLIF(created_at, ''), '${NO_TIME}')`;

export type ListAsk = {
  /** Lower-cased search words; empty when `q` is absent or under 2 characters. */
  words: string[];
  cursor: KeysetCursor | null;
  /** `before` was sent but is not a cursor this server made. */
  badCursor: boolean;
};

export function readListAsk(c: Context): ListAsk {
  const q = (c.req.query("q") ?? "").trim().toLowerCase().slice(0, 80);
  const before = c.req.query("before");
  const cursor = decodeKeysetCursor(before);
  return {
    words: q.length >= 2 ? [...new Set(q.split(/\s+/))].slice(0, 5) : [],
    cursor,
    badCursor: !!before && !cursor,
  };
}

export const BAD_CURSOR = { success: false, error: "Could not read the older records. Refresh the page." } as const;

/** One column of the search. Every test holds exactly one `?`. */
export const likeTest = (column: string): string => `LOWER(${column}) LIKE ? ESCAPE '!'`;

/** Every word must be found in at least one of the tests. */
export function searchSql(words: string[], tests: string[]): { clauses: string[]; binds: string[] } {
  const clauses: string[] = [];
  const binds: string[] = [];
  for (const word of words) {
    const pattern = `%${word.replace(/[!%_]/g, "!$&")}%`;
    clauses.push(`(${tests.join(" OR ")})`);
    for (let i = 0; i < tests.length; i++) binds.push(pattern);
  }
  return { clauses, binds };
}

type Row = { id: string; createdAt?: string | null; created_at?: string | null };

/**
 * The WHERE / ORDER BY of one page. `clauses` are the caller's own conditions
 * (with their binds in `binds`); `cut` turns the rows read into the page.
 */
export function olderPage(ask: ListAsk, clauses: string[], binds: unknown[], timeCol = CREATED_AT) {
  const page = keysetPage(ask.cursor, OLDER_PAGE, { timeCol });
  const all = page.where ? [...clauses, page.where.replace(/^ AND /, "")] : clauses;
  return {
    sql: `${all.length ? `WHERE ${all.join(" AND ")}` : ""}${page.tail}`,
    binds: [...binds, ...page.params],
  };
}

export function cutPage<T extends Row>(
  c: Context,
  ask: ListAsk,
  rows: T[] | null | undefined,
  timeOf: (row: T) => string | null | undefined = (r) => r.createdAt ?? r.created_at,
): { items: T[]; nextCursor: string | null } {
  const all = rows ?? [];
  if (!ask.cursor && ask.words.length === 0) capList(c, all, OLDER_PAGE);
  return keysetResult(all, OLDER_PAGE, (r) => timeOf(r) || NO_TIME);
}

/** `GROUP BY status` rows as the chips read them. */
export function statusCounts(rows: Array<{ status: string; n: number | string }> | null | undefined) {
  const byStatus: Record<string, number> = {};
  let all = 0;
  for (const r of rows ?? []) {
    byStatus[r.status] = Number(r.n) || 0;
    all += Number(r.n) || 0;
  }
  return { all, byStatus };
}

/** Child rows of the records on the page only, at most 500 ids in one IN list. */
export async function rowsForIds<T>(
  db: D1Database,
  sqlFor: (holes: string) => string,
  ids: string[],
): Promise<T[]> {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += OLDER_PAGE) chunks.push(ids.slice(i, i + OLDER_PAGE));
  const out = await Promise.all(
    chunks.map((chunk) => db.prepare(sqlFor(chunk.map(() => "?").join(","))).bind(...chunk).all<T>()),
  );
  return out.flatMap((r) => r.results ?? []);
}
