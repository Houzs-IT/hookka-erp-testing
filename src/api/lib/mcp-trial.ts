// ---------------------------------------------------------------------------
// mcp-trial.ts: a change an AI proposes is tried once without saving, so that
// what Hookka would refuse is told while the AI can still correct it, not after
// somebody pressed Approve (owner 2026-12-27).
//
// The real route runs in this process, as the person, and STOPS at the first
// thing that is more than looking:
//   answered 400 / 422 before that  -> the change would be refused, with its text
//   stopped, slow or broken         -> nothing is known against it: proposed as before
//
// Why a trial changes nothing:
//   1. Database: a client of its own, one READ ONLY transaction that Postgres
//      itself guards and that must say so before the route starts. A statement
//      that does more than read is not even sent (`onlyReads`). One that the
//      database shows would change nothing (a table that is there, old rows that
//      are filled already) is answered as done, also without sending it.
//   2. A stop is a promise that never settles, not an error: the route does not
//      get another line further, so a route that swallows errors cannot go on,
//      and no module remembers a table or column as made that was not. That is
//      also why no module may keep a promise that is still running (self-apply.ts,
//      memoizeSelfApply): a trial would leave it waiting for ever.
//   3. Bindings: only plain settings are handed on. The key store is an empty one
//      that forgets what it is told; there is no other binding.
//   4. fetch, and the forwarder for Claude, stop the trial.
//   5. Work for after the answer has no one to keep it alive, and when the trial
//      is over every further statement waits for ever.
//
// The way in is this module's own AsyncLocalStorage, set only by tryWithoutSaving.
// Nothing in a request (header, cookie, token, body) is looked at, so nobody
// outside can ask for a trial or make one real; auth-middleware.ts lets it pass
// only for the token, method and path it was made for, and only while the
// request's database IS the read-only one.
// ---------------------------------------------------------------------------
import { AsyncLocalStorage } from "node:async_hooks";

export type Trial = {
  tokenId: string;
  method: string;
  path: string;
  /** The read-only handle: worker.ts gives the route this one and never its own. */
  db: D1Database;
  /** Called instead of anything that leaves this process. Never settles. */
  outside: (what: string) => Promise<never>;
};
export type TrialEnd = "write" | "outside" | "slow" | "database" | "broken";
export type TrialResult = { answered: true; status: number; body: unknown } | { answered: false; why: TrialEnd; detail: string };

const scope = new AsyncLocalStorage<Trial>();
export const currentTrial = (): Trial | undefined => scope.getStore();

/** How long a proposal may wait for its trial. */
export const TRIAL_MS = 3_000;

/**
 * Never tried. Sending is what these routes are for, and some of them note in the
 * server's memory that a round has started before their first statement
 * (meeting-mail.ts, mail-delivery-refresh.ts); the readers and agents ask Claude.
 */
const NOT_TRIED = /^\/api\/(mail-center|meetings|it-support|agents|delivery-agent|doc-import|scan-(po|supplier|finance|queue))(\/|$)/;
export const canBeTried = (path: string): boolean => path.startsWith("/api/") && !NOT_TRIED.test(path);

const never = (): Promise<never> => new Promise<never>(() => undefined);

const guards = new WeakSet<object>();
/** Every fetch of a trial stops it; all other requests are passed on. False when the guard cannot be put up: then nothing is tried. */
function guardFetch(): boolean {
  const now = globalThis.fetch;
  if (guards.has(now)) return true;
  const guard = ((...a: Parameters<typeof fetch>) => {
    const trial = scope.getStore();
    return trial ? trial.outside("fetch") : now.apply(globalThis, a);
  }) as typeof fetch;
  guards.add(guard);
  globalThis.fetch = guard;
  return globalThis.fetch === guard;
}

const EMPTY_STORE = {
  get: async () => null,
  getWithMetadata: async () => ({ value: null, metadata: null, cacheStatus: null }),
  list: async () => ({ keys: [], list_complete: true, cacheStatus: null }),
  put: async () => undefined,
  delete: async () => undefined,
};

