// Per-worker pack version (owner 2026-12-26): one person clocking in must not
// throw away everybody's stored My Pay / History. A write to one worker's data
// moves only that worker's number (worker_pack_version); a stored copy built
// under another number, or older than ten minutes, is not served.
// The scan routes are in worker-pack-scan-routes.test.mjs, the office ones in
// worker-pack-office-writes.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { bumpAllWorkers, bumpCardWorkers, bumpWorkerPackVer, getWorkerPackVer, withWorkerSnapshot, workersOnCards } from "../src/api/lib/worker-perf.ts";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("history + payslips: tables every worker writes to are not probed, workerId is given", () => {
  const s = read("src/api/routes/worker.ts");
  const block = (name) => s.slice(s.indexOf(`tableName: "${name}"`), s.indexOf("async (db) =>", s.indexOf(`tableName: "${name}"`)));
  for (const page of ["worker_history_snapshot", "worker_payslips_snapshot"]) {
    const b = block(page);
    for (const hot of ["attendance_records", "working_hour_entries", "job_cards", "piece_pics", "production_orders", "payroll_hour_deductions", "worker_nonprod_requests"]) {
      assert.ok(!b.includes(`"${hot}"`), `${page} must not probe ${hot}`);
    }
    assert.match(b, /workerId,/);
  }
  assert.match(block("worker_payslips_snapshot"), /"payslips"/, "a generated payslip still shows at once");
  // Dozens of unrelated settings are saved there; workers has no date to probe.
  for (const t of ["kv_config", "workers"]) assert.ok(!block("worker_payslips_snapshot").includes(`"${t}"`), t);
});

// ---------- a small stand-in database (runs without node:sqlite) ----------

function makeDb() {
  const db = {
    vers: new Map(), // "org|worker" -> ver
    snaps: new Map(), // cache_key -> stored row
    probe: { t: "2026-01-01T00:00:00Z", n: 1 },
    writes: 0,
    bumps: 0,
    failOn: null,
    prepare(sql) {
      let args = [];
      const guard = () => { if (db.failOn?.test(sql)) throw new Error("connection lost"); };
      const st = {
        bind: (...a) => ((args = a), st),
        async first() { return (await st.all()).results[0] ?? null; },
        async all() {
          guard();
          if (sql.includes("SUM(ver) AS ver FROM worker_pack_version")) {
            const found = [...new Set(args.slice(1))].map((w) => db.vers.get(`${args[0]}|${w}`)).filter((v) => v !== undefined);
            // As Postgres: a bigint comes back as text, and a sum over nothing is null.
            return { results: [{ ver: found.length ? String(found.reduce((a, b) => a + b, 0)) : null }] };
          }
          if (sql.includes("FROM wp_test WHERE org_id")) return { results: db.snaps.has(args[1]) ? [db.snaps.get(args[1])] : [] };
          if (sql.includes('table_name AS "tableName"')) return { results: [{ tableName: "workers", columnName: "updated_at" }] };
          if (sql.includes("MAX(")) return { results: [db.probe] };
          if (sql.includes("FROM job_cards")) return { results: [{ pic1Id: "w1", pic2Id: null }] };
          if (sql.includes("FROM piece_pics")) return { results: [{ pic1_id: "w1", pic2_id: "w2" }, { pic1Id: "", pic2Id: "w3" }] };
          return { results: [] };
        },
        async run() {
          guard();
          if (sql.includes("INSERT INTO worker_pack_version")) {
            db.bumps++;
            for (let i = 0; i < args.length; i += 2) {
              const k = `${args[i]}|${args[i + 1]}`;
              db.vers.set(k, (db.vers.get(k) ?? 0) + 1);
            }
          } else if (sql.includes("INSERT INTO wp_test")) {
            db.writes++;
            const [, key, data, built_from, built_at, source_rows, pack_ver] = args;
            db.snaps.set(key, { data, built_from, built_at, source_rows, pack_ver });
          }
          return {};
        },
      };
      return st;
    },
  };
  return db;
}
const opts = { tableName: "wp_test", sourceTables: ["workers"], orgId: "o", cacheKey: "k1", workerId: "w1" };
/** Opens the page; the answer counts how often it was worked out. */
function page(db, more = {}) {
  let n = 0;
  return () => withWorkerSnapshot(db, { ...opts, ...more }, async () => ({ n: ++n }));
}
const age = (db, key, minutes) => { db.snaps.get(key).built_at = new Date(Date.now() - minutes * 60_000).toISOString(); };

test("a bump counts per worker, once per person, in one statement", async () => {
  const db = makeDb();
  assert.equal(await getWorkerPackVer(db, "o", "w1"), 0);
  await bumpWorkerPackVer(db, "o", ["w1"]);
  await bumpWorkerPackVer(db, "o", ["w1", "w1", null, undefined, "", "w2"]);
  assert.equal(await getWorkerPackVer(db, "o", "w1"), 2);
  assert.equal(await getWorkerPackVer(db, "o", "w2"), 1);
  assert.equal(db.bumps, 2);
  await bumpWorkerPackVer(db, "o", [null, ""]);
  assert.equal(db.bumps, 2, "nobody to bump, nothing written");
});

