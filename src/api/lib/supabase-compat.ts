// ---------------------------------------------------------------------------
// [LEGACY-NAMED COMPONENT, but actively load-bearing.]
// D1 → Supabase Postgres compatibility adapter.
//
// The "D1" in the name reflects the *interface shape* this exposes
// (Cloudflare's `D1Database` API surface), not the destination — every
// query routed through here lands in Postgres. The real D1 binding was
// retired 2026-04-27 (commit 7059259). This adapter is the bridge that
// lets ~60 route files keep their existing `c.var.DB.prepare(...)` calls
// unchanged while talking to Supabase under the hood.
//
// Wraps a postgres.js client and exposes a *subset* of the Cloudflare D1
// `D1Database` interface — just enough that existing routes written against
// `env.DB.prepare(...)` keep working unchanged.
//
// Responsibilities:
//   1. Translate `?` placeholders to Postgres `$1`, `$2`, ... positional
//      parameters (outside string literals / comments).
//   2. Rewrite camelCase identifiers to their snake_case Postgres names
//      using the rename map emitted by scripts/d1-to-postgres.mjs.
//   3. Swap SQLite-only syntax (INSERT OR IGNORE, strftime, datetime('now'))
//      to Postgres equivalents.
//   4. Return result shapes matching D1Database: { results, success, meta }.
//
// NOT supported:
//   * INSERT OR REPLACE — must be rewritten to explicit
//     `INSERT INTO ... ON CONFLICT (cols) DO UPDATE SET ...` in the route.
//   * exec() / dump() / D1 admin APIs — these routes don't use them.
// ---------------------------------------------------------------------------
import type { Sql, TransactionSql } from 'postgres'
import renameMapJson from './column-rename-map.json' with { type: 'json' }

const renameMap = renameMapJson as Record<string, string>

// --- SQL transform ---------------------------------------------------------

/**
 * Walk the SQL string, preserving comments and string literals, and:
 *   * replace each bare `?` with `$N` (N = 1-based position of `?`)
 *   * rewrite each mixed-case identifier to snake_case (via renameMap)
 *
 * Returns the translated SQL.  Assumes dialect-level rewrites (INSERT OR
 * IGNORE, strftime, datetime('now')) have already been applied.
 */
function transformBody(sql: string): string {
  let out = ''
  let i = 0
  let paramIdx = 0
  const n = sql.length
  while (i < n) {
    const c = sql[i]
    const next = sql[i + 1]

    // Line comment
    if (c === '-' && next === '-') {
      const end = sql.indexOf('\n', i)
      out += sql.slice(i, end === -1 ? n : end)
      i = end === -1 ? n : end
      continue
    }
    // Block comment
    if (c === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2)
      out += sql.slice(i, end === -1 ? n : end + 2)
      i = end === -1 ? n : end + 2
      continue
    }
    // Single-quoted string
    if (c === "'") {
      out += c
      i++
      let closed = false
      while (i < n) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          out += "''"
          i += 2
          continue
        }
        out += sql[i]
        if (sql[i] === "'") {
          i++
          closed = true
          break
        }
        i++
      }
      // Unterminated string literals would let the rest of the SQL run
      // through the identifier rewriter with quoting disabled — a silent
      // footgun if a future caller interpolates user input into the raw
      // SQL template.  Fail loud.
      if (!closed) {
        throw new Error(
          "translateSql: unterminated string literal in SQL — refuse to rewrite identifiers past it",
        )
      }
      continue
    }
    // Already double-quoted identifier — pass through verbatim
    if (c === '"') {
      const end = sql.indexOf('"', i + 1)
      out += sql.slice(i, end === -1 ? n : end + 1)
      i = end === -1 ? n : end + 1
      continue
    }
    // Question mark placeholder → $N
    if (c === '?') {
      paramIdx++
      out += '$' + paramIdx
      i++
      continue
    }
    // Bare identifier
    if (/[a-zA-Z_]/.test(c)) {
      let j = i
      while (j < n && /[a-zA-Z0-9_]/.test(sql[j])) j++
      const word = sql.slice(i, j)
      const renamed = renameMap[word]
      out += renamed ?? word
      i = j
      continue
    }
    out += c
    i++
  }
  return out
}

