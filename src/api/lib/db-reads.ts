// ---------------------------------------------------------------------------
// db-reads — three ways to read through the same database handle.
//
//   freshReads  every read comes from the database, never from Hyperdrive's
//               cache (bug class C29, docs/BUG-CLASSES.md): the proxy keeps a
//               plain SELECT for 60 s and a write does not clear it. A query
//               inside a transaction is not cached, so each read goes through
//               `batch`. Reads started together share one transaction, because
//               BEGIN and COMMIT cost a round trip each. Every read of the test
//               site goes this way (worker.ts): its proxy has that cache on.
//   joinedReads the same promise, and reads started together are ONE statement:
//               two round trips for all of them, where a batch pays two each.
//               For a page that needs many small answers (the worker's phone).
//   memoReads   the same SELECT with the same values is asked once. Only for
//               one short job whose own writes do not touch what it reads.
//
// Writes pass through. A statement made by a wrapped handle can be handed to
// that handle's own `batch`; the real adapter refuses foreign statements.
// ---------------------------------------------------------------------------

import { columnFrom } from "./db-pg";
import { askedAgain } from "./refused-reads";

/**
 * The same for ONE read, as a condition in its WHERE: Hyperdrive never keeps a
 * query that calls NOW(). One round trip where `freshReads` needs three.
 */
export const UNCACHED = "NOW() IS NOT NULL";

type Stmt = {
  bind(...args: unknown[]): Stmt;
  all(): Promise<{ results?: unknown[] }>;
  first(): Promise<unknown>;
  run(): Promise<unknown>;
};
type Handle = { prepare(sql: string): Stmt; batch?: (stmts: unknown[]) => Promise<{ results?: unknown[] }[]> };

const rawOf = new WeakMap<object, unknown>();
/** What a statement asks, for joinedReads. */
const askedOf = new WeakMap<object, { sql: string; args: unknown[] }>();
const isFresh = new WeakSet<object>();
const unwrap = (stmt: unknown): unknown => {
  let s = stmt;
  while (typeof s === "object" && s !== null && rawOf.has(s)) s = rawOf.get(s);
  return s;
};

function wrapHandle(raw: Handle, reads: (stmt: Stmt, key: string) => Pick<Stmt, "all" | "first">): Handle {
  const wrap = (stmt: Stmt, sql: string, args: unknown[]): Stmt => {
    const out: Stmt = {
      bind: (...a) => wrap(stmt.bind(...a), sql, a),
      ...reads(stmt, JSON.stringify([sql, args])),
      run: () => stmt.run(),
    };
    rawOf.set(out, stmt);
    const root = unwrap(stmt);
    if (typeof root === "object" && root !== null && !askedOf.has(root)) askedOf.set(root, { sql, args });
    return out;
  };
  const handle = Object.create(raw) as Handle;
  handle.prepare = (sql) => wrap(raw.prepare(sql), sql, []);
  if (typeof raw.batch === "function") handle.batch = (stmts) => raw.batch!(stmts.map(unwrap));
  return handle;
}

type Waiting = { stmt: Stmt; done: (rows: unknown[]) => void; fail: (e: unknown) => void };

/** One transaction for all of them. */
async function askBatch(raw: Handle, now: Waiting[]): Promise<void> {
  const batch = (stmts: Stmt[]) => raw.batch!(stmts.map(unwrap));
  try {
    const res = await batch(now.map((w) => w.stmt));
    now.forEach((w, i) => w.done(res[i]?.results ?? []));
  } catch (e) {
    if (now.length === 1) return now[0].fail(e);
    // One bad query must not fail the others that happened to travel with it.
    askedAgain(raw, e);
    for (const w of now) {
      try {
        w.done((await batch([w.stmt]))[0]?.results ?? []);
      } catch (own) {
        w.fail(own);
      }
    }
  }
}

/** A database without `batch` (old test stubs) is returned unchanged. */
export function freshReads<T extends object>(db: T): T {
  const raw = db as unknown as Handle;
  if (typeof raw.batch !== "function" || isFresh.has(db)) return db;
  let queue: Waiting[] = [];
  const flush = (): Promise<void> => {
    const now = queue;
    queue = [];
    return askBatch(raw, now);
  };
  const read = (stmt: Stmt): Promise<unknown[]> =>
    new Promise((done, fail) => {
      queue.push({ stmt, done, fail });
      if (queue.length === 1) void Promise.resolve().then(flush);
    });
  const handle = wrapHandle(raw, (stmt) => ({
    all: async () => ({ results: await read(stmt) }),
    first: async () => (await read(stmt))[0] ?? null,
  }));
  isFresh.add(handle);
  return handle as unknown as T;
}

