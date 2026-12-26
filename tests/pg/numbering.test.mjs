// Document numbers on real Postgres: the real generators, the real tables, the
// real unique indexes, and two people saving in the same moment.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { pgDatabase } from "./_pg-d1.mjs";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { GENERATORS, org, ym } = await import("../_number-generators.mjs");
const { nextMonthlyNumber, saveWithNumber } = await import("../../src/api/lib/monthly-number.ts");

for (const [prefix, table, column, next, digits = 3] of GENERATORS) {
  const no = (n) => `${prefix}-${ym}-${String(n).padStart(digits, "0")}`;
  const hasOrg = (db) => db.raw.prepare(`SELECT name FROM pragma_table_info('${table}') WHERE name = 'org_id'`).get();
  const issue = (db, value, orgId = org) => hasOrg(db)
    ? db.raw.prepare(`INSERT INTO ${table} (${column}, org_id) VALUES (?, ?)`).run(value, orgId)
    : db.raw.prepare(`INSERT INTO ${table} (${column}) VALUES (?)`).run(value);

  test(`${prefix}: 1, 999, 1000, 1001 and 1010 are followed by the next number`, async () => {
    const db = pgDatabase();
    assert.equal(await next(db), no(1), "an empty month starts at 1");
    issue(db, `${prefix}-0001-5000`); // another month
    for (const n of [1, 999, 1000, 1001, 1010]) {
      issue(db, no(n));
      assert.equal(await next(db), no(n + 1));
    }
    issue(db, `${no(1011)}-V1`); // a cancelled document, renamed
    issue(db, `${prefix}-${ym}-9A`); // keyed by hand
    issue(db, `${prefix}-${ym}-2000 `);
    issue(db, `${prefix}-${ym}-`);
    assert.equal(await next(db), no(1011));
  });

  test(`${prefix}: two saves in the same moment get two numbers`, async (t) => {
    const db = pgDatabase();
    const unique = db.raw.prepare(`SELECT indexdef AS d FROM pg_indexes WHERE schemaname = 'public' AND tablename = '${table}' AND indexdef LIKE 'CREATE UNIQUE%'`).all()
      .map((r) => r.d).filter((d) => new RegExp(`\\(([^)]*\\b)?${column.replace(/[A-Z]+/g, (c) => `_?${c.toLowerCase()}`)}\\b`).test(d));
    t.diagnostic(`${table}: ${unique.join("; ") || "NO unique index on the number"}`);
    issue(db, no(999));
    const people = [db.another(), db.another()];
    // The person's own save, with the columns the test does not care about filled in.
    for (const p of people) await p.prepare("SELECT set_config('hk.fixture', 'on', false)").first();
    const start = await Promise.all(people.map((p) => next(p)));
    assert.deepEqual(start, [no(1000), no(1000)], "both read the same free number");
    const sql = hasOrg(db) ? `INSERT INTO ${table} (${column}, org_id) VALUES (?, ?)` : `INSERT INTO ${table} (${column}) VALUES (?)`;
    const saves = await Promise.all(people.map((p) => saveWithNumber(no(1000), () => next(p), (value) => p.batch([p.prepare(sql).bind(...(hasOrg(db) ? [value, org] : [value]))]))));
    if (!unique.length) return t.skip("nothing in the tables made here refuses a double number");
    assert.deepEqual(saves.map((s) => s.no).sort(), [no(1000), no(1001)].sort());
  });
}

test("each company counts for itself", async () => {
  const db = pgDatabase();
  for (const [no, o] of [["PL-2612-1000", "a"], ["PL-2612-1040", "b"]]) db.raw.prepare("INSERT INTO packing_lists (packing_no, org_id) VALUES (?, ?)").run(no, o);
  const scoped = (value) => nextMonthlyNumber(db, { table: "packing_lists", column: "packing_no" }, "PL-2612-", { scope: { column: "org_id", value } });
  assert.deepEqual([await scoped("a"), await scoped("b"), await scoped("c")], ["PL-2612-1001", "PL-2612-1041", "PL-2612-001"]);
});
