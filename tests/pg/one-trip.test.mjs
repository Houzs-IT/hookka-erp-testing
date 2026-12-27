// A question to the database takes one round trip (src/api/lib/pg-one-trip.ts),
// counted on the line between the driver and a real Postgres.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import postgres from "postgres";
import { getSql } from "../../src/api/lib/db-pg.ts";
import { freshReads } from "../../src/api/lib/db-reads.ts";
import { typesKnown } from "../../src/api/lib/pg-one-trip.ts";
import { SupabaseAdapter } from "../../src/api/lib/supabase-compat.ts";
import { closeSync, runSync } from "./_sync.mjs";
import { pgTestUrl } from "./_url.mjs";

const NAME = `t_trips_${process.pid}`;
runSync("postgres", `CREATE DATABASE ${NAME}`);
runSync(NAME, `CREATE TABLE things (id SERIAL PRIMARY KEY, t TEXT, v VARCHAR(40), i INTEGER, big BIGINT, n NUMERIC(14,4), r REAL, d8 DOUBLE PRECISION,
  b BOOLEAN, j JSONB, js JSON, day DATE, at TIMESTAMPTZ, local TIMESTAMP, by BYTEA, list TEXT[], who UUID)`);
const target = new URL(process.env.PG_TEST_URL);

/** A line to Postgres that counts the trips and keeps what was sent. */
const line = { trips: 0, sent: Buffer.alloc(0), asking: false };
const lines = net.createServer((client) => {
  const up = net.connect(Number(target.port || 5432), target.hostname);
  client.on("data", (d) => {
    if (!line.asking) line.trips++;
    line.asking = true;
    line.sent = Buffer.concat([line.sent, d]);
    up.write(d);
  });
  // The answer takes its time, as it does between two cities.
  up.on("data", (d) => setTimeout(() => { line.asking = false; if (!client.destroyed) client.write(d); }, 4));
  for (const [a, b] of [[client, up], [up, client]]) { a.on("error", () => b.destroy()); a.on("close", () => b.destroy()); }
});
await new Promise((ready) => lines.listen(0, "127.0.0.1", ready));
const URL_THROUGH_LINE = (() => { const u = new URL(target); u.hostname = "127.0.0.1"; u.port = String(lines.address().port); return pgTestUrl(NAME, u.href); })();

const open = [];
const client = async () => { const sql = getSql(URL_THROUGH_LINE); open.push(sql); await sql.unsafe("SELECT 1"); return sql; };
/** The driver as it was, with the same settings. */
const plain = postgres(pgTestUrl(NAME), { max: 1, prepare: false, fetch_types: false, onnotice() {}, types: { bigint: { to: 20, from: [20], parse: Number, serialize: String } } });
const sql = await client();
const db = new SupabaseAdapter(sql);

after(async () => {
  await Promise.all([...open, plain].map((c) => c.end({ timeout: 0 }).catch(() => {})));
  lines.close();
  closeSync(NAME);
  runSync("postgres", `DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`);
});

/** Runs `work` and says how many trips it took and which messages it sent (without the driver's "answer now"). */
async function watched(work) {
  Object.assign(line, { trips: 0, sent: Buffer.alloc(0), asking: false });
  const out = await work();
  const messages = [];
  for (let at = 0; at < line.sent.length; at += 1 + line.sent.readUInt32BE(at + 1)) messages.push(line.sent.subarray(at, at + 1 + line.sent.readUInt32BE(at + 1)));
  return { out, trips: line.trips, kinds: messages.map((m) => String.fromCharCode(m[0])).join(""), sent: messages.filter((m) => m[0] !== 72).map((m) => m.toString("latin1")) };
}
const outcome = (p) => p.then((rows) => ({ rows: [...rows] }), (e) => ({ code: e.code, error: e.message }));

test("from the second time on a question with values takes one trip, and sends the same messages", async () => {
  const ask = () => db.prepare("SELECT ? || 'x' AS a, CAST(? AS INTEGER) + 1 AS b, ? AS c").bind("ab", 4, null).first();
  const first = await watched(ask);
  const second = await watched(ask);
  assert.deepEqual(first.out, { a: "abx", b: 5, c: null });
  assert.deepEqual(second.out, first.out);
  assert.equal(first.kinds, "PDHBES");
  assert.equal(second.kinds, "PDBES");
  assert.deepEqual([first.trips, second.trips], [2, 1]);
  assert.deepEqual(second.sent, first.sent);
});