/**
 * Dialect-level rewrites applied before identifier / placeholder walking.
 * Regex-safe because we only match known SQLite constructs that cannot appear
 * as substrings of valid Postgres syntax.
 */
function swapDialect(sql: string): string {
  let out = sql
  // INSERT OR IGNORE INTO … ; → INSERT INTO … ON CONFLICT DO NOTHING;
  out = out.replace(
    /\bINSERT\s+OR\s+IGNORE\s+INTO\b([\s\S]*?);/gi,
    'INSERT INTO$1 ON CONFLICT DO NOTHING;',
  )
  // Some route queries don't end with ';' when passed to prepare().  Handle
  // INSERT OR IGNORE without trailing ; by appending ON CONFLICT DO NOTHING
  // at end of string.
  if (/\bINSERT\s+OR\s+IGNORE\s+INTO\b/i.test(out)) {
    out = out.replace(/\bINSERT\s+OR\s+IGNORE\s+INTO\b/gi, 'INSERT INTO')
    if (!/\bON\s+CONFLICT\b/i.test(out)) out += ' ON CONFLICT DO NOTHING'
  }
  // datetime('now') → NOW()
  out = out.replace(/\bdatetime\(\s*'now'\s*\)/gi, 'NOW()')
  // strftime('%Y-%m-%dT%H:%M:%fZ','now') → iso-ms UTC
  out = out.replace(
    /strftime\s*\(\s*'%Y-%m-%dT%H:%M:%fZ'\s*,\s*'now'\s*\)/gi,
    `to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
  )
  // strftime('%Y-%m-%dT%H:%M:%SZ','now') → iso-s UTC
  out = out.replace(
    /strftime\s*\(\s*'%Y-%m-%dT%H:%M:%SZ'\s*,\s*'now'\s*\)/gi,
    `to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`,
  )
  // IFNULL(x, y) → COALESCE(x, y).  Postgres has COALESCE only — IFNULL
  // would fail with "function ifnull does not exist".  Whole-word boundary
  // match avoids touching column names that happen to contain "ifnull".
  out = out.replace(/\bIFNULL\s*\(/gi, 'COALESCE(')
  // INSERT OR REPLACE is intentionally NOT rewritten — the Postgres equivalent
  // requires knowing the conflict target, which differs per table.  Routes
  // using it must be rewritten by hand to explicit ON CONFLICT … DO UPDATE.
  return out
}

/** Full pipeline: dialect swaps → token-aware identifier & placeholder rewrite. */
export function translateSql(rawSql: string): string {
  return transformBody(swapDialect(rawSql))
}

// --- D1-shaped adapter -----------------------------------------------------

type D1Meta = {
  changes: number
  last_row_id: number
  duration: number
  rows_read: number
  rows_written: number
  size_after: number
}

const emptyMeta: D1Meta = {
  changes: 0,
  last_row_id: 0,
  duration: 0,
  rows_read: 0,
  rows_written: 0,
  size_after: 0,
}

// ---------------------------------------------------------------------------
// Transient connection-ESTABLISHMENT retry.
//
// On Cloudflare Workers a fresh postgres client is created per request; under
// Supabase Supavisor pooler contention the FIRST statement of a request can
// fail with "Timed out while creating a new server connection" — a hard 500
// the operator sees as "login can't load / lists blank" on weak-wifi days
// (the network just amplifies an already server-side problem — see
// docs/HANDOFF-ERP-PERFORMANCE.md).
//
// That error fires BEFORE any SQL bytes reach the server, so retrying once is
// side-effect-free even for an INSERT/UPDATE. We match ONLY the
// connection-CREATE signatures (message + postgres.js err.code) — a real query
// error or a mid-statement "connection terminated" is NOT matched, so a
// half-applied write can never be silently re-run. This is the SAFE lever the
// 2026-06-04 connect_timeout revert pointed to: a retry, never a tight global
// timeout that fast-fails slow-but-working heavy lists.
// 2026-08-02: pool EXHAUSTION added. Supavisor answers a connect attempt with
// "remaining connection slots are reserved" / "sorry, too many clients already"
// when every slot is taken — that is the same failure as a connect timeout
// (refused BEFORE any SQL bytes are sent), so retrying is equally safe.
//
// Deliberately NOT added, though Houzs-ERP's set includes them: "connection
// terminated", "socket hang up", "fetch failed", bare ETIMEDOUT. Those can fire
// MID-statement, and retrying an INSERT that may already have applied is how
// you get a silent double-write. The narrow matcher is the correct call and
// stays narrow.
// 2026-11-10 (review pass 2, H3 B8; sister Conts#610 / Houzs#5402 B1.7):
// Supavisor in SESSION mode answers a full pool with "max clients reached in
// session mode" (code EMAXCONNSESSION) — also refused before any SQL is sent,
// so it is retried like the others. Whether Hyperdrive ever surfaces that
// exact message is UNVERIFIED; matching it costs nothing if it never does.
const CONN_CREATE_RE =
  /creating a new server connection|connect[_ ]?timeout|connection timed out|remaining connection slots|too many clients|too many connections|max clients reached|EMAXCONNSESSION/i

function isConnCreateError(e: unknown): boolean {
  const code = (e as { code?: string } | null)?.code ?? ''
  if (code === 'CONNECT_TIMEOUT') return true
  // 53300 = too_many_connections, 53400 = configuration_limit_exceeded.
  if (code === '53300' || code === '53400') return true
  if (code === 'EMAXCONNSESSION') return true
  const msg = e instanceof Error ? e.message : String(e)
  return CONN_CREATE_RE.test(msg)
}

/**
 * Is this error the DATABASE being briefly unreachable, rather than a bug?
 *
 * Broader than isConnCreateError on purpose: this one only decides what STATUS
 * CODE to answer with, never whether to re-run a statement, so a mid-statement
 * drop belongs here even though it must never be retried.
 *
 * A 503 tells the caller (and any uptime monitor) "try again"; a 500 says
 * "this request is broken". Answering 500 for a cold Hyperdrive pool is what
 * made every such blip look like an application bug.
 */
export function isTransientDbError(e: unknown): boolean {
  if (isConnCreateError(e)) return true
  const code = (e as { code?: string } | null)?.code ?? ''
  if ([
    'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', '57P01', '57P03', '08006', '08003',
    // The postgres driver's own names; its message is "write CONNECTION_CLOSED <host>".
    'CONNECTION_CLOSED', 'CONNECTION_DESTROYED', 'CONNECTION_ENDED',
    // Hyperdrive's own failures: "Failed to acquire a connection from the pool", "Timed out while waiting
    // for an open slot in the pool" (developers.cloudflare.com/hyperdrive/observability/troubleshooting).
    '58000',
  ].includes(code)) {
    return true
  }
  const msg = e instanceof Error ? e.message : String(e)
  return /connection terminated|socket hang up|connection closed|server closed the connection|terminating connection|the database system is (starting up|shutting down)|open slot in the pool|(acquire a|check out) connection from the pool|server connection attempt failed|fetch failed|network connection lost/i.test(
    msg,
  )
}

/** The database gave no answer (busy, away, or it cut the question off): nothing is known about what was asked. */
export function isNoAnswer(e: unknown): boolean {
  return isTransientDbError(e) || (e as { code?: string } | null)?.code === '57014'
}

/**
 * One question that writes nothing, so asking it twice is harmless. In any doubt false: the word
 * of a write anywhere (a WITH … INSERT, FOR UPDATE), a sequence, a lock, or a second statement.
 */
export function onlyReads(pgSql: string): boolean {
  const bare = pgSql.replace(/'(?:[^']|'')*'/g, "''").replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, ' ').trim().replace(/;$/, '')
  return /^(?:SELECT|WITH)\b/i.test(bare)
    && !/;|\$\$|\b(?:INSERT|UPDATE|DELETE|MERGE|TRUNCATE|CREATE|ALTER|DROP|INTO|CALL|DO|LOCK|NOTIFY)\b|\b(?:nextval|setval|set_config|pg_\w*(?:lock|notify|terminate|cancel)\w*)\b/i.test(bare)
}

/** After this long the wait itself is the trouble: asking again would only add to it. */
const READ_AGAIN_WITHIN_MS = 5_000

async function withConnRetry<T>(fn: () => Promise<T>, pgSql = ''): Promise<T> {
  const t0 = Date.now()
  try {
    return await fn()
  } catch (e) {
    // The connection broke on the way: a read is asked once more, a write never (it may have been done).
    const again = isConnCreateError(e) || (isTransientDbError(e) && Date.now() - t0 < READ_AGAIN_WITHIN_MS && onlyReads(pgSql))
    if (!again) throw e
    // Short backoff, then ONE retry — the pooler usually has a warm slot by
    // the second attempt. If it fails again the error propagates as before.
    // eslint-disable-next-line no-restricted-syntax -- backend Worker module, not React; a one-shot backoff delay
    await new Promise((r) => setTimeout(r, 200))
    return await fn()
  }
}

// Keep in step with ADD_COLUMN in self-apply.ts (the wider rule, on pre-translation SQL).
const ADD_COLUMN_IF_MISSING =
  /^\s*ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(\w+)\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+(\w+)\s([\s\S]*)$/i

/** [table, column] when `pgSql` is ONE `ADD COLUMN IF NOT EXISTS` and nothing else; null when in any doubt. */
function singleAddColumn(pgSql: string): [string, string] | null {
  const m = ADD_COLUMN_IF_MISSING.exec(pgSql)
  if (!m) return null
  const tail = m[3].replace(/;\s*$/, '')
  // A second statement, or syntax that could hide a quote from the strip below.
  if (/;|[$\\]|--|\/\*/.test(tail)) return null
  const bare = tail.replace(/'(?:[^']|'')*'/g, '').replace(/\([^()]*\)/g, '')
  // A comma left over is a second action; a quote or bracket left over was not understood.
  if (/[,'"()]/.test(bare)) return null
  return [m[1].toLowerCase(), m[2].toLowerCase()]
}

const CREATE_INDEX_IF_MISSING = /^\s*CREATE\s+(?:UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+"?(\w+)"?\s+ON\s([^;]*);?\s*$/i
const DROP_CONSTRAINT_IF_THERE =
  /^\s*ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?"?(\w+)"?\s+DROP\s+CONSTRAINT\s+IF\s+EXISTS\s+"?(\w+)"?\s*;?\s*$/i

/**
 * BUG-2026-12-24-861, BUG-2026-12-27-173843: Postgres takes ACCESS EXCLUSIVE for
 * every ALTER TABLE and a SHARE lock for every CREATE INDEX, also when nothing
 * changes, and every query on the table then queues behind it. True only when the
 * catalog PROVES that nothing would change; a failed catalog read sends the
 * statement as before. Not cached: another isolate may change the table, and one
 * catalog look is cheaper than the lock it replaces.
 */
async function changesNothing(sql: Sql, pgSql: string): Promise<boolean> {
  const proven = async (query: string, args: string[], when: (rows: number) => boolean): Promise<boolean> => {
    try {
      return when((await sql.unsafe(query, args)).length)
    } catch {
      return false
    }
  }
  const column = singleAddColumn(pgSql)
  if (column) {
    return proven(
      'SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2',
      column,
      (n) => n > 0,
    )
  }
  const index = CREATE_INDEX_IF_MISSING.exec(pgSql)
  if (index) {
    return proven('SELECT 1 FROM pg_indexes WHERE schemaname = current_schema() AND indexname = $1', [index[1].toLowerCase()], (n) => n > 0)
  }
  const constraint = DROP_CONSTRAINT_IF_THERE.exec(pgSql)
  if (constraint) {
    // The table must be there: without it Postgres says so, and callers rely on that.
    return proven(
      `SELECT 1 FROM pg_class t WHERE t.relnamespace = current_schema()::regnamespace AND t.relname = $1 AND t.relkind IN ('r','p')
          AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = t.oid AND lower(k.conname) = $2)`,
      [constraint[1].toLowerCase(), constraint[2].toLowerCase()],
      (n) => n > 0,
    )
  }
  return false
}

/** How long a change of a table may wait for its lock: everybody else on the table waits behind it. */
export const DDL_LOCK_WAIT = '5s'
const LOCKS_A_TABLE = /^\s*(?:ALTER\s+TABLE|DROP\s+(?:INDEX|TABLE)|CREATE\s+(?:UNIQUE\s+)?INDEX)\s(?!\s*CONCURRENTLY)/i

/** Sends one statement; a change of a table gives up its lock after DDL_LOCK_WAIT (Postgres' own limit is two minutes). */
async function send(sql: Sql, pgSql: string, params: unknown[]): Promise<unknown> {
  // Inside a transaction the client has no begin(): that one keeps its own limits.
  if (!LOCKS_A_TABLE.test(pgSql) || typeof sql.begin !== 'function') return sql.unsafe(pgSql, params as never)
  return sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL lock_timeout = '${DDL_LOCK_WAIT}'`)
    return tx.unsafe(pgSql, params as never)
  })
}

