// Per-worker pack version (owner 2026-12-26): My Pay / History snapshots must
// stop dying on EVERY floor punch. Hot tables leave the table-level probe and
// invalidate through worker_pack_version instead — a write to one worker's
// data bumps only that worker.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

// ---------- structural pins ----------

test("worker-perf: version helpers + key threading exist", () => {
  const s = read("src/api/lib/worker-perf.ts");
  assert.match(s, /CREATE TABLE IF NOT EXISTS worker_pack_version/);
  assert.match(s, /ON CONFLICT \(org_id, worker_id\) DO UPDATE SET ver = worker_pack_version\.ver \+ 1/);
  assert.match(s, /export async function bumpWorkerPackVer/);
  assert.match(s, /export async function getWorkerPackVer/);
  // withWorkerSnapshot folds the worker's version into the cache key…
  assert.match(s, /\$\{opts\.cacheKey\}:wv\$\{ver\}/);
  // …and both the read and the write-back use the folded key.
  assert.match(s, /readWorkerSnapshot\(fresh, opts\.tableName, opts\.orgId, packKey\)/);
  // a failed bump must never fail the write that caused it
  assert.match(s, /\[worker-pack-version\] bump failed/);
});

test("history + payslips snapshots: hot tables out, workerId in", () => {
  const s = read("src/api/routes/worker.ts");
  const hist = s.slice(s.indexOf('tableName: "worker_history_snapshot"'), s.indexOf('tableName: "worker_history_snapshot"') + 900);
  for (const hot of ["attendance_records", "working_hour_entries", "job_cards", "piece_pics", "production_orders"]) {
    assert.ok(!hist.includes(`"${hot}"`), `history sourceTables must not probe hot table ${hot}`);
  }
  assert.match(hist, /workerId,/);
  const pay = s.slice(s.indexOf('tableName: "worker_payslips_snapshot"'), s.indexOf('tableName: "worker_payslips_snapshot"') + 1400);
  for (const hot of ["working_hour_entries", "job_cards"]) {
    assert.ok(!pay.includes(`"${hot}"`), `payslips sourceTables must not probe hot table ${hot}`);
  }
  assert.match(pay, /workerId,/);
  // cold tables that still probe (a generated payslip must surface)
  assert.match(pay, /"payslips"/);
});

test("bump sites cover every hot writer", () => {
  const counts = {
    "src/api/routes/worker.ts": 4, // clock x3 branches + dept-scan
    "src/api/routes/production-orders.ts": 3, // three scan doors
    "src/api/routes/working-hour-entries.ts": 8, // grid create/bulk/edit/deletes + adjustments
    "src/api/routes/workers.ts": 2, // salary history add/remove
    "src/api/routes/payslips.ts": 1, // generate
    "src/api/routes/employee-advances.ts": 1,
    "src/api/routes/payroll-hour-deductions.ts": 2, // dock + undock
  };
  for (const [f, n] of Object.entries(counts)) {
    const got = (read(f).match(/bumpWorkerPackVer(Ctx)?\(/g) || []).length;
    assert.ok(got >= n, `${f}: expected >=${n} bump calls, found ${got}`);
  }
});

// ---------- behavioral: stub DB ----------

function makeDb() {
  const vers = new Map(); // "org|worker" -> ver
  const snaps = new Map(); // cache_key -> row
  const calls = { computeKeysRead: [] };
  function stmt(sql) {
    return {
      bind(...args) {
        return {
          async first() {
            if (sql.includes("SELECT ver FROM worker_pack_version")) {
              const k = `${args[0]}|${args[1]}`;
              return vers.has(k) ? { ver: vers.get(k) } : null;
            }
            if (sql.includes("FROM wp_test WHERE org_id")) {
              calls.computeKeysRead.push(args[1]);
              return snaps.get(args[1]) ?? null;
            }
            if (sql.includes("MAX(")) return { t: "2026-01-01T00:00:00Z", n: 1 };
            return null;
          },
          async all() {
            if (sql.includes('table_name AS "tableName"')) {
              return { results: [{ tableName: "workers", columnName: "updated_at" }] };
            }
            if (sql.includes("MAX(")) return { results: [{ t: "2026-01-01T00:00:00Z", n: 1 }] };
            return { results: [] };
          },
          async run() {
            if (sql.includes("INSERT INTO worker_pack_version")) {
              const k = `${args[0]}|${args[1]}`;
              vers.set(k, (vers.get(k) ?? 0) + 1);
            } else if (sql.includes("INSERT INTO wp_test")) {
              snaps.set(args[1], {
                data: args[2],
                builtFrom: args[3] ?? "2026-01-01T00:00:00Z",
                built_from: args[3] ?? "2026-01-01T00:00:00Z",
                source_rows: 1,
                sourceRows: 1,
              });
            }
            return {};
          },
        };
      },
      // ensure-table path calls .run() with no bind
      async run() { return {}; },
      async first() { return null; },
      async all() { return { results: [] }; },
    };
  }
  return { prepare: stmt, _vers: vers, _snaps: snaps, _calls: calls };
}

test("bump increments per worker and dedups ids", async () => {
  const { bumpWorkerPackVer, getWorkerPackVer } = await import("../src/api/lib/worker-perf.ts");
  const db = makeDb();
  assert.equal(await getWorkerPackVer(db, "o", "w1"), 0);
  await bumpWorkerPackVer(db, "o", ["w1"]);
  assert.equal(await getWorkerPackVer(db, "o", "w1"), 1);
  await bumpWorkerPackVer(db, "o", ["w1", "w1", null, undefined, "w2"]);
  assert.equal(await getWorkerPackVer(db, "o", "w1"), 2, "duplicate ids bump once");
  assert.equal(await getWorkerPackVer(db, "o", "w2"), 1);
});

test("withWorkerSnapshot: cached per version; a bump retires only that worker's copy", async () => {
  const { withWorkerSnapshot, bumpWorkerPackVer } = await import("../src/api/lib/worker-perf.ts");
  const db = makeDb();
  let computes = 0;
  const opts = { tableName: "wp_test", sourceTables: ["workers"], orgId: "o", cacheKey: "k1", workerId: "w1" };
  const compute = async () => ({ n: ++computes });
  const r1 = await withWorkerSnapshot(db, opts, compute);
  assert.equal(r1.n, 1);
  const r2 = await withWorkerSnapshot(db, opts, compute);
  assert.equal(r2.n, 1, "second open serves the stored pack — no recompute");
  assert.ok(db._snaps.has("k1:wv0"), "pack stored under the version-folded key");
  await bumpWorkerPackVer(db, "o", ["w1"]);
  const r3 = await withWorkerSnapshot(db, opts, compute);
  assert.equal(r3.n, 2, "a write to THIS worker recomputes");
  assert.ok(db._snaps.has("k1:wv1"));
  // another worker's key is untouched by w1's bump
  const opts2 = { ...opts, cacheKey: "k2", workerId: "w9" };
  const a = await withWorkerSnapshot(db, opts2, compute);
  const b = await withWorkerSnapshot(db, opts2, compute);
  assert.equal(a.n, b.n, "other workers keep their packs");
});
