// ---------------------------------------------------------------------------
// shared-reads.ts — one read-only computation asks the database each question
// once.
//
// The Cash Flow forecast works out the agings as at the 1st of every month
// shown plus today's: the same dozen tables, read again for each one. MEASURED
// on prod 2026-12-21: 263 queries / 79 s for November, and December was cut
// off (503) after 63 s and 102 s, so its stored copy could never be rebuilt.
//
// `sharedReads(db)` is the same database, except that a SELECT with the same
// SQL and the same parameters runs once and every later caller gets its rows
// (its own array, the same row objects: readers must not change a row). A
// `CREATE … IF NOT EXISTS` also runs once. Any other statement goes straight
// through and forgets what was read, so nothing reads back a copy from before
// a write. A failed read is forgotten too. Use it for the length of ONE
// computation in one request; never keep it.
// ---------------------------------------------------------------------------

type Stmt = object & {
  bind?: (...args: unknown[]) => Stmt;
};
type Db = { prepare(sql: string): unknown };

const shared = new WeakSet<object>();
const READ = /^\s*SELECT\b/i;
const CREATE = /^\s*CREATE\s+(?:TABLE|INDEX|UNIQUE\s+INDEX)\s+IF\s+NOT\s+EXISTS\b/i;

export function sharedReads<T extends object>(db: T): T {
  if (shared.has(db)) return db;
  const memo = new Map<string, Promise<unknown>>();
  const once = (key: string, run: () => Promise<unknown>): Promise<unknown> => {
    const hit = memo.get(key);
    if (hit) return hit;
    const p = run();
    memo.set(key, p);
    p.catch(() => {
      if (memo.get(key) === p) memo.delete(key);
    });
    return p;
  };
  const wrap = (stmt: Stmt, sql: string, args: unknown[]): Stmt =>
    new Proxy(stmt, {
      get(target, prop) {
        const orig = Reflect.get(target, prop, target) as unknown;
        if (typeof orig !== "function") return orig;
        const call = (...a: unknown[]) => (orig as (...x: unknown[]) => unknown).apply(target, a);
        if (prop === "bind") return (...a: unknown[]) => wrap(call(...a) as Stmt, sql, a);
        if (prop !== "all" && prop !== "first" && prop !== "run" && prop !== "raw") return call;
        const key = `${prop} ${JSON.stringify(args)} ${sql}`;
        if (READ.test(sql) && prop === "all")
          return async () => {
            const res = (await once(key, () => call() as Promise<unknown>)) as { results?: unknown[] };
            return Array.isArray(res?.results) ? { ...res, results: [...res.results] } : res;
          };
        if ((READ.test(sql) && prop === "first") || (CREATE.test(sql) && prop === "run"))
          return () => once(key, () => call() as Promise<unknown>);
        if (READ.test(sql)) return call;
        return async (...a: unknown[]) => {
          memo.clear();
          try {
            return await call(...a);
          } finally {
            memo.clear();
          }
        };
      },
    });
  const out = new Proxy(db, {
    get(target, prop) {
      const orig = Reflect.get(target, prop, target) as unknown;
      if (typeof orig !== "function") return orig;
      if (prop === "prepare") return (sql: string) => wrap((target as unknown as Db).prepare(sql) as Stmt, sql, []);
      return (...a: unknown[]) => {
        if (prop === "batch") memo.clear();
        const res = (orig as (...x: unknown[]) => unknown).apply(target, a);
        if (prop === "batch" && res instanceof Promise) return res.finally(() => memo.clear());
        return res;
      };
    },
  });
  shared.add(out);
  return out;
}