test("every value reaches the table exactly as the plain driver writes it", async () => {
  const day = new Date("2026-12-27T03:04:05.678Z");
  const VALUES = {
    t: ["", "a'b\"c\\", "မြန်မာ 中文", 5, 1.5, true, day, "null", null],
    v: ["short", 12, null, "x".repeat(41)],
    i: [1, "2", -3, 1.5, "", "abc", true, null, 2 ** 40],
    big: [1, "9007199254740993", 12n, null, 1.5],
    n: ["1.23456", 7, 0.1 + 0.2, "NaN", "x"],
    r: [1.1, "2.5"], d8: [0.1, 1e300, "3"],
    b: [true, false, 1, 0, "true", "f", null, "maybe"],
    j: [{ a: [1, "é"] }, "text", '{"a":1}', 5, true, [], [1, 2], null, day], js: [{ z: 1, a: 2 }, "[1]"],
    day: ["2026-12-27", "2026-12-27T20:00:00Z", day, "not a day", new Date(NaN), null, 0],
    at: ["2026-12-27", "2026-12-27 08:00:00+08", day, null, "soon"], local: ["2026-12-27 08:00:00", day],
    by: [new Uint8Array([0, 255, 7]), null], list: ["{a,b}", [], ["a"], null], who: ["6f1c1a52-3f0e-4f6e-9d53-0d4f4d1a2b3c", "nope"],
  };
  for (const [column, values] of Object.entries(VALUES)) {
    const text = `INSERT INTO things (${column}) VALUES ($1) RETURNING ${column}::text AS stored`;
    for (const value of values) {
      const want = await outcome(plain.unsafe(text, [value]));
      for (const time of ["asked first", "known"]) {
        assert.deepEqual(await outcome(sql.unsafe(text, [value])), want, `${column} = ${String(value)} (${time})`);
      }
    }
  }
});

test("questions started together share a trip, and every answer reaches its own question", async () => {
  const ask = (n) => outcome(sql.unsafe("SELECT $1::int AS n, repeat('x', $2) AS filler", [n, 3000]));
  await ask(0);
  const same = await watched(() => Promise.all(Array.from({ length: 40 }, (_, n) => ask(n))));
  // The first answers may arrive while the last questions are still being sent: a
  // few turns, not one per question.
  assert.ok(same.trips <= 5, `${same.trips} trips for 40 questions`);
  assert.deepEqual(same.out.map((o) => o.rows[0].n), Array.from({ length: 40 }, (_, n) => n));

  const KINDS = [
    (n) => ({ go: () => sql.unsafe("SELECT $1::int AS n", [n]), want: { rows: [{ n }] } }),
    (n) => ({ go: () => sql.unsafe("SELECT 10 / $1::int AS n", [n - n]), code: "22012" }),
    (n) => ({ go: () => sql.unsafe("SELECT $1::int AS n", [`${n}x`]), code: "22P02" }),
    (n) => ({ go: () => sql.unsafe("SELECT $1::int AS n", [undefined]), code: "UNDEFINED_VALUE", n }),
    (n) => ({ go: () => sql.unsafe("SELECT $1::timestamptz AS n", ["never"]), error: /Invalid time value/, n }),
    (n) => ({ go: () => sql.unsafe("SELECT $1::timestamptz AS n", [new Date(NaN)]), error: /Invalid time value/, n }),
    (n) => ({ go: () => sql.unsafe("SELECT no_such_column, $1::int AS n", [n]), code: "42703" }),
    (n) => ({ go: () => sql.unsafe(`SELECT ${n} AS n`), want: { rows: [{ n }] } }),
    (n) => ({ go: () => sql.unsafe("SELECT $1::jsonb AS n", [{ n }]), want: { rows: [{ n: { n } }] } }),
    (n) => ({ go: () => sql.unsafe(`SELECT $1::int + ${n} AS n`, [n]), want: { rows: [{ n: 2 * n }] } }),
  ];
  for (let round = 0; round < 6; round++) {
    const asked = Array.from({ length: 150 }, (_, i) => KINDS[(i * 7 + round * 3 + ((i * i) % 5)) % KINDS.length](i + 1));
    const got = await Promise.all(asked.map((a) => outcome(a.go())));
    got.forEach((g, i) => {
      const { want, code, error } = asked[i];
      if (want) assert.deepEqual(g, want, `question ${i}`);
      else if (code) assert.equal(g.code, code, `question ${i}: ${g.error}`);
      else assert.match(g.error ?? "", error, `question ${i}`);
    });
  }
  assert.deepEqual([...(await sql.unsafe("SELECT 7 AS n"))], [{ n: 7 }]);
});

