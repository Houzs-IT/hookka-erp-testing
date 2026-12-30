// A test database on real Postgres that takes the place of the in-memory SQLite
// ones (tests/_sqlite-d1.mjs, tests/_spare-wip-db.mjs). Every one is a fresh copy
// of the template _build.mjs made, with the real tables: a factory's own
// CREATE TABLE is only read for the order of its columns.
//
// The app gets its OWN client and adapter (db-pg.ts, supabase-compat.ts) with
// nothing rewritten. `raw` is for the test itself: SQLite's calls, on Postgres.
import { readFileSync } from "node:fs";
import { getSql } from "../../src/api/lib/db-pg.ts";
import { PgBoundStatement, PgPreparedStatement, SupabaseAdapter, translateSql } from "../../src/api/lib/supabase-compat.ts";
import { closeSync, runSync } from "./_sync.mjs";
import { pgTestUrl } from "./_url.mjs";

const renames = JSON.parse(readFileSync(new URL("../../src/api/lib/column-rename-map.json", import.meta.url), "utf8"));
export const physical = (name) => (renames[name] ?? name).toLowerCase();
const FIXTURE_TABLES = "hk_loose"; // the template without foreign keys
export const STRICT_TABLES = "hk_strict"; // as the live database

// Tests that look into a batch read the statement's words from `text`.
for (const { prototype } of [PgBoundStatement, PgPreparedStatement]) {
  Object.defineProperty(prototype, "text", { get() { return this.pgSql; } });
}

let made = 0;
const kept = [];
function copyOf(template) {
  const name = `t_${process.pid}_${++made}`;
  runSync("postgres", `CREATE DATABASE ${name} TEMPLATE ${template}`);
  const client = getSql(pgTestUrl(name));
  kept.push({ name, client });
  // A test compares at most two or three databases; the older ones make room.
  while (kept.length > 4) {
    const old = kept.shift();
    old.client.end({ timeout: 0 }).catch(() => {});
    closeSync(old.name);
    runSync("postgres", `DROP DATABASE IF EXISTS ${old.name} WITH (FORCE)`);
  }
  return { name, client };
}

// --- SQLite's text, for Postgres --------------------------------------------
const quote = (v) => (v === null || v === undefined ? "NULL" : `'${String(v).replaceAll("'", "''")}'`);
/** Calls `code` for the text between string literals and leaves those alone. */
const outsideStrings = (sql, code) => sql.split(/('(?:[^']|'')*')/).map((s, i) => (i % 2 ? s : code(s))).join("");
function filled(sql, args) {
  let n = 0;
  return outsideStrings(sql, (s) => s.replace(/\?(\d+)?/g, (_, k) => quote(args[k ? k - 1 : n++])));
}
function statements(text) {
  const out = [""];
  for (const [i, s] of text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)--(\s.*)?$/gm, "").split(/('(?:[^']|'')*')/).entries()) {
    if (i % 2) { out[out.length - 1] += s; continue; }
    const [first, ...rest] = s.split(";");
    out[out.length - 1] += first;
    out.push(...rest);
  }
  return out.map((s) => s.trim()).filter(Boolean);
}
function topLevel(list) {
  const out = [""];
  let depth = 0;
  for (const c of list) {
    if (c === "(") depth++;
    if (c === ")") depth--;
    if (c === "," && depth === 0) out.push("");
    else out[out.length - 1] += c;
  }
  return out.map((s) => s.trim()).filter(Boolean);
}

