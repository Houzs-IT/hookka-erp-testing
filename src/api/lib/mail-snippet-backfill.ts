// ---------------------------------------------------------------------------
// mail-snippet-backfill.ts — one-off: mask sign-in links in the stored thread
// previews (email_threads.last_snippet) written before they were masked at
// write time (#1764 follow-up).
//
// Why: the Mail Center thread search matches last_snippet with LIKE, so a raw
// invite / reset token in it could be recovered one character at a time by
// anyone with that mailbox in scope. New snippets are masked when written
// (routes/mail-center.ts); this cleans the rows already there.
//
// What it touches: last_snippet only — a derived preview of the message.
// The message bodies (email_messages) are never changed. Each row is
// updated only if it still holds the value read (a concurrent new message
// wins). Rows are walked by id, 500 at a time.
//
// How it runs: on deploy nothing runs by itself (migrations are applied by
// hand here). The first Mail Center thread list after the deploy, in each
// isolate, checks the kv_config flag; until it says done it runs the pass
// (at most 200 pages a call, saving its cursor there), so the work happens
// once for the whole database and every later call is one indexed key read
// (then nothing, once memoised). A failure keeps the last saved cursor and
// the next list retries from it.
// ---------------------------------------------------------------------------
import { HIDDEN_LINK, maskLoginLinks } from "./mail-outbox-mask";

export const SNIPPET_MASK_FLAG = "mail_snippet_links_masked_v1";
const PAGE = 500;
const MAX_PAGES = 200;

/** A link cut off at the end of a 240-character preview (its token shorter than the mask needs). */
const CUT_LINK_AT_END = /(https?:\/\/[^\s"'<>]*)?\/(invite|reset|reset-password|accept-invite)(\/|\?)[^\s"'<>]*$/i;

export function maskStoredSnippet(s: string): string {
  return maskLoginLinks(s).replace(CUT_LINK_AT_END, HIDDEN_LINK);
}

type Stmt = {
  bind(...a: unknown[]): Stmt;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<{ results?: T[] }>;
  run(): Promise<unknown>;
};
type Db = { prepare(sql: string): Stmt; batch(s: Stmt[]): Promise<unknown> };

let done = false;
/** For tests. */
export function _resetSnippetBackfillMemoForTests(): void {
  done = false;
}

/**
 * The progress lives in kv_config under SNIPPET_MASK_FLAG: {"done":false,
 * "after":"<last id>"} while a pass is under way, {"done":true,...} once it has
 * reached the end. A call that hits the page cap saves its cursor, so the next
 * call carries on from there — the cap can never make it rescan for ever.
 */
export async function maskStoredSnippets(db: Db, maxPages = MAX_PAGES): Promise<{ ran: boolean; scanned: number; masked: number; done: boolean }> {
  if (done) return { ran: false, scanned: 0, masked: 0, done: true };
  const flag = await db.prepare("SELECT value FROM kv_config WHERE key = ?").bind(SNIPPET_MASK_FLAG).first<{ value: string }>();
  let state: { done?: boolean; after?: string; scanned?: number; masked?: number } = {};
  try {
    state = flag ? JSON.parse(flag.value) : {};
  } catch {
    state = { done: true }; // unreadable = written by someone; never loop on it
  }
  if (flag && state.done !== false) {
    done = true;
    return { ran: false, scanned: 0, masked: 0, done: true };
  }
  let after = typeof state.after === "string" ? state.after : "";
  let scanned = 0;
  let masked = 0;
  let finished = false;
  for (let page = 0; page < maxPages; page++) {
    const rows =
      (
        await db
          .prepare(
            `SELECT id, last_snippet AS snippet FROM email_threads
              WHERE id > ? AND (LOWER(last_snippet) LIKE '%/invite%' OR LOWER(last_snippet) LIKE '%/reset%'
                 OR LOWER(last_snippet) LIKE '%/accept-invite%' OR LOWER(last_snippet) LIKE '%token=%')
              ORDER BY id LIMIT ${PAGE}`,
          )
          .bind(after)
          .all<{ id: string; snippet: string | null }>()
      ).results ?? [];
    scanned += rows.length;
    const updates = rows
      .filter((r) => r.snippet && maskStoredSnippet(r.snippet) !== r.snippet)
      .map((r) => db.prepare("UPDATE email_threads SET last_snippet = ? WHERE id = ? AND last_snippet = ?").bind(maskStoredSnippet(r.snippet as string), r.id, r.snippet));
    if (updates.length) await db.batch(updates);
    masked += updates.length;
    if (rows.length) after = rows[rows.length - 1].id;
    if (rows.length < PAGE) {
      finished = true;
      break;
    }
  }
  const total = { scanned: (state.scanned ?? 0) + scanned, masked: (state.masked ?? 0) + masked };
  await db
    .prepare(
      `INSERT INTO kv_config (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .bind(SNIPPET_MASK_FLAG, JSON.stringify({ done: finished, after, ...total }), new Date().toISOString())
    .run();
  if (finished) {
    done = true;
    console.log(`[mail-snippet-backfill] done: masked ${total.masked} of ${total.scanned} candidate thread preview(s)`);
  } else {
    console.log(`[mail-snippet-backfill] page cap reached after id ${after}; the next thread list carries on from there`);
  }
  return { ran: true, scanned, masked, done: finished };
}
