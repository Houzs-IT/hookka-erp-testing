// joinedReads (db-reads.ts) on real Postgres: many questions in one statement, the
// same rows as an ordinary read, and one bad question does not take the others along.
import assert from "node:assert/strict";
import test from "node:test";
import { joinedReads } from "../../src/api/lib/db-reads.ts";
import { pgDatabase } from "./_pg-d1.mjs";

function counted() {
  const db = pgDatabase();
  db.raw.exec("INSERT INTO workers (id, emp_no, name, status, basic_salary_sen) VALUES ('w1', 'E1', 'Ann \"A\"', 'ACTIVE', 205000), ('w2', 'E2', 'Bo', 'ACTIVE', NULL)");
  const asked = [];
  const { prepare, batch } = db;
  db.prepare = (sql) => (asked.push(sql), prepare.call(db, sql));
  db.batch = (list) => (asked.push(`batch ${list.length}`), batch.call(db, list));
  return { db, asked: () => asked.filter((s) => s.startsWith("batch") || s.includes("json_agg")) };
}

test("questions of one turn are one statement and give the ordinary rows", async () => {
  const { db, asked } = counted();
  const list = "SELECT id, empNo, name, basicSalarySen FROM workers ORDER BY id";
  const one = "SELECT name FROM workers WHERE id = ?";
  const sum = "SELECT COUNT(*) AS n, SUM(basicSalarySen) AS total FROM workers WHERE status = ?";
  const plain = [(await db.prepare(list).all()).results, await db.prepare(one).bind("w2").first(), await db.prepare(sum).bind("ACTIVE").first()];
  const reads = joinedReads(db);
  const [a, b, c, none, nobody] = await Promise.all([
    reads.prepare(list).all(),
    reads.prepare(one).bind("w2").first(),
    (async () => { await null; await null; return reads.prepare(sum).bind("ACTIVE").first(); })(),
    reads.prepare("SELECT id FROM workers WHERE id = ?;").bind("gone").all(),
    reads.prepare(one).bind("gone").first(),
  ]);
  assert.deepEqual([a.results, b, c].map((x) => JSON.parse(JSON.stringify(x))), JSON.parse(JSON.stringify(plain)));
  assert.deepEqual([none.results, nobody], [[], null]);
  assert.equal(asked().length, 1);
  await reads.prepare(list).all();
  assert.equal(asked().length, 2, "a later turn is its own question");
});

test("a bad question fails alone; what writes or locks goes out as a batch", async () => {
  const { db, asked } = counted();
  const reads = joinedReads(db);
  const [good, bad] = await Promise.allSettled([
    reads.prepare("SELECT id FROM workers ORDER BY id").all(),
    reads.prepare("SELECT no_such_column FROM workers").all(),
  ]);
  assert.deepEqual(good.value.results.map((r) => r.id), ["w1", "w2"]);
  assert.match(String(bad.reason), /no_such_column/);
  const before = asked().length;
  await reads.prepare("SELECT id FROM workers WHERE id = ? FOR UPDATE").bind("w1").first();
  assert.deepEqual(asked().slice(before), ["batch 1"]);
  await reads.prepare("UPDATE workers SET name = 'Cy' WHERE id = ?").bind("w2").run();
  assert.equal((await reads.prepare("SELECT name FROM workers WHERE id = 'w2'").first()).name, "Cy");
});