test("a bump that fails never fails the write that caused it", async () => {
  const db = makeDb();
  db.failOn = /INSERT INTO worker_pack_version/;
  await bumpWorkerPackVer(db, "o", ["w1"]);
});

test("everybody on a card is found on the card and on its pieces, plus who was there before", async () => {
  const db = makeDb();
  assert.deepEqual((await workersOnCards(db, ["jc1"])).sort(), ["w1", "w2", "w3"]);
  await bumpCardWorkers(db, ["jc1"], ["w9"]);
  assert.deepEqual([...db.vers.keys()].sort(), ["hookka|w1", "hookka|w2", "hookka|w3", "hookka|w9"]);
  assert.deepEqual(await workersOnCards(db, []), []);
});

test("a bump retires only that worker's copy, and the new copy replaces the old row", async () => {
  const db = makeDb();
  const mine = page(db);
  const other = page(db, { cacheKey: "k2", workerId: "w9" });
  assert.equal((await mine()).n, 1);
  assert.equal((await mine()).n, 1, "the second opening gets the stored copy");
  await other();
  await bumpWorkerPackVer(db, "o", ["w1"]);
  assert.equal((await mine()).n, 2);
  assert.equal((await mine()).n, 2);
  assert.equal((await other()).n, 1, "the others keep theirs");
  assert.deepEqual([...db.snaps.keys()], ["k1", "k2"], "the key does not carry the number, so rows do not pile up");
});

test("a write while the page is being worked out is seen on the next opening", async () => {
  const db = makeDb();
  let hours = 1;
  const open = () => withWorkerSnapshot(db, opts, async () => {
    const seen = hours;
    if (hours === 1) {
      hours = 2;
      await bumpWorkerPackVer(db, "o", ["w1"]);
    }
    return { hours: seen };
  });
  assert.equal((await open()).hours, 1);
  assert.equal((await open()).hours, 2);
});

test("a setting for everybody retires every copy, also one being worked out at that moment", async () => {
  const db = makeDb();
  let rate = 1;
  const team = { cacheKey: "t", workerId: undefined };
  for (const more of [{}, team]) {
    rate = 1;
    const open = (save) => withWorkerSnapshot(db, { ...opts, orgId: "hookka", ...more }, async () => {
      const seen = rate;
      if (save) { rate = 2; await bumpAllWorkers(db); }
      return { rate: seen };
    });
    assert.equal((await open(true)).rate, 1, "it had read the old setting already");
    assert.equal((await open(false)).rate, 2, "and that answer is not served again");
    const writes = db.writes;
    await open(false);
    assert.equal(db.writes, writes, "the new one is");
  }
});

test("a worker's copy is served for ten minutes at most, also when nobody bumped", async () => {
  const db = makeDb();
  const mine = page(db);
  await mine();
  age(db, "k1", 9);
  assert.equal((await mine()).n, 1);
  age(db, "k1", 11);
  assert.equal((await mine()).n, 2);
  age(db, "k1", -30);
  assert.equal((await mine()).n, 3, "a copy dated in the future would never grow old");
  db.snaps.get("k1").built_at = null;
  assert.equal((await mine()).n, 4, "nor one without a date");
});

test("the number cannot be read: the page is worked out live and no copy is read or written", async () => {
  const db = makeDb();
  const mine = page(db);
  await mine();
  db.failOn = /AS ver FROM worker_pack_version/;
  assert.equal((await mine()).n, 2, "the stored copy might be old, so it is not served");
  assert.equal((await mine()).n, 3);
  assert.equal(db.writes, 1);
  db.failOn = null;
  assert.equal((await mine()).n, 1, "and the good copy was left alone");
});

test("a copy from before the number was kept in the row is not served", async () => {
  const db = makeDb();
  const mine = page(db);
  await mine();
  db.snaps.get("k1").pack_ver = null;
  assert.equal((await mine()).n, 2);
});

test("the stored-copy table is not there: the page still opens", async () => {
  const db = makeDb();
  db.failOn = /wp_test/;
  assert.equal((await page(db)()).n, 1);
});

test("a slow table still retires every copy (a payslip was generated)", async () => {
  const db = makeDb();
  const mine = page(db);
  await mine();
  db.probe = { t: "2999-01-01T00:00:00Z", n: 1 };
  assert.equal((await mine()).n, 2);
});

test("without a worker there is no age limit unless one is given", async () => {
  const db = makeDb();
  const plain = page(db, { workerId: undefined });
  await plain();
  age(db, "k1", 60);
  assert.equal((await plain()).n, 1);
  const team = page(db, { workerId: undefined, cacheKey: "t", maxAgeMs: 5 * 60_000 });
  await team();
  age(db, "t", 4);
  assert.equal((await team()).n, 1);
  age(db, "t", 6);
  assert.equal((await team()).n, 2);
});