/** Told about every statement that ran, with the rows it touched (lib/ref-cache.ts). */
export type OnWrite = (pgSql: string, rows?: number) => Promise<void> | void

export class PgBoundStatement {
  readonly pgSql: string
  readonly params: unknown[]
  private sql: Sql
  private onWrite?: OnWrite
  private refused?: unknown[]
  constructor(sql: Sql, pgSql: string, params: unknown[], onWrite?: OnWrite, refused?: unknown[]) {
    this.sql = sql
    this.pgSql = pgSql
    this.params = params
    this.onWrite = onWrite
    this.refused = refused
  }

  private async ask<T>(): Promise<T[]> {
    let rows: T[]
    try {
      rows = (await withConnRetry(
        () => this.sql.unsafe(this.pgSql, this.params as never),
        this.pgSql,
      )) as unknown as T[]
    } catch (e) {
      if (isNoAnswer(e)) this.refused?.push(e)
      throw e
    }
    await this.onWrite?.(this.pgSql, (rows as { count?: number }).count)
    return rows
  }

  // D1PreparedStatement shape compat — bind on an already-bound returns self,
  // raw() not used by any current route but present so the cast holds.
  bind(..._params: unknown[]): PgBoundStatement {
    return this
  }
  async raw<T = unknown>(): Promise<T[]> {
    return this.ask<T>()
  }

