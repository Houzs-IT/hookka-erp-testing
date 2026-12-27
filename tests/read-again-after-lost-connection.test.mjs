// A read whose connection broke on the way is asked once more. A write never is:
// the server may have done it already, and asking twice would save it twice.
import test from "node:test";
import assert from "node:assert/strict";
import { SupabaseAdapter, onlyReads } from "../src/api/lib/supabase-compat.ts";

const lost = () => Object.assign(new Error("write CONNECTION_CLOSED db:5432"), { code: "CONNECTION_CLOSED" });

/** A connection that fails with `errors` in turn, then answers. */
function database(...errors) {
  const asked = [];
  const answer = (text) => {
    asked.push(text);
    const e = errors.shift();
    return e ? Promise.reject(e) : Promise.resolve(Object.assign([{ n: 1 }], { count: 1 }));
  };
  const sql = { unsafe: answer, begin: (work) => work({ unsafe: answer }) };
  return { db: new SupabaseAdapter(sql), asked };
}

test("a read is asked once more after its connection broke", async () => {
  for (const how of ["all", "first", "raw"]) {
    const { db, asked } = database(lost());
    const got = await db.prepare("SELECT n FROM t WHERE id = ?").bind(1)[how]();
    assert.ok(got, how);
    assert.equal(asked.length, 2, how);
  }
  const { db, asked } = database(new Error("Network connection lost."));
  assert.deepEqual(await db.prepare("SELECT n FROM t").first(), { n: 1 });
  assert.equal(asked.length, 2);
});

test("a second failure is told, not hidden", async () => {
  const { db, asked } = database(lost(), lost());
  await assert.rejects(db.prepare("SELECT n FROM t").all(), /CONNECTION_CLOSED/);
  assert.equal(asked.length, 2);
});

test("a write is never sent twice after its connection broke", async () => {
  const writes = [
    "INSERT INTO t (n) VALUES (1) RETURNING n",
    "UPDATE t SET n = n + 1 RETURNING n",
    "DELETE FROM t RETURNING n",
    "WITH x AS (INSERT INTO t (n) VALUES (1) RETURNING n) SELECT n FROM x",
  ];
  for (const text of writes) {
    for (const how of ["all", "first", "raw", "run"]) {
      const { db, asked } = database(lost());
      await assert.rejects(db.prepare(text)[how](), /CONNECTION_CLOSED/);
      assert.equal(asked.length, 1, `${how}: ${text}`);
    }
  }
});

test("a mistake in the question is not asked again", async () => {
  const { db, asked } = database(Object.assign(new Error('column "x" does not exist'), { code: "42703" }));
  await assert.rejects(db.prepare("SELECT x FROM t").all(), /does not exist/);
  assert.equal(asked.length, 1);
});

test("what counts as only reading", () => {
  for (const text of [
    "SELECT * FROM t",
    "  select 1;",
    "WITH a AS (SELECT 1 AS n) SELECT n FROM a",
    "SELECT * FROM t WHERE note = 'please update; or delete'",
    "SELECT updated_at, deleted_at, created_at FROM t -- update later",
  ]) assert.equal(onlyReads(text), true, text);
  for (const text of [
    "",
    "INSERT INTO t VALUES (1)",
    "SELECT * FROM t FOR UPDATE",
    "SELECT nextval('s')",
    "SELECT setval('s', 4)",
    "SELECT pg_advisory_xact_lock(1)",
    "SELECT pg_try_advisory_lock(1)",
    "SELECT * INTO copy FROM t",
    "SELECT 1; DELETE FROM t",
    "WITH gone AS (DELETE FROM t RETURNING id) SELECT count(*) FROM gone",
    "CREATE TABLE t (n int)",
  ]) assert.equal(onlyReads(text), false, text);
});