function rawOf(database) {
  const columns = new Map(); // the live table's columns, asked once
  const dropped = new Set(); // kept aside: a factory drops a table only to make it again
  const declared = new Map(); // a factory's spelling and order of the columns
  const has = (table) => {
    if (!columns.has(table)) {
      columns.set(table, new Set(runSync(database, `SELECT column_name AS c FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ${quote(table)}`).results.map((r) => r.c)));
    }
    return columns.get(table);
  };
  const make = (sql) => {
    const [, table, body] = /^CREATE TABLE (?:IF NOT EXISTS )?"?(\w+)"?\s*\(([\s\S]*)\)\s*$/i.exec(sql) ?? [];
    if (!table) throw new Error(`not understood: ${sql.slice(0, 200)}`);
    declared.set(table.toLowerCase(), topLevel(body).map((d) => /^"?(\w+)"?/.exec(d)[1]).filter((c) => !/^(PRIMARY|UNIQUE|FOREIGN|CHECK|CONSTRAINT)$/i.test(c)));
    if (dropped.delete(table.toLowerCase())) runSync(database, `ALTER TABLE hk_was_${table} RENAME TO ${table}`);
    if (has(table.toLowerCase()).size > 0) {
      // What a factory leaves to its own DEFAULT, the real table wants spelled out.
      const own = topLevel(body).map((d) => /^"?(\w+)"?[\s\S]*\bDEFAULT\s+('[^']*'|-?\d+)/i.exec(d)).filter((d) => d && has(table.toLowerCase()).has(physical(d[1])));
      if (!own.length) return;
      const without = new Set(runSync(database, `SELECT column_name AS c FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ${quote(table.toLowerCase())} AND column_default IS NULL AND is_identity = 'NO'`).results.map((r) => r.c));
      const set = own.filter((d) => without.has(physical(d[1]))).map((d) => `ALTER COLUMN ${physical(d[1])} SET DEFAULT '${d[2].replaceAll("'", "")}'`);
      if (set.length) runSync(database, `ALTER TABLE ${table} ${set.join(", ")}`);
      return;
    }
    columns.delete(table.toLowerCase());
    runSync(database, translateSql(sql).replace(/INTEGER PRIMARY KEY AUTOINCREMENT/gi, "BIGSERIAL PRIMARY KEY").replace(/\bREAL\b/g, "DOUBLE PRECISION"));
  };
  const add = (table, column, type) => {
    declared.get(table)?.push(column);
    if (has(table).has(physical(column))) return;
    columns.delete(table);
    runSync(database, `ALTER TABLE ${table} ADD COLUMN ${physical(column)} ${type.trim() || "TEXT"}`);
  };
  const ddl = (sql) => {
    let m;
    if ((m = /^CREATE TABLE (\w+) AS\b/i.exec(sql))) { if (has(m[1].toLowerCase()).size === 0) runSync(database, translateSql(sql)); columns.delete(m[1].toLowerCase()); }
    else if (/^CREATE TABLE/i.test(sql)) make(sql);
    else if ((m = /^DROP TABLE (?:IF EXISTS )?"?(\w+)"?$/i.exec(sql))) {
      const table = m[1].toLowerCase();
      if (has(table).size === 0) return true;
      runSync(database, `DELETE FROM ${table}`);
      runSync(database, `ALTER TABLE ${table} RENAME TO hk_was_${table}`);
      dropped.add(table);
      columns.delete(table);
    }
    else if ((m = /^ALTER TABLE "?(\w+)"? ADD COLUMN (?:IF NOT EXISTS )?"?(\w+)"?([\s\S]*)$/i.exec(sql))) add(m[1].toLowerCase(), m[2], m[3]);
    else if ((m = /^CREATE (UNIQUE )?INDEX (?:IF NOT EXISTS )?([\s\S]*)$/i.exec(sql))) runSync(database, translateSql(`CREATE ${m[1] ?? ""}INDEX IF NOT EXISTS ${m[2]}`));
    else return false;
    return true;
  };
  const query = (sql, args = []) => {
    let text = sql
      .replace(/pragma_table_info\('(\w+)'\)/g, "(SELECT column_name AS name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = '$1') AS pragma_columns")
      .replace(/^\s*PRAGMA table_info\((\w+)\)\s*$/i, "SELECT column_name AS name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = '$1' ORDER BY ordinal_position")
      .replace(/\bsqlite_master\b/g, "(SELECT tablename AS name, 'table' AS type FROM pg_tables WHERE schemaname = 'public') AS sqlite_master")
      // A test's own look at a flag; some of them are true booleans on Postgres.
      .replace(/((?:\b\w+\.)?\bis_stock)\s*=\s*([01])\b/gi, "CAST($1 AS INTEGER) = $2")
      // The order the rows were written in.
      .replace(/\bORDER BY rowid\b/gi, "ORDER BY ctid");
    const insert = /^\s*INSERT (?:OR IGNORE )?INTO "?(\w+)"?\s+VALUES/i.exec(text);
    if (insert && declared.has(insert[1].toLowerCase())) {
      text = text.replace(/\s+VALUES/i, ` (${declared.get(insert[1].toLowerCase()).join(", ")}) VALUES`);
    }
    text = translateSql(filled(text, args));
    // A bare 0 does not go into a true boolean column, a quoted one goes into any.
    if (/^\s*INSERT/i.test(text) && /\bVALUES\b/i.test(text)) {
      const at = text.search(/\bVALUES\b/i);
      text = text.slice(0, at) + outsideStrings(text.slice(at), (s) => s.replace(/(?<![\w.$])-?\d+(?:\.\d+)?(?![\w.])/g, "'$&'"));
    }
    const out = runSync(database, text);
    // Names as the test wrote them, else as its CREATE TABLE did.
    const spelled = new Map([...declared.values()].flat().map((c) => [physical(c), c]));
    for (const [w] of sql.matchAll(/[A-Za-z_]\w*/g)) spelled.set(physical(w), w);
    return { ...out, results: out.results.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [spelled.get(k) ?? k, v]))) };
  };
  return {
    function() {}, // Postgres has its own
    exec(text) { for (const s of statements(text)) if (!ddl(s)) query(s); },
    prepare: (sql) => ({
      run: (...a) => (ddl(sql.trim()) ? { changes: 0 } : { changes: query(sql, a).changes }),
      get: (...a) => query(sql, a).results[0],
      all: (...a) => query(sql, a).results,
    }),
    close() {},
  };
}