/** Plain settings only: no database, file store, queue, counter or other Worker. */
export function trialEnv(env: Record<string, unknown>, outside: Trial["outside"]): Record<string, unknown> {
  const own: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(env ?? {})) if (["string", "number", "boolean"].includes(typeof v)) own[k] = v;
  delete own.DATABASE_URL;
  delete own.SENTRY_DSN;
  if (env?.SESSION_CACHE) own.SESSION_CACHE = EMPTY_STORE;
  // Without it the route would do the queue's work itself.
  if (env?.PO_EMISSION_QUEUE) own.PO_EMISSION_QUEUE = { send: () => outside("queue"), sendBatch: () => outside("queue") };
  return own;
}

type Ask = (sql: string, params?: unknown[]) => Promise<unknown[]>;
const CREATE_TABLE = /^\s*CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+"?(\w+)"?\s*\([^;]*\)\s*;?\s*$/i;
const DROP_INDEX = /^\s*DROP\s+INDEX\s+IF\s+EXISTS\s+"?(\w+)"?\s*;?\s*$/i;
const LOCK_WAIT = /^SET LOCAL lock_timeout = '\d+s'$/;

/**
 * Many modules fill up old rows once per server before their first save (the line
 * numbers of a purchase order, the state of a payment voucher). Such an UPDATE has
 * no values of its own and matches nothing on a filled database. This is the
 * question whether it would touch a row; null = not understood, so it is a write.
 */
export function rowsOfFillUp(q: string): string | null {
  const head = /^\s*UPDATE\s+(\w+(?:\s+(?:AS\s+)?(?!SET\b)\w+)?)\s+SET\s/i.exec(q);
  if (!head || /[;$"\\]|--|\/\*|\bRETURNING\b/i.test(q)) return null;
  const token = /'(?:[^']|'')*'|[()]|\b(?:(?:DISTINCT\s+)?FROM|WHERE)\b/gi;
  token.lastIndex = head[0].length;
  let depth = 0;
  let from = "";
  let start = -1;
  for (let t = token.exec(q); t; t = token.exec(q)) {
    const word = t[0].toUpperCase();
    if (word === "(") depth++;
    else if (word === ")") depth--;
    else if (depth === 0 && word === "FROM" && start < 0) start = token.lastIndex;
    else if (depth === 0 && word === "WHERE") {
      if (start >= 0) from = `, ${q.slice(start, t.index)}`;
      return `SELECT 1 FROM ${head[1]}${from} WHERE ${q.slice(token.lastIndex)} LIMIT 1`;
    }
  }
  return null;
}