  async all<T = unknown>(): Promise<{ results: T[]; success: true; meta: D1Meta }> {
    const t0 = Date.now()
    const rows = await this.ask<T>()
    return {
      results: rows,
      success: true,
      meta: { ...emptyMeta, duration: Date.now() - t0, rows_read: rows.length },
    }
  }

  async first<T = unknown>(): Promise<T | null> {
    return (await this.ask<T>())[0] ?? null
  }

  async run(): Promise<{ success: true; meta: D1Meta; results: [] }> {
    if (await changesNothing(this.sql, this.pgSql)) {
      return { success: true, meta: { ...emptyMeta }, results: [] }
    }
    const t0 = Date.now()
    const res = (await withConnRetry(() => send(this.sql, this.pgSql, this.params))) as {
      count?: number
    }
    const changes = typeof res.count === 'number' ? res.count : 0
    await this.onWrite?.(this.pgSql, res.count ?? undefined)
    return {
      success: true,
      meta: { ...emptyMeta, changes, rows_written: changes, duration: Date.now() - t0 },
      results: [],
    }
  }
}

export class PgPreparedStatement {
  readonly pgSql: string
  private sql: Sql
  private onWrite?: OnWrite
  private refused?: unknown[]
  constructor(sql: Sql, pgSql: string, onWrite?: OnWrite, refused?: unknown[]) {
    this.sql = sql
    this.pgSql = pgSql
    this.onWrite = onWrite
    this.refused = refused
  }