// joinedBatch sends its writes as WITH w0 AS (UPDATE ...) SELECT 1: that is no read.
const READ = /^\s*(SELECT|WITH)\b(?![\s\S]*\b(?:INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b)/i;

/** The app's adapter over a new database, with `raw` and the hooks the SQLite factories have. */
export function pgDatabase(template = FIXTURE_TABLES) {
  const { name, client } = copyOf(template);
  const db = new SupabaseAdapter(client);
  const prepare = db.prepare.bind(db);
  const batch = db.batch.bind(db);
  // The factories wrap `prepare` to turn Postgres SQL into SQLite's. Such a wrapper
  // still runs (tests count and interrupt statements with it), its new text does not count.
  let outer = null;
  let current = (sql) => prepare(outer ?? sql);
  Object.defineProperty(db, "prepare", {
    enumerable: true, configurable: true,
    get: () => current,
    set(wrapper) {
      // A handle made from this one (lib/db-reads.ts) gets a prepare of its own.
      if (this !== db) { Object.defineProperty(this, "prepare", { value: wrapper, enumerable: true, configurable: true, writable: true }); return; }
      current = (sql) => {
        if (outer !== null) return wrapper(sql);
        outer = sql;
        try { return wrapper(sql); } finally { outer = null; }
      };
    },
  });
  db.beforeBatch = null;
  db.failBatch = null;
  db.batch = async (stmts) => {
    if (stmts.some((s) => !READ.test(s.pgSql ?? ""))) {
      const hook = db.beforeBatch;
      db.beforeBatch = null;
      if (hook) await hook(stmts);
      if (db.failBatch) throw db.failBatch;
    }
    return batch(stmts);
  };
  db.raw = rawOf(name);
  db.database = name;
  /** A second office user: the same database over a connection of its own. */
  db.another = () => {
    const other = getSql(pgTestUrl(name));
    kept.find((k) => k.name === name).client = { end: (o) => Promise.all([client.end(o), other.end(o)]) };
    return new SupabaseAdapter(other);
  };
  return db;
}

/** What tests/_sqlite-d1.mjs returns, on Postgres. */
export function pgD1(ddl, rows = {}) {
  const db = pgDatabase();
  db.raw.exec(ddl);
  const insert = (table, row) => {
    const cols = Object.keys(row);
    db.raw.prepare(`INSERT INTO ${table} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).run(...Object.values(row));
  };
  for (const [table, list] of Object.entries(rows)) for (const r of list) insert(table, r);
  const DB = { prepare: (sql) => db.prepare(sql), batch: (list) => db.batch(list), exec: async (sql) => db.raw.exec(sql) };
  return { DB, sqlite: db.raw, insert, all: (sql, ...args) => db.raw.prepare(sql).all(...args), postgres: db };
}
