// The D1 surface the routes use, over SQLite in memory. Columns are declared as
// the routes spell them, so a row comes back with the same names.
// `npm run test:pg` sets PG_TEST_URL and gets the same thing on real Postgres.
let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import("node:sqlite"));
} catch {
  /* Node 20: the tests skip */
}
export const needsSqlite = DatabaseSync ? {} : { skip: "node:sqlite requires Node 22+" };

const pg = process.env.PG_TEST_URL ? await import("./pg/_pg-d1.mjs") : null;

export function sqliteD1(ddl, rows = {}) {
  if (pg) return pg.pgD1(ddl, rows);
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(ddl);
  sqlite.function("now", () => new Date().toISOString());
  const insert = (table, row) => {
    const cols = Object.keys(row);
    sqlite.prepare(`INSERT INTO ${table} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`)
      .run(...cols.map((c) => row[c]));
  };
  for (const [table, list] of Object.entries(rows)) for (const r of list) insert(table, r);
  const norm = (v) => (typeof v === "boolean" ? Number(v) : v === undefined ? null : v);
  const lite = (sql) => sql.replaceAll(' COLLATE "C"', "").replace(/\bGREATEST\(/g, "MAX(");
  const prepare = (sql) => {
    // The routes add their own columns and read the catalog; the tables here are complete already.
    if (/ADD COLUMN IF NOT EXISTS|(ADD|DROP) CONSTRAINT|information_schema|pg_indexes|pg_constraint|pg_advisory_xact_lock/.test(sql)) {
      const none = { bind: () => none, first: async () => null, all: async () => ({ results: [] }), run: async () => ({ success: true, meta: { changes: 0 } }) };
      return none;
    }
    let bound = [];
    const api = {
      sql,
      bind: (...args) => ((bound = args.map(norm)), api),
      first: async () => sqlite.prepare(lite(sql)).get(...bound) ?? null,
      all: async () => ({ results: sqlite.prepare(lite(sql)).all(...bound) }),
      run: async () => {
        const info = sqlite.prepare(lite(sql)).run(...bound);
        return { success: true, meta: { changes: Number(info.changes) } };
      },
    };
    return api;
  };
  const DB = {
    prepare,
    exec: async (sql) => sqlite.exec(sql),
    batch: async (list) => {
      const out = [];
      // A batched read answers with its rows, as D1 does.
      for (const s of list) out.push(/^\s*(SELECT|WITH)\b|\bRETURNING\b/i.test(s.sql ?? "") ? { success: true, ...(await s.all()) } : await s.run());
      return out;
    },
  };
  return { DB, sqlite, insert, all: (sql, ...args) => sqlite.prepare(sql).all(...args) };
}