  bind(...params: unknown[]): PgBoundStatement {
    return new PgBoundStatement(this.sql, this.pgSql, params, this.onWrite, this.refused)
  }

  // Allow calling all/first/run/raw directly without bind() (D1 supports this
  // shape for param-free queries).
  all<T = unknown>() {
    return this.bind().all<T>()
  }
  first<T = unknown>() {
    return this.bind().first<T>()
  }
  run() {
    return this.bind().run()
  }
  raw<T = unknown>() {
    return this.bind().raw<T>()
  }
}

/**
 * Quacks like D1Database (for the methods routes actually use).  Construct
 * once per request inside the Hono middleware, cast to D1Database and stash
 * on c.var.DB — routes keep using the full D1 type surface.
 *
 * Route-unsafe methods (dump / exec / withSession) aren't implemented;
 * nothing in the codebase calls them.  If a future route does it will fail
 * at runtime with a clear "not a function" error.
 */
export class SupabaseAdapter {
  private sql: Sql
  /** Set only on the adapter `transaction()` hands out. */
  private tx: TransactionSql | null
  onWrite?: OnWrite
  /** Set only on the adapter `allOrNothing()` hands out: see `tolerant()`. */
  private lenient: SupabaseAdapter | null = null
  /** joinedReads (db-reads.ts) may send many reads as one Postgres statement. */
  readonly joinsReads = true
  /** Reads the database gave no answer to, also when the caller caught the error (lib/refused-reads.ts). */
  readonly refused: unknown[]
  constructor(sql: Sql, tx: TransactionSql | null = null, refused: unknown[] = []) {
    this.sql = sql
    this.tx = tx
    this.refused = refused
  }