// Only a plain question goes into a joined statement; anything that writes or locks,
// or says so in a text, travels in a batch.
const PLAIN_READ = /^\s*(?:SELECT|WITH)\b/i;
const NOT_PLAIN = /\b(?:INSERT|UPDATE|DELETE|MERGE|LOCK|SHARE|NEXTVAL|SETVAL)\b|;\s*\S/i;

/** Many questions as one statement: each answer comes back as a list of rows in JSON. */
async function askJoined(raw: Handle, now: Waiting[]): Promise<void> {
  const asked = now.map((w) => askedOf.get(unwrap(w.stmt) as object)!);
  const parts = asked.map((a, i) => `(SELECT json_agg(q${i}) FROM (\n${a.sql.replace(/;\s*$/, "")}\n) q${i}) AS a${i}`);
  let row: Record<string, unknown[] | null>;
  try {
    // NOW(): Hyperdrive never answers it from its cache (see UNCACHED).
    row = (await raw.prepare(`SELECT NOW() AS at, ${parts.join(",\n")}`).bind(...asked.flatMap((a) => a.args)).first()) as typeof row;
  } catch (e) {
    // Cut off for taking too long: asking again one by one takes longer still.
    if ((e as { code?: string } | null)?.code === "57014") return now.forEach((w) => w.fail(e));
    askedAgain(raw, e);
    return askBatch(raw, now);
  }
  now.forEach((w, i) => {
    const rows = (row[`a${i}`] ?? []) as Record<string, unknown>[];
    // The names the driver gives the columns of an ordinary answer.
    w.done(rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [columnFrom(k), v]))));
  });
}

/**
 * Like freshReads, but reads started in the same turn (also a few awaits deep) go
 * out as one statement, a `batch` of nothing but reads included. Two differences in
 * the rows: a timestamp column is its text (UTC, without a zone), and NUMERIC is a
 * number. Only the real adapter can do it; any other database gets one batch.
 */
export function joinedReads<T extends object>(db: T): T {
  const raw = db as unknown as Handle & { joinsReads?: boolean };
  if (typeof raw.batch !== "function" || isFresh.has(db)) return db;
  const plain = (stmt: unknown): boolean => {
    const asked = askedOf.get(unwrap(stmt) as object);
    return !!asked && PLAIN_READ.test(asked.sql) && !NOT_PLAIN.test(asked.sql);
  };
  let queue: Waiting[] = [];
  const flush = (): void => {
    const now = queue;
    queue = [];
    const joined = now.filter((w) => raw.joinsReads === true && plain(w.stmt));
    const rest = now.filter((w) => !joined.includes(w));
    if (joined.length > 0) void askJoined(raw, joined);
    if (rest.length > 0) void askBatch(raw, rest);
  };
  const read = (stmt: Stmt): Promise<unknown[]> =>
    new Promise((done, fail) => {
      queue.push({ stmt, done, fail });
      // eslint-disable-next-line no-restricted-syntax -- backend Worker module, not React: the end of this turn
      if (queue.length === 1) setTimeout(flush, 0);
    });
  const handle = wrapHandle(raw, (stmt) => ({
    all: async () => ({ results: await read(stmt) }),
    first: async () => (await read(stmt))[0] ?? null,
  }));
  handle.batch = async (stmts) =>
    stmts.length > 0 && stmts.every(plain)
      ? Promise.all(stmts.map(async (s) => ({ results: await read(s as Stmt) })))
      : raw.batch!(stmts.map(unwrap));
  isFresh.add(handle);
  return handle as unknown as T;
}

export function memoReads<T extends object>(db: T): T {
  const seen = new Map<string, Promise<unknown>>();
  const once = <R>(key: string, ask: () => Promise<R>): Promise<R> => {
    let p = seen.get(key) as Promise<R> | undefined;
    if (!p) {
      p = ask();
      seen.set(key, p);
      // A failed read is asked again: the next page must meet the refusal itself, not a kept one.
      p.catch(() => seen.delete(key));
    }
    return p;
  };
  const handle = wrapHandle(db as unknown as Handle, (stmt, key) => ({
    all: () => once(`all ${key}`, () => stmt.all()),
    first: () => once(`first ${key}`, () => stmt.first()),
  }));
  if (isFresh.has(db)) isFresh.add(handle);
  return handle as unknown as T;
}