test("a batch that writes: BEGIN, everything at once, COMMIT; all of it or nothing", async () => {
  const add = (t, i) => db.prepare("INSERT INTO things (t, i) VALUES (?, ?)").bind(t, i);
  await db.batch([add("warm", 1)]);
  const three = await watched(() => db.batch([add("a", 1), db.prepare("CREATE TABLE IF NOT EXISTS extra (x INT)"), add("a", 2), db.prepare("SELECT COUNT(*) AS n FROM things WHERE t = 'a'")]));
  assert.equal(three.trips, 3);
  assert.deepEqual(three.out.map((r) => r.meta.changes), [1, 0, 1, 1]);
  assert.deepEqual([...three.out[3].results], [{ n: 2 }]);

  const wrong = await watched(() => outcome(db.batch([add("undone", 1), add("undone", "x"), add("undone", 3)])));
  assert.equal(wrong.out.code, "22P02", "the failure itself, not the ones it caused");
  assert.equal(wrong.trips, 3);
  assert.match((await outcome(db.batch([add("undone", 1), db.prepare("INSERT INTO things (t) VALUES (?)").bind(undefined)]))).error, /UNDEFINED_VALUE/);
  assert.deepEqual(await db.prepare("SELECT COUNT(*) AS n FROM things WHERE t = 'undone'").first(), { n: 0 });
  const status = await db.prepare("SELECT now() = statement_timestamp() AS own").first();
  assert.deepEqual(status, { own: true }, "no transaction stays open");

  // The first batch of a text on a new server instance learns from its first statement.
  const text = `INSERT INTO things (t, big) VALUES (?, ?) /* ${Math.random()} */`;
  const many = await watched(() => db.batch(Array.from({ length: 250 }, (_, i) => db.prepare(text).bind("many", i))));
  assert.ok(many.trips <= 25, `${many.trips} trips for 250 statements`);
  assert.deepEqual(await db.prepare("SELECT COUNT(*) AS n, SUM(big) AS s FROM things WHERE t = 'many'").first(), { n: 250, s: "31125" });
});

test("fresh reads: the whole transaction in one trip", async () => {
  const fresh = freshReads(db);
  const one = (t) => fresh.prepare("SELECT COUNT(*) AS n, now() AS at FROM things WHERE t = ?").bind(t).first();
  await one("a");
  const both = await watched(() => Promise.all([one("a"), one("many")]));
  assert.equal(both.trips, 1);
  assert.equal(both.kinds, "QPDBESPDBESQ", "BEGIN, two questions, COMMIT");
  assert.deepEqual(both.out.map((r) => r.n), [2, 250]);
  assert.equal(+both.out[0].at, +both.out[1].at, "one transaction, one now()");
  const wrong = fresh.prepare("SELECT 1 / (? * 0) AS n").bind(1).first();
  const right = one("a");
  await assert.rejects(wrong, /division by zero/);
  assert.equal((await right).n, 2);
  // Locks and writes keep their own transaction.
  const locked = await watched(() => db.batch([db.prepare("SELECT id FROM things WHERE t = ? ORDER BY id LIMIT 1 FOR UPDATE").bind("a")]));
  assert.equal(locked.trips, 4);
});

test("inside transaction() and allOrNothing() a statement takes one trip too", async () => {
  const add = (h, t) => h.prepare("INSERT INTO things (t) VALUES (?)").bind(t);
  await add(db, "known").run();
  const all = await watched(() => db.allOrNothing(async (h) => { await add(h, "both").run(); await h.batch([add(h, "both"), add(h, "both")]); }));
  assert.equal(all.trips, 4); // BEGIN, one, two together, COMMIT
  const kept = await watched(() => db.transaction(async (h) => { await add(h, "kept").run(); await add(h, "x".repeat(3)).bind().run(); await h.prepare("SELECT 1 / 0").all().catch(() => {}); await add(h, "kept").run(); }));
  assert.equal(kept.out, undefined);
  await assert.rejects(db.allOrNothing(async (h) => { await add(h, "gone").run(); await h.prepare("SELECT 1 / 0").all().catch(() => {}); }));
  const n = async (t) => (await db.prepare("SELECT COUNT(*) AS n FROM things WHERE t = ?").bind(t).first()).n;
  assert.deepEqual([await n("both"), await n("kept"), await n("gone")], [3, 2, 0]);
});

test("the kept texts start over before they fill the memory", async () => {
  const direct = getSql(pgTestUrl(NAME));
  open.push(direct);
  const text = (n) => `SELECT $1::int AS n /* ${n} ${"x".repeat(19_000)} */`;
  for (let n = 0; n < 220; n++) assert.deepEqual(await outcome(direct.unsafe(text(n), [n])), { rows: [{ n }] });
  assert.deepEqual([typesKnown(text(0), [0]), typesKnown(text(219), [0])], [false, true]);
  for (let time = 0; time < 2; time++) assert.deepEqual(await outcome(direct.unsafe(text(0), [7])), { rows: [{ n: 7 }] });
});

test("a column that gets another type is learned again", async () => {
  await sql.unsafe("CREATE TABLE shape (x TEXT)");
  const put = (x) => outcome(sql.unsafe("INSERT INTO shape (x) VALUES ($1) RETURNING x::text AS x", [x]));
  assert.deepEqual([await put('{"a":1}'), await put('{"a":1}')], [{ rows: [{ x: '{"a":1}' }] }, { rows: [{ x: '{"a":1}' }] }]);
  await sql.unsafe("ALTER TABLE shape ALTER COLUMN x TYPE JSONB USING x::jsonb");
  await put("[]"); // written by the old type; its answer names the new one
  assert.deepEqual(await put({ a: 2 }), { rows: [{ x: '{"a": 2}' }] });
});