  /** A transaction is open on this adapter: a query beside it would wait forever. */
  get inTransaction(): boolean {
    return this.tx !== null
  }

  /** Inside `allOrNothing()`: the same transaction, but a failed `batch` undoes only itself. */
  tolerant(): SupabaseAdapter {
    return this.lenient ?? this
  }

  /**
   * HK-0002 — run `fn` against ONE database transaction: commit when it
   * resolves, roll back when it throws. The adapter handed to `fn` is a normal
   * D1-shaped adapter, so existing route code runs on it unchanged (the
   * document importer runs the real route handlers on it — see
   * src/api/lib/doc-import.ts).
   *
   * Every statement (and every batch) inside runs in its own SAVEPOINT. Route
   * code routinely swallows a failed best-effort query (ensure*Column, audit);
   * in a bare transaction that one error would poison every later statement.
   * With the savepoint only that statement is undone, exactly as it was before.
   *
   * Savepoints are SERIALISED: a route doing Promise.all over two queries
   * would otherwise interleave SAVEPOINT/RELEASE pairs on the one connection.
   *
   * Not wrapped in withConnRetry: replaying half a transaction is not a retry.
   */
  async transaction<T>(fn: (db: SupabaseAdapter) => Promise<T>): Promise<T> {
    if (this.tx) return fn(this)
    const writes = this.heldWrites()
    const result = (await this.sql.begin(async (tx) => {
      let chain: Promise<unknown> = Promise.resolve()
      const serial = <R>(f: () => Promise<R>): Promise<R> => {
        const p = chain.then(f, f)
        chain = p.catch(() => undefined)
        return p
      }
      const inSavepoint = <R>(f: (s: TransactionSql) => Promise<R>) =>
        serial(() => tx.savepoint((s) => f(s)) as Promise<R>)
      const scoped = {
        unsafe: (q: string, p?: never) => inSavepoint((s) => s.unsafe(q, p) as unknown as Promise<unknown>),
      } as unknown as Sql
      const db = new SupabaseAdapter(scoped, tx, this.refused)
      db.inSavepoint = inSavepoint
      db.onWrite = writes.hold
      return fn(db)
    })) as T
    await writes.report()
    return result
  }

