// The database check before a release (scripts/check-schema-applied.mjs): what
// the migration files promise, what counts as missing, and that a check which
// could not run is never green.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { compareSchema, expectedSchema, selfCreated } from "../scripts/lib/schema-applied.mjs";

const migrate = (...sqls) => expectedSchema(sqls.map((sql, i) => ({ name: `${i + 1}.sql`, sql })));
const columns = (schema, table) => [...schema.get(table).columns.keys()].sort();
const rows = (tables) =>
  Object.entries(tables).flatMap(([table_name, cs]) => cs.map((column_name) => ({ table_name, column_name })));
const nothing = selfCreated([]);
const names = (list) => list.map((x) => x.name);

test("CREATE TABLE gives its columns, not its constraints or comments", () => {
  const s = migrate(`
    -- CREATE TABLE ghost (a TEXT);
    CREATE TABLE IF NOT EXISTS public.orders (
      id TEXT PRIMARY KEY, total NUMERIC(14,2) DEFAULT 0, note TEXT DEFAULT 'a, b); DROP TABLE orders;',
      CONSTRAINT c CHECK (total >= 0), UNIQUE (id, note), FOREIGN KEY (id) REFERENCES x(id)
    );`);
  assert.deepEqual([...s.keys()], ["orders"]);
  assert.deepEqual(columns(s, "orders"), ["id", "note", "total"]);
});

test("a column added and then dropped is not expected", () => {
  const s = migrate(
    "CREATE TABLE t (id TEXT);",
    "ALTER TABLE t ADD COLUMN IF NOT EXISTS a TEXT, ADD b INTEGER;",
    "ALTER TABLE t DROP COLUMN IF EXISTS a;",
  );
  assert.deepEqual(columns(s, "t"), ["b", "id"]);
});

test("renames are followed, dropped tables are forgotten", () => {
  const s = migrate(
    "CREATE TABLE t (oldname TEXT); CREATE TABLE gone (id TEXT);",
    "ALTER TABLE t RENAME COLUMN oldname TO new_name; ALTER TABLE t RENAME CONSTRAINT a TO b;",
    "ALTER TABLE t RENAME TO t2; DROP TABLE IF EXISTS gone CASCADE;",
    "ALTER TABLE IF EXISTS gone ADD COLUMN x TEXT;",
  );
  assert.deepEqual([...s.keys()], ["t2"]);
  assert.deepEqual(columns(s, "t2"), ["new_name"]);
});

test("names are compared the way Postgres stores them", () => {
  const s = migrate('CREATE TABLE T ("dueDate" TEXT, sentAt TEXT);');
  assert.deepEqual(columns(s, "t"), ["dueDate", "sentat"]);
  const missing = compareSchema(s, rows({ t: ["duedate", "sentat"] }), nothing);
  assert.deepEqual(names(missing.breaks), ["t.dueDate"]);
});

test("a later CREATE TABLE IF NOT EXISTS adds nothing", () => {
  const s = migrate("CREATE TABLE t (a TEXT);", "CREATE TABLE IF NOT EXISTS t (a TEXT, b TEXT);");
  assert.deepEqual(columns(s, "t"), ["a"]);
});

test("missing and created by nothing stops; self-created is a note", () => {
  const expected = migrate(
    "CREATE TABLE made (id TEXT, extra TEXT); CREATE TABLE forgotten (id TEXT);",
    "CREATE TABLE t (id TEXT); ALTER TABLE t ADD COLUMN healed TEXT, ADD COLUMN listed TEXT, ADD COLUMN ocr_rules TEXT, ADD COLUMN lost TEXT;",
  );
  const self = selfCreated(
    [{
      name: "a.ts",
      text: `
        const TABLE = "made";
        export async function ensure(db) {
          await db.prepare(\`CREATE TABLE IF NOT EXISTS \${TABLE} (id TEXT)\`).run();
          await db.prepare("ALTER TABLE t ADD COLUMN IF NOT EXISTS healed TEXT").run();
          await db.prepare("ALTER TABLE t ADD COLUMN IF NOT EXISTS ocrRules TEXT").run();
          for (const col of ["listed TEXT"]) await db.prepare(\`ALTER TABLE t ADD COLUMN IF NOT EXISTS \${col}\`).run();
          // ALTER TABLE t ADD COLUMN IF NOT EXISTS lost TEXT
        }`,
    }],
    { ocrRules: "ocr_rules" },
  );
  const result = compareSchema(expected, rows({ t: ["id"] }), self);
  assert.deepEqual(names(result.breaks), ["forgotten", "made.extra", "t.lost"]);
  assert.deepEqual(names(result.notes), ["made", "t.healed", "t.listed", "t.ocr_rules"]);
});

test("CREATE TABLE IF NOT EXISTS in the code does not add a column to a table that is there", () => {
  const self = selfCreated([{ name: "a.ts", text: 'db.prepare("CREATE TABLE IF NOT EXISTS t (id TEXT, b TEXT)")' }]);
  const result = compareSchema(migrate("CREATE TABLE t (id TEXT, b TEXT);"), rows({ t: ["id"] }), self);
  assert.deepEqual(names(result.breaks), ["t.b"]);
});

test("only names from the migration files come back", () => {
  const result = compareSchema(migrate("CREATE TABLE t (id TEXT);"), rows({ t: ["id", "only_live"], only_live: ["x"] }), nothing);
  assert.deepEqual(result, { breaks: [], notes: [] });
});

test("no database address is a failure, in every mode", () => {
  for (const flags of [[], ["--report"], ["--dry-run"]]) {
    const run = spawnSync(process.execPath, ["scripts/check-schema-applied.mjs", ...flags], {
      env: { ...process.env, DATABASE_URL: "" },
      encoding: "utf8",
    });
    assert.equal(run.status, 1, flags.join(" "));
    assert.match(run.stderr, /did not run/);
  }
});

test("deploy.yml runs it before publishing a push to main, with the production address", () => {
  const wf = readFileSync(".github/workflows/deploy.yml", "utf8").replace(/\r\n/g, "\n");
  const at = wf.indexOf("node scripts/check-schema-applied.mjs");
  assert.ok(at > 0 && at < wf.indexOf("command: pages deploy dist"), "before publishing");
  const step = wf.slice(wf.lastIndexOf("\n      - ", at), wf.indexOf("\n      - ", at));
  assert.match(step, /if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/);
  assert.match(step, /DATABASE_URL: \$\{\{ secrets\.PROD_DATABASE_URL \}\}/);
  assert.doesNotMatch(step, /continue-on-error|--report/);
});