export async function tryWithoutSaving(o: {
  tokenId: string;
  request: Request;
  env: Record<string, unknown>;
  dbUrl: string;
  /** The whole app. */
  send: (req: Request, env: unknown, ctx: unknown) => Response | Promise<Response>;
  /** Keeps the closing of the connection alive after the reply. */
  keepAlive?: (p: Promise<unknown>) => void;
  limitMs?: number;
}): Promise<TrialResult> {
  const { getSql } = await import("./db-pg");
  const { SupabaseAdapter, onlyReads } = await import("./supabase-compat");
  const limit = o.limitMs ?? TRIAL_MS;

  let over = false;
  let end: Extract<TrialResult, { answered: false }> | null = null;
  let tell: (r: TrialResult) => void = () => undefined;
  const ended = new Promise<TrialResult>((done) => (tell = done));
  const stop = (why: TrialEnd, detail: string): Promise<never> => {
    if (!over && !end) tell((end = { answered: false, why, detail: detail.replace(/\s+/g, " ").trim().slice(0, 200) }));
    return never();
  };
  const outside: Trial["outside"] = (what) => stop("outside", what);
  if (!guardFetch()) return { answered: false, why: "broken", detail: "fetch could not be guarded" };

  const sql = getSql(o.dbUrl);
  let letGo: () => void = () => undefined;
  const held = new Promise<void>((done) => (letGo = done));
  // eslint-disable-next-line no-restricted-syntax -- backend Worker module, not React; cleared in finally
  const timer = setTimeout(() => void stop("slow", `${limit} ms`), limit);
  try {
    const opened = new Promise<Ask>((ready) => {
      sql
        .begin("READ ONLY", async (tx) => {
          const [row] = await tx.unsafe(`SELECT current_setting('transaction_read_only') AS ro, set_config('statement_timeout', '${limit}', true) AS wait`);
          if (row?.ro !== "on") throw new Error("the transaction is not read-only");
          ready((q, p) => tx.unsafe(q, p as never) as unknown as Promise<unknown[]>);
          await held;
        })
        .catch((e: unknown) => void stop("database", e instanceof Error ? e.message : String(e)));
    });

    const read = async (q: string, p?: unknown[]): Promise<unknown[]> => {
      const ask = await opened;
      if (over || end) return never();
      try {
        const rows = await ask(q, p);
        return over || end ? never() : rows;
      } catch (e) {
        // Also one the route would have swallowed: its transaction is broken, so what it reads next means nothing.
        return stop("database", e instanceof Error ? e.message : String(e));
      }
    };
    const unsafe = async (q: string, p?: unknown[]): Promise<unknown[]> => {
      if (over || end) return never();
      if (onlyReads(q)) return read(q, p);
      // The adapter's own limit before a change of a table: the change itself decides, below.
      if (LOCK_WAIT.test(q)) return Object.assign([], { count: 0 });
      // An UPDATE that would touch no row is no write.
      const fill = p?.length ? null : rowsOfFillUp(q);
      if (fill && onlyReads(fill) && !(await read(fill)).length) return Object.assign([], { count: 0 });
      // A table that is there already: Postgres would do nothing. (Columns, indexes and constraints: `changesNothing` in the adapter.)
      const table = CREATE_TABLE.exec(q)?.[1];
      if (table) {
        const there = await read("SELECT 1 FROM pg_class WHERE relnamespace = current_schema()::regnamespace AND relkind IN ('r','p') AND relname = $1", [table.toLowerCase()]);
        if (there.length) return Object.assign([], { count: 0 });
      }
      // An index that is gone already: the same.
      const index = DROP_INDEX.exec(q)?.[1];
      if (index) {
        const there = await read("SELECT 1 FROM pg_class WHERE relnamespace = current_schema()::regnamespace AND relname = $1", [index.toLowerCase()]);
        if (!there.length) return Object.assign([], { count: 0 });
      }
      return stop("write", q);
    };
    // The adapter's own rules run on this in place of a client; begin and savepoint stay in the one transaction.
    const guarded = { unsafe, begin: (a: unknown, b?: unknown) => ((b ?? a) as (tx: unknown) => unknown)(guarded), savepoint: (f: (tx: unknown) => unknown) => f(guarded) };
    const db = new SupabaseAdapter(guarded as never) as unknown as D1Database;

    const trial: Trial = { tokenId: o.tokenId, method: o.request.method.toUpperCase(), path: new URL(o.request.url).pathname, db, outside };
    const ctx = { waitUntil: (p: Promise<unknown>) => void Promise.resolve(p).catch(() => undefined), passThroughOnException: () => undefined, props: {} };
    const answered = scope.run(trial, async (): Promise<TrialResult> => {
      try {
        const res = await o.send(o.request, trialEnv(o.env, outside), ctx);
        return { answered: true, status: res.status, body: await res.json().catch(() => null) };
      } catch (e) {
        return { answered: false, why: "broken", detail: e instanceof Error ? e.message : String(e) };
      }
    });
    const result = await Promise.race([ended, answered]);
    // An answer given beside a write that was not waited for is no refusal.
    return end ?? result;
  } finally {
    over = true;
    clearTimeout(timer);
    letGo();
    const closed = sql.end({ timeout: 1 }).catch(() => undefined);
    o.keepAlive?.(closed);
  }
}

/**
 * What the person is told when the change would be refused; null = propose it.
 * Only 400 and 422: the route read the change and said no. A 409 is no reason,
 * several waiting changes may depend on each other (the order lock, `waits` in
 * mcp-change.ts) and a record changed meanwhile is caught at Approve. 403 and 404
 * keep the words they have today.
 */
export function refusalOf(r: TrialResult | null | undefined): { status: number; said: string } | null {
  if (!r?.answered || (r.status !== 400 && r.status !== 422)) return null;
  const b = (r.body && typeof r.body === "object" ? r.body : {}) as Record<string, unknown>;
  const said = [b.error, b.message].find((x) => typeof x === "string" && x.trim());
  // Without a reason nobody could correct it.
  return said ? { status: r.status, said: String(said).trim() } : null;
}
