// ---------------------------------------------------------------------------
// db-reads — two ways to read through the same database handle.
//
//   freshReads  every read comes from the database, never from Hyperdrive's
//               cache (bug class C29, docs/BUG-CLASSES.md): the proxy keeps a
//               plain SELECT for 60 s and a write does not clear it. A query
//               inside a transaction is not cached, so each read goes through
//               `batch`. Reads started together share one transaction, because
//               BEGIN and COMMIT cost a round trip each. Every read of the test
//               site goes this way (worker.ts): its proxy has that cache on.
//   memoReads   the same SELECT with the same values is asked once. Only for
//               one short job whose own writes do not touch what it reads.
//
// Writes pass through. A statement made by a wrapped handle can be handed to
// that handle's own `batch`; the real adapter refuses foreign statements.
// ---------------------------------------------------------------------------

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
    return out;
  };
  const handle = Object.create(raw) as Handle;
  handle.prepare = (sql) => wrap(raw.prepare(sql), sql, []);
  if (typeof raw.batch === "function") handle.batch = (stmts) => raw.batch!(stmts.map(unwrap));
  return handle;
}

/** A database without `batch` (old test stubs) is returned unchanged. */
export function freshReads<T extends object>(db: T): T {
  const raw = db as unknown as Handle;
  if (typeof raw.batch !== "function" || isFresh.has(db)) return db;
  const batch = (stmts: Stmt[]) => raw.batch!(stmts.map(unwrap));
  type Waiting = { stmt: Stmt; done: (rows: unknown[]) => void; fail: (e: unknown) => void };
  let queue: Waiting[] = [];
  const flush = async (): Promise<void> => {
    const now = queue;
    queue = [];
    try {
      const res = await batch(now.map((w) => w.stmt));
      now.forEach((w, i) => w.done(res[i]?.results ?? []));
    } catch (e) {
      if (now.length === 1) return now[0].fail(e);
      // One bad query must not fail the others that happened to travel with it.
      for (const w of now) {
        try {
          w.done((await batch([w.stmt]))[0]?.results ?? []);
        } catch (own) {
          w.fail(own);
        }
      }
    }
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

export function memoReads<T extends object>(db: T): T {
  const seen = new Map<string, Promise<unknown>>();
  const once = <R>(key: string, ask: () => Promise<R>): Promise<R> => {
    let p = seen.get(key) as Promise<R> | undefined;
    if (!p) {
      p = ask();
      seen.set(key, p);
    }
    return p;
  };
  return wrapHandle(db as unknown as Handle, (stmt, key) => ({
    all: () => once(`all ${key}`, () => stmt.all()),
    first: () => once(`first ${key}`, () => stmt.first()),
  })) as unknown as T;
}
