// Builds the two template databases every test copies:
//   hk_strict  the tables as the live database has them
//   hk_loose   the same without foreign keys, for test rows that name only what matters
//
// 1. migrations-postgres in order, as scripts/apply-postgres-migrations.mjs does.
// 2. every CREATE / ALTER / index statement src/api runs by itself (self-apply.ts):
//    that is the only way most later columns ever reached the live database.
// 3. what is still missing next to tests/db-schema.json (the live names) is made
//    from that snapshot, with a type guessed from the name, and printed.
import { readFileSync, readdirSync } from "node:fs";
import postgres from "postgres";
import { translateSql } from "../../src/api/lib/supabase-compat.ts";
import { sqlInSource } from "./_sql-literals.mjs";
import { pgTestUrl } from "./_url.mjs";

const connect = (database) => postgres(pgTestUrl(database), { max: 1, prepare: false, fetch_types: false, onnotice() {} });
const short = (e) => String(e?.message ?? e).split("\n")[0];
const LIVE = JSON.parse(readFileSync("tests/db-schema.json", "utf8"));
const LIVE_BOOLEANS = JSON.parse(readFileSync("tests/db-boolean-columns.json", "utf8"));
// Data repairs for rows that existed in 2026-04, written for SQLite.
const SKIP = new Set(["0027_sofa_upholstery_packing.sql", "0029_refresh_sofa_dept_backfill.sql"]);

