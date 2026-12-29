// fewTrips and joinedBatch (db-reads.ts) on real Postgres: what a write changes is asked
// again, joined writes keep their order, and a refused save leaves nothing behind.
import assert from "node:assert/strict";
import test from "node:test";
import { fewTrips, joinedBatch } from "../../src/api/lib/db-reads.ts";
import { pgDatabase } from "./_pg-d1.mjs";

function shop() {
  const db = pgDatabase();
  db.raw.exec(`CREATE TABLE crates (id TEXT PRIMARY KEY, qty INTEGER);
    CREATE TABLE lids (id TEXT PRIMARY KEY, qty INTEGER);
    CREATE TABLE labels (id TEXT PRIMARY KEY, crate_id TEXT, turn INTEGER);
    CREATE SEQUENCE turn;
    INSERT INTO crates VALUES ('c1', 1), ('c2', 2);
    INSERT INTO lids VALUES ('l1', 1)`);
  const sent = [];
  const { batch } = db;
  db.batch = (list) => (sent.push(list.length), batch.call(db, list));
  const asked = [];
  const { prepare } = db;
  db.prepare = (sql) => (sql.includes("json_agg") && asked.push(sql), prepare.call(db, sql));
  return { db, few: fewTrips(db), sent, asked };
}
const qty = (db, id) => db.prepare("SELECT qty FROM crates WHERE id = ?").bind(id).first().then((r) => Number(r.qty));

test("a question is asked once, until its table is written", async () => {
  const { few, asked } = shop();
  assert.deepEqual([await qty(few, "c1"), await qty(few, "c1")], [1, 1]);
  assert.equal(asked.length, 1);
  await few.prepare("UPDATE lids SET qty = 5 WHERE id = ?").bind("l1").run();
  await qty(few, "c1");
  assert.equal(asked.length, 1, "another table's write keeps the answer");
  await few.prepare("UPDATE crates SET qty = 7 WHERE id = ?").bind("c1").run();
  assert.equal(await qty(few, "c1"), 7);
  await joinedBatch(few, [few.prepare("UPDATE crates SET qty = 8 WHERE id = ?").bind("c1")]);
  assert.equal(await qty(few, "c1"), 8);
});

test("a write that hands back rows is sent every time, and its table is asked again", async () => {
  const { few } = shop();
  const add = () => few.prepare("UPDATE crates SET qty = qty + 1 WHERE id = ? RETURNING qty").bind("c1").first();
  assert.equal(await qty(few, "c1"), 1);
  assert.deepEqual([Number((await add()).qty), Number((await add()).qty)], [2, 3]);
  assert.equal(await qty(few, "c1"), 3);
});

test("a reader that changes its rows does not change them for the next", async () => {
  const { few } = shop();
  const list = few.prepare("SELECT id, qty FROM crates ORDER BY id");
  (await list.all()).results[0].qty -= 1;
  assert.equal((await list.all()).results[0].qty, 1);
  const one = few.prepare("SELECT qty FROM crates WHERE id = 'c1'");
  (await one.first()).qty = 99;
  assert.equal((await one.first()).qty, 1);
});

test("neighbouring writes are one statement, run in the order given", async () => {
  const { db, few, sent } = shop();
  await joinedBatch(few, [
    few.prepare("UPDATE lids SET qty = ? + nextval('turn') WHERE id = ?").bind(100, "l1"),
    few.prepare("INSERT INTO labels (id, crate_id, turn) VALUES (?, ?, nextval('turn'));").bind("a", "c1"),
    few.prepare("UPDATE crates SET qty = ? + nextval('turn') WHERE id = ?").bind(200, "c2"),
  ]);
  assert.deepEqual(sent, [1]);
  assert.equal(Number(db.raw.prepare("SELECT qty FROM lids").all()[0].qty), 101);
  const label = db.raw.prepare("SELECT id, crate_id, turn FROM labels").all()[0];
  assert.deepEqual([label.id, label.crate_id, Number(label.turn)], ["a", "c1", 2]);
  assert.equal(await qty(few, "c2"), 203);
});

test("a write that names a table changed before it goes in its own statement", async () => {
  const { few, sent } = shop();
  await joinedBatch(few, [
    few.prepare("UPDATE crates SET qty = 40 WHERE id = ?").bind("c1"),
    few.prepare("UPDATE lids SET qty = (SELECT qty FROM crates WHERE id = 'c1') WHERE id = ?").bind("l1"),
    few.prepare("UPDATE crates SET qty = qty + 1 WHERE id = ?").bind("c1"),
  ]);
  assert.deepEqual(sent, [2], "the third may join the second: a part sees the rows as they were");
  assert.equal(Number((await few.prepare("SELECT qty FROM lids").first()).qty), 40);
  assert.equal(await qty(few, "c1"), 41);
});

test("a guard between writes stays in its place, and a refusal undoes everything", async () => {
  const { few } = shop();
  assert.equal(await qty(few, "c1"), 1);
  await assert.rejects(
    joinedBatch(few, [
      few.prepare("UPDATE crates SET qty = 9 WHERE id = ?").bind("c1"),
      few.prepare("SELECT 1 / CASE WHEN EXISTS (SELECT 1 FROM crates WHERE id = ? AND qty = 1) THEN 1 ELSE 0 END AS ok").bind("c1"),
      few.prepare("UPDATE lids SET qty = 9").bind(),
    ]),
    /division by zero/,
  );
  assert.equal(await qty(few, "c1"), 1);
});

test("the office's own handle saves with an ordinary batch", async () => {
  const { db, sent } = shop();
  await joinedBatch(db, ["crates", "lids"].map((t) => db.prepare(`UPDATE ${t} SET qty = ? WHERE id = ?`).bind(9, "c1")));
  assert.deepEqual(sent, [2]);
});

test("a database that cannot join is left alone", () => {
  const plain = { prepare() {}, batch() {} };
  assert.equal(fewTrips(plain), plain);
});
