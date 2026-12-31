// ---------------------------------------------------------------------------
// db-reads — four ways to read through the same database handle.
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
//   fewTrips    joinedReads plus memoReads for one job that also writes: after
//               each write of its own it asks again what the write may have changed.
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

type Reads = (stmt: Stmt, key: string, sql: string) => Pick<Stmt, "all" | "first">;
/** `wrote` hears the SQL of every write that was sent, also of one that failed. */
function wrapHandle(raw: Handle, reads: Reads, wrote?: (sqls: string[]) => void): Handle {
  const wrap = (stmt: Stmt, sql: string, args: unknown[]): Stmt => {
    const out: Stmt = {
      bind: (...a) => wrap(stmt.bind(...a), sql, a),
      ...reads(stmt, JSON.stringify([sql, args]), sql),
      run: async () => {
        try {
          return await stmt.run();
        } finally {
          wrote?.([sql]);
        }
      },
    };
    rawOf.set(out, stmt);
    const root = unwrap(stmt);
    if (typeof root === "object" && root !== null && !askedOf.has(root)) askedOf.set(root, { sql, args });
    return out;
  };
  const handle = Object.create(raw) as Handle;
  handle.prepare = (sql) => wrap(raw.prepare(sql), sql, []);
  if (typeof raw.batch === "function") {
    handle.batch = async (stmts) => {
      try {
        return await raw.batch!(stmts.map(unwrap));
      } finally {
        wrote?.(stmts.map((s) => askedOf.get(unwrap(s) as object)?.sql ?? ""));
      }
    };
  }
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
const isQuestion = (sql: string): boolean => PLAIN_READ.test(sql) && !NOT_PLAIN.test(sql);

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
    return !!asked && isQuestion(asked.sql);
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

/** Every reader gets its own rows: what one changes in them must not reach the next. */
const own = (row: unknown) => (row && typeof row === "object" ? { ...row } : row);
type Kept = { sql: string; answer: Promise<unknown> };

/** With `forgets`, a write through this handle drops the answers it may have changed. */
function keepReads(db: Handle, forgets = false): Handle {
  const seen = new Map<string, Kept>();
  const once = <R>(key: string, sql: string, ask: () => Promise<R>): Promise<R> => {
    const kept = seen.get(key);
    if (kept) return kept.answer as Promise<R>;
    const answer = ask();
    seen.set(key, { sql, answer });
    // A failed read is asked again: the next page must meet the refusal itself, not a kept one.
    answer.catch(() => seen.delete(key));
    return answer;
  };
  const wrote = (sqls: string[]): void => {
    if (!forgets) return;
    const written = sqls.filter((sql) => !isQuestion(sql)).map(tablesWritten);
    for (const [key, { sql }] of seen) {
      if (written.some((tables) => tables.length === 0 || tables.some((t) => mentions(sql, t)))) seen.delete(key);
    }
  };
  const handle = wrapHandle(
    db,
    (stmt, key, sql) => {
      if (!isQuestion(sql)) {
        // UPDATE ... RETURNING: a write that hands back rows.
        const send = <R>(ask: () => Promise<R>) => ask().finally(() => wrote([sql]));
        return { all: () => send(() => stmt.all()), first: () => send(() => stmt.first()) };
      }
      return {
        all: async () => {
          const res = await once(`all ${key}`, sql, () => stmt.all());
          return { ...res, results: res.results?.map(own) };
        },
        first: async () => own(await once(`first ${key}`, sql, () => stmt.first())),
      };
    },
    wrote,
  );
  if (isFresh.has(db)) isFresh.add(handle);
  return handle;
}

export function memoReads<T extends object>(db: T): T {
  return keepReads(db as unknown as Handle) as unknown as T;
}

const WRITE_TARGET =
  /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM|TRUNCATE(?:\s+TABLE)?)\s+(?:ONLY\s+)?(?:"?public"?\.)?"?(\w+)/gi;

/** The tables a statement writes to, in the order it names them. */
export const tablesWritten = (sql: string): string[] => [...sql.matchAll(WRITE_TARGET)].map((m) => m[1].toLowerCase());

const mentions = (sql: string, table: string): boolean => new RegExp(`\\b${table}\\b`, "i").test(sql);

/**
 * For one job that asks and saves in turns (a driver's scan of a whole lorry). A question
 * is asked once, until a write through this handle names a table the question reads. What
 * another request writes meanwhile is not seen, so the save must guard in its own batch.
 * Reads started together travel together. A database that cannot join reads (test stubs)
 * is returned unchanged.
 */
export function fewTrips<T extends object>(db: T): T {
  if ((db as { joinsReads?: boolean }).joinsReads !== true) return db;
  const handle = keepReads(joinedReads(db) as unknown as Handle, true);
  joinsWrites.add(handle);
  return handle as unknown as T;
}
const joinsWrites = new WeakSet<object>();

/**
 * `fewTrips`, with the questions its user is sure to ask put to the database together.
 * The code that needs an answer still asks for it in its own place and finds it there;
 * a refused one is simply asked again. For a stretch that only reads: after a write
 * through another handle, go on with that one.
 */
export async function askedAhead<T extends object>(db: T, questions: (read: T) => Promise<unknown>[]): Promise<T> {
  const read = fewTrips(db);
  if (read !== db) await Promise.allSettled(questions(read));
  return read;
}

/**
 * The same all-or-nothing save as `db.batch`, with neighbouring writes sent as one
 * statement: every statement of a batch costs two round trips. Two writes travel
 * together only when the later one does not name a table the earlier one changes,
 * because parts of one statement do not see each other's work. A SELECT (a guard, a
 * lock) stays on its own, in its place. A handle not from `fewTrips` gets a plain `batch`.
 */
export async function joinedBatch(db: object, statements: unknown[]): Promise<void> {
  const raw = db as Handle;
  const asked = statements.map((s) => askedOf.get(unwrap(s) as object));
  if (!joinsWrites.has(db) || asked.some((a) => !a)) return void (await raw.batch!(statements));
  const out: unknown[] = [];
  let group: { stmt: unknown; sql: string; args: unknown[]; table: string }[] = [];
  const send = (): void => {
    if (group.length === 1) out.push(group[0].stmt);
    if (group.length > 1) {
      // Undocumented: Postgres runs parts nobody reads from last to first. Listed backwards,
      // the rows are locked in the order of the batch (tests/pg/few-trips.test.mjs).
      const parts = group.reverse();
      const sql = parts.map((p, i) => `w${i} AS (\n${p.sql.replace(/;\s*$/, "")}\n)`).join(",\n");
      out.push(raw.prepare(`WITH ${sql}\nSELECT 1`).bind(...parts.flatMap((p) => p.args)));
    }
    group = [];
  };
  asked.forEach((a, i) => {
    const { sql, args } = a!;
    // OR IGNORE is rewritten for the whole text (supabase-compat.ts), so it cannot be a part.
    const table = /^\s*(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b/i.test(sql) ? tablesWritten(sql)[0] : undefined;
    if (!table || group.some((g) => mentions(sql, g.table))) send();
    if (table) group.push({ stmt: statements[i], sql, args, table });
    else out.push(statements[i]);
  });
  send();
  await raw.batch!(out);
}