const admin = connect("postgres");
const [{ v }] = await admin`SHOW server_version`.then((r) => [{ v: r[0].serverVersion ?? r[0].server_version }]);
console.log(`Postgres ${v}`);
// Nothing here has to survive a power cut.
for (const s of ["fsync", "synchronous_commit", "full_page_writes"]) await admin.unsafe(`ALTER SYSTEM SET ${s} = off`);
await admin`SELECT pg_reload_conf()`;
for (const role of ["anon", "authenticated", "service_role"]) await admin.unsafe(`CREATE ROLE ${role}`).catch(() => {});
for (const db of ["hk_loose", "hk_strict"]) await admin.unsafe(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
await admin`CREATE DATABASE hk_strict`;

const sql = connect("hk_strict");
let waiting = readdirSync("migrations-postgres").filter((f) => f.endsWith(".sql") && !SKIP.has(f)).sort()
  // CONCURRENTLY is refused inside a transaction and only matters on a table in use.
  .map((name) => ({ name, text: readFileSync(`migrations-postgres/${name}`, "utf8").replace(/\bCONCURRENTLY\b/g, "") }));
const total = waiting.length;
const attempt = async () => {
  const failed = [];
  for (const m of waiting) {
    try {
      // A file with its own BEGIN/COMMIT is sent as it is.
      if (/^\s*(BEGIN|COMMIT)\s*;/im.test(m.text)) await sql.unsafe(m.text).simple();
      else await sql.begin((tx) => tx.unsafe(m.text).simple());
    } catch (e) {
      await sql.unsafe("ROLLBACK").catch(() => {});
      failed.push({ ...m, why: short(e) });
    }
  }
  waiting = failed;
};
await attempt();
const first = waiting.map((m) => m.name);
const { ddl } = sqlInSource();
const applyOwn = async () => {
  const bad = [];
  for (const d of ddl) await sql.unsafe(translateSql(d.sql)).catch((e) => bad.push(`${d.at}  ${short(e)}  ::  ${d.sql.replace(/\s+/g, " ").trim().slice(0, 140)}`));
  return bad;
};
await applyOwn();
// Some files alter a table that only the app's own list creates.
await attempt();
const refused = await applyOwn();
console.log(`\nmigrations: ${total - waiting.length} of ${total} applied (${first.length - waiting.length} of them only after the app's own tables existed)`);
for (const m of waiting) console.log(`  not applied: ${m.name}: ${m.why}`);
console.log(`the app's own statements: ${ddl.length}, refused ${refused.length}`);
for (const r of refused) console.log(`  ${r}`);

const columns = async () => {
  const out = new Map();
  for (const r of await sql`SELECT table_name AS t, column_name AS c, data_type AS d FROM information_schema.columns WHERE table_schema = 'public'`) {
    if (!out.has(r.t)) out.set(r.t, new Map());
    out.get(r.t).set(r.c, r.d);
  }
  return out;
};
const guess = (table, c, all) =>
  // An archive holds the rows of its table (lib/archive-union.ts copies the types too).
  (/_archive$/.test(table) && all.get(table.replace(/_archive$/, ""))?.get(c)) ? all.get(table.replace(/_archive$/, "")).get(c)
  : c === "source_rows" ? "BIGINT"
  : LIVE_BOOLEANS[table]?.includes(c) ? "BOOLEAN"
  : /_json$|^(payload|snapshot)$/.test(c) ? "TEXT"
  : /_sen$|_qty$|_count$|^(qty|quantity|seq|sort_order|version|line_no|minutes)$/.test(c) ? "INTEGER"
  : /_(at|time)$/.test(c) ? "TIMESTAMPTZ"
  : "TEXT";
// Where the app writes every day what the migrations would refuse: the live tables
// must differ from them, tests/db-schema.json only holds names.
for (const s of [
  "ALTER TABLE job_cards DROP CONSTRAINT IF EXISTS job_cards_status_check", // cancelling writes CANCELLED
  "ALTER TABLE worker_tokens ALTER COLUMN issued_at TYPE BIGINT", // a sign-in writes milliseconds
]) await sql.unsafe(s);
const have = await columns();
const guessed = [];
for (const [table, live] of Object.entries(LIVE)) {
  const mine = have.get(table);
  const missing = live.filter((c) => !mine?.has(c));
  if (/_archive$/.test(table)) for (const c of have.get(table.replace(/_archive$/, ""))?.keys() ?? []) if (!mine?.has(c) && !missing.includes(c)) missing.push(c);
  if (!missing.length) continue;
  guessed.push(`${mine ? "" : "(whole table) "}${table}: ${missing.map((c) => `${c} ${guess(table, c, have)}`).join(", ")}`);
  if (!mine) await sql.unsafe(`CREATE TABLE "${table}" (${missing.map((c) => `"${c}" ${guess(table, c, have)}${c === "id" ? " PRIMARY KEY" : ""}`).join(", ")}${live.includes("cache_key") ? ", PRIMARY KEY (org_id, cache_key)" : ""})`);
  else for (const c of missing) await sql.unsafe(`ALTER TABLE "${table}" ADD COLUMN "${c}" ${guess(table, c, have)}`);
}
console.log(`\nin the live database but made by no migration and no statement of the app: ${guessed.length} tables`);
for (const g of guessed) console.log(`  ${g}`);
const extra = [];
const types = [];
for (const [table, mine] of await columns()) {
  if (!LIVE[table]) { extra.push(`(whole table) ${table}`); continue; }
  const more = [...mine.keys()].filter((c) => !LIVE[table].includes(c));
  if (more.length) extra.push(`${table}: ${more.join(", ")}`);
  for (const [c, d] of mine) {
    if (LIVE[table].includes(c) && (d === "boolean") !== Boolean(LIVE_BOOLEANS[table]?.includes(c))) types.push(`${table}.${c}: ${d} here`);
  }
}
console.log(`\nmade here, not in the snapshot of the live names: ${extra.length} tables`);
for (const e of extra) console.log(`  ${e}`);
console.log(`\ntrue/false columns that differ from the live list: ${types.length}`);
for (const x of types) console.log(`  ${x}`);

// Empty tables: the seeds of the migrations are not what a test expects to find.
const tables = [...(await columns()).keys()];
const real = (await sql`SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public'`).map((r) => r.t).filter((t) => tables.includes(t));
await sql.unsafe(`TRUNCATE ${real.map((t) => `"${t}"`).join(", ")} RESTART IDENTITY CASCADE`);

// Rows a test puts in by hand name only what matters. For those (hk.fixture is on
// for the test's own connection only) every required column left empty is filled in.
// The app's writes get no such help: a required column it forgets is an error.
await sql.unsafe(`
  CREATE FUNCTION hk_fill() RETURNS trigger LANGUAGE plpgsql AS $fill$
  DECLARE j jsonb;
  BEGIN
    SELECT jsonb_object_agg(e.key, CASE WHEN e.value = '"@new"'::jsonb THEN to_jsonb(gen_random_uuid()::text) ELSE e.value END) INTO j
      FROM jsonb_each(TG_ARGV[0]::jsonb) e WHERE to_jsonb(NEW) -> e.key = 'null'::jsonb;
    IF j IS NOT NULL THEN NEW := jsonb_populate_record(NEW, j); END IF;
    RETURN NEW;
  END $fill$`);
const required = await sql`
  SELECT c.relname AS t, a.attname AS c, y.typcategory AS k, y.typname AS n,
         EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisunique AND a.attnum = ANY (i.indkey)) AS u
    FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace AND s.nspname = 'public'
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND a.attnotnull AND NOT a.attisdropped
    JOIN pg_type y ON y.oid = a.atttypid
   WHERE c.relkind = 'r'`;
// A column with a list of allowed words gets the first of them.
const allowed = new Map();
for (const r of await sql`
  SELECT k.conrelid::regclass::text AS t, a.attname AS c, pg_get_constraintdef(k.oid) AS d FROM pg_constraint k
    JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
   WHERE k.contype = 'c' AND cardinality(k.conkey) = 1`) {
  const word = /= (?:ANY|'|\()/.test(r.d) && !/<>/.test(r.d) && /'([^']*)'/.exec(r.d);
  if (word) allowed.set(`${r.t}.${r.c}`, word[1]);
}
const fills = new Map();
for (const r of required) {
  const value = allowed.get(`${r.t}.${r.c}`) ?? (r.n === "json" || r.n === "jsonb" ? {} : r.n === "uuid" ? "@new"
    : r.k === "N" ? 0 : r.k === "B" ? false : r.k === "D" ? "2026-01-01" : r.k === "S" ? (r.u ? "@new" : "") : null);
  if (value === null) continue;
  if (!fills.has(r.t)) fills.set(r.t, {});
  fills.get(r.t)[r.c] = value;
}
for (const [t, f] of fills) {
  await sql.unsafe(`CREATE TRIGGER hk_fill BEFORE INSERT ON "${t}" FOR EACH ROW WHEN (current_setting('hk.fixture', true) = 'on') EXECUTE FUNCTION hk_fill('${JSON.stringify(f).replaceAll("'", "''")}');
    ALTER TABLE "${t}" ENABLE ALWAYS TRIGGER hk_fill`).simple();
}
await sql.end();

await admin`CREATE DATABASE hk_loose TEMPLATE hk_strict`;
const loose = connect("hk_loose");
const keys = await loose`SELECT conrelid::regclass::text AS t, conname AS n FROM pg_constraint WHERE contype = 'f' AND connamespace = 'public'::regnamespace AND conparentid = 0`;
for (const k of keys) await loose.unsafe(`ALTER TABLE ${k.t} DROP CONSTRAINT "${k.n}"`);
await loose.end();
await admin.end();
console.log(`\ntemplates ready: ${real.length} tables, ${keys.length} foreign keys`);