  /**
   * One transaction without savepoints: half the round trips of `transaction()`.
   * Any failed statement undoes all of it and rejects, also when `fn` caught the
   * error: Postgres answers the COMMIT of a broken transaction with a silent ROLLBACK.
   */
  async allOrNothing<T>(fn: (db: SupabaseAdapter) => Promise<T>): Promise<T> {
    const writes = this.heldWrites()
    // Asked once more only when there was no connection to begin on: nothing ran then.
    const out = (await withConnRetry(() => this.sql.begin(async (tx) => {
      let failure: unknown
      const scoped = {
        unsafe: async (q: string, p?: never) => {
          // Postgres would refuse it, one round trip each.
          if (failure) throw failure
          try {
            return await tx.unsafe(q, p)
          } catch (err) {
            failure ??= err
            throw err
          }
        },
      } as unknown as Sql
      const db = new SupabaseAdapter(scoped, tx, this.refused)
      db.inSavepoint = (f) => f(scoped as unknown as TransactionSql)
      db.onWrite = writes.hold
      let chain: Promise<unknown> = Promise.resolve()
      const lenient = new SupabaseAdapter(scoped, tx, this.refused)
      lenient.inSavepoint = (f) => {
        const p = chain.then(() => {
          if (failure) throw failure
          return tx.savepoint((s) => f(s))
        })
        chain = p.catch(() => undefined)
        return p as ReturnType<typeof f>
      }
      lenient.onWrite = writes.hold
      db.lenient = lenient
      const result = await fn(db)
      if (failure) throw failure
      return result
    }))) as T
    await writes.report()
    return out
  }

  private heldWrites() {
    const held: [string, number | undefined][] = []
    return {
      hold: (pgSql: string, rows?: number) => {
        held.push([pgSql, rows])
      },
      report: async () => {
        for (const [pgSql, rows] of held) await this.onWrite?.(pgSql, rows)
      },
    }
  }
  private inSavepoint: (<R>(f: (s: TransactionSql) => Promise<R>) => Promise<R>) | null = null

  prepare(rawSql: string): PgPreparedStatement {
    return new PgPreparedStatement(this.sql, translateSql(rawSql), this.onWrite, this.refused)
  }

  async batch<T = unknown>(
    stmts: (PgBoundStatement | PgPreparedStatement | D1PreparedStatement)[],
  ): Promise<{ results: T[]; success: true; meta: D1Meta }[]> {
    // Inside transaction(): the batch is one savepoint, still all-or-nothing.
    // One write is all-or-nothing by itself: BEGIN and COMMIT would be two trips more.
    const asked = this.inSavepoint
      ? this.inSavepoint((s) => runBatch<T>(s, stmts))
      : withConnRetry(() => (isOneWrite(stmts) ? runBatch<T>(this.sql, stmts) : this.sql.begin((tx) => runBatch<T>(tx, stmts))))
    const out = await asked.catch((e) => {
      if (isNoAnswer(e)) this.refused.push(e)
      throw e
    })
    for (let i = 0; i < stmts.length; i++) {
      await this.onWrite?.((stmts[i] as PgBoundStatement).pgSql, out[i]?.meta.changes)
    }
    return out
  }
}

/** Reads stay in a transaction: outside one Hyperdrive may answer from its cache. */
const isOneWrite = (stmts: unknown[]): boolean =>
  stmts.length === 1 && /^\s*(?:INSERT|UPDATE|DELETE)\b/i.test((stmts[0] as { pgSql?: string }).pgSql ?? '')

async function runBatch<T>(
  tx: { unsafe: Sql['unsafe'] },
  stmts: (PgBoundStatement | PgPreparedStatement | D1PreparedStatement)[],
): Promise<{ results: T[]; success: true; meta: D1Meta }[]> {
  const out: { results: T[]; success: true; meta: D1Meta }[] = []
  for (const s of stmts) {
    // D1PreparedStatement from routes that still type-annotate locally —
    // tolerated at runtime because our own prepare() emits PgPrepared* too.
    if (!(s instanceof PgBoundStatement || s instanceof PgPreparedStatement)) {
      throw new Error(
        "SupabaseAdapter.batch: got a D1PreparedStatement from the real D1 API — mixing D1 and Supabase in one batch is not supported.",
      )
    }
    const t0 = Date.now()
    const params = s instanceof PgBoundStatement ? s.params : []
    const rows = (await tx.unsafe(s.pgSql, params as never)) as unknown as T[]
    const rowsCount = (rows as unknown as { count?: number }).count
    out.push({
      results: rows,
      success: true,
      meta: {
        ...emptyMeta,
        duration: Date.now() - t0,
        changes: typeof rowsCount === 'number' ? rowsCount : rows.length,
        rows_read: rows.length,
      },
    })
  }
  return out
}
