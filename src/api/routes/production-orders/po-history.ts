// "Show older" on the production sheet: the finished orders the open list leaves
// out, newest first, one page at a time.
import { decodeKeysetCursor, keysetPage, keysetResult, type KeysetCursor } from "../../lib/keyset";
import { freshReads } from "../../lib/db-reads";

export const HISTORY_PAGE = 500;

/** One page asked for; `nextCursor` is filled in when the page is read (null = no more). */
export type HistoryPage = { cursor: HistoryCursor | null; limit: number; nextCursor: string | null };
/** `since`: when the first page was read. It travels with the cursor to every later page. */
type HistoryCursor = { after: KeysetCursor; since: string };

// A day, because completedDate is a day and the other two are moments: as text the
// three do not compare. Cancelled orders usually have no completedDate.
const day = (col: string) => `NULLIF(SUBSTR(CAST(${col} AS TEXT), 1, 10), '')`;
export const FINISHED_ON = `COALESCE(${day("completedDate")}, ${day("updated_at")}, ${day("created_at")}, '0000-00-00')`;
const CHANGED_AT = "REPLACE(CAST(updated_at AS TEXT), ' ', 'T')";
// A save that had started but not landed when the first page was read.
const SINCE_MARGIN_MS = 5 * 60_000;

/** The orders the open list (excludeCompleted) does not hold. `cutoff` is that list's own. */
export const historyWhere = (cutoff: string) =>
  ` AND status IN ('COMPLETED','TRANSFERRED','CANCELLED') AND (completedDate IS NULL OR completedDate < '${cutoff}')`;

/** null = the first page, undefined = not a cursor of ours. */
export function parseHistoryCursor(raw: string | undefined): HistoryCursor | null | undefined {
  if (!raw) return null;
  const [key, ms] = raw.split(".");
  const after = decodeKeysetCursor(key);
  return after && /^\d{12,14}$/.test(ms ?? "") ? { after, since: new Date(Number(ms)).toISOString() } : undefined;
}

export const historyLimit = (raw: string | undefined): number =>
  Math.min(HISTORY_PAGE, Math.max(1, Math.floor(Number(raw)) || HISTORY_PAGE));

/** The ids of one page. `where` is the list's own filter with historyWhere in it. */
export async function readHistoryIds(db: D1Database, source: string, where: string, binds: unknown[], page: HistoryPage): Promise<string[]> {
  const fresh = freshReads(db);
  const { cursor } = page;
  const keys = keysetPage(cursor?.after ?? null, page.limit, { timeCol: FINISHED_ON });
  const started = Date.now() - SINCE_MARGIN_MS;
  const [rows, moved] = await Promise.all([
    fresh.prepare(`SELECT id, ${FINISHED_ON} AS finished FROM ${source} WHERE ${where}${keys.where}${keys.tail}`)
      .bind(...binds, ...keys.params)
      .all<{ id: string; finished: string }>(),
    // An undated order that changes gets a newer day and jumps over the cursor, so
    // orders changed since the first page come along again. The page drops doubles.
    cursor
      ? fresh.prepare(`SELECT id FROM ${source} WHERE ${where} AND ${CHANGED_AT} >= ? ORDER BY updated_at DESC, id DESC LIMIT ${HISTORY_PAGE}`)
          .bind(...binds, cursor.since)
          .all<{ id: string }>()
      : null,
  ]);
  const { items, nextCursor } = keysetResult(rows.results ?? [], keys.take, (r) => r.finished);
  page.nextCursor = nextCursor && `${nextCursor}.${cursor ? Date.parse(cursor.since) : started}`;
  return [...new Set([...items, ...(moved?.results ?? [])].map((r) => r.id))];
}
