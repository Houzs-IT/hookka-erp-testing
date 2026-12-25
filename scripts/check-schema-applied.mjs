// Does the database have every table and column the migration files declare?
//
// Read-only: one SELECT on information_schema. deploy.yml runs it before a push
// to main is published. Migrations are applied by hand, so this is what says
// one was forgotten.
//
// A missing name that the code creates by itself on first use (CREATE TABLE /
// ADD COLUMN IF NOT EXISTS in src/) is a note. A missing name nothing creates
// stops the release.
//
//   DATABASE_URL=... node scripts/check-schema-applied.mjs [--report|--dry-run]
//
//   --report    print everything, exit 0 whatever is missing
//   --dry-run   print what would stop a release, exit 0
//
// No DATABASE_URL is exit 1 in every mode: a check that did not run is not green.
// Only names from migrations-postgres/ are printed, never the address.
import fs from "node:fs";
import path from "node:path";
import postgres from "postgres";
import { compareSchema, expectedSchema, selfCreated } from "./lib/schema-applied.mjs";

const REPORT = process.argv.includes("--report");
const DRY_RUN = process.argv.includes("--dry-run");
const DIR = "migrations-postgres";
const FIX = "Apply the pending migrations: `npm run db:migrate:supabase:dry`, then `npm run db:migrate:supabase` (see migrations-postgres/README.md).";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("::error::Schema check did not run: DATABASE_URL is empty. Give it the database address (in CI: the PROD_DATABASE_URL secret).");
  process.exit(1);
}

const files = fs.readdirSync(DIR).filter((f) => f.endsWith(".sql")).sort()
  .map((name) => ({ name, sql: fs.readFileSync(path.join(DIR, name), "utf8") }));
const sources = fs.readdirSync("src", { recursive: true })
  .filter((f) => /\.(ts|tsx|mjs|js)$/.test(f))
  .map((f) => ({ name: f, text: fs.readFileSync(path.join("src", f), "utf8") }));
const renames = JSON.parse(fs.readFileSync("src/api/lib/column-rename-map.json", "utf8"));
const expected = expectedSchema(files);
const self = selfCreated(sources, renames);

let rows;
let sql;
try {
  sql = postgres(url, { ssl: "require", max: 1, idle_timeout: 4, connect_timeout: 20, prepare: false });
  rows = await sql`SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public'`;
} catch (err) {
  // Only the code: a driver message can carry the host name.
  const reason = `Schema check did not run: the database could not be read (${err?.code ?? err?.name ?? "error"}).`;
  console.error(`::${REPORT || DRY_RUN ? "warning" : "error"}::${reason}`);
  process.exit(REPORT || DRY_RUN ? 0 : 1);
} finally {
  await sql?.end({ timeout: 5 }).catch(() => {});
}

const { breaks, notes } = compareSchema(expected, rows, self);
const columns = [...expected.values()].reduce((n, t) => n + t.columns.size, 0);
console.log(`Checked ${expected.size} tables and ${columns} columns declared by ${files.length} migration files.`);
if (REPORT) {
  console.log(`\nMissing, and the code creates them on first use (${notes.length}):`);
  for (const n of notes) console.log(`  - ${n.name}  (${n.file})`);
}

if (!breaks.length) {
  console.log(notes.length ? `OK. ${notes.length} missing name(s) will be created by the code on first use.` : "OK. Nothing is missing.");
  process.exit(0);
}

console.log(`\nMissing, and nothing creates them (${breaks.length}):`);
for (const b of breaks) console.log(`  - ${b.name}  (${b.file})`);
const fail = !REPORT && !DRY_RUN;
console.log(`\n::${fail ? "error" : "warning"}::The database is missing ${breaks.length} name(s) the migration files declare. ${FIX}`);
process.exit(fail ? 1 : 0);
