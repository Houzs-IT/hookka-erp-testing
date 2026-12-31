// ---------------------------------------------------------------------------
// snapshot-swr.test.mjs — withSnapshot() own compute + serve-stale-while-
// revalidate behaviour (the "不卡 / 不爆" hardening, 2026-06-06).
//
// withSnapshot needs a D1Database, so we hand it a tiny SQL-routing mock:
//   • information_schema probe  -> returns updated_at columns for both tables
//   • SELECT MAX(...) AS maxUpdatedAt -> the cross-table freshness watermark
//   • readSnapshot (SELECT ... AS "builtFrom") -> the (optional) prior row
//   • INSERT INTO ... (writeSnapshot) -> recorded, so we can assert write-back
//
// We assert four behaviours:
//   1. cold cache         -> computeFresh runs once, result written back
//   2. no shared waiting  -> a cold read never awaits another request
//   3. SWR + waitUntil     -> stale copy returned instantly, refresh in bg (卡)
//   4. SWR, no runtime     -> falls back to a synchronous recompute (tests)
//   5. fresh cache        -> served as-is, computeFresh never runs
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // Native type-stripping handles it on Node 22+.
}

const { withSnapshot } = await import(
  pathToFileURL(resolve(process.cwd(), "src/api/lib/snapshot.ts")).href
);

const CONFIG = {
  tableName: "production_orders_list_snapshot",
  sourceTables: ["production_orders", "job_cards"],
};

function makeDb({ snapshotRow = null, currentMax = "2030-01-01T00:00:00.000Z", probeDelayMs = 0, probeFails = false } = {}) {
  const writes = [];
  const db = {
    writes,
    probeDone: false,
    prepare(sql) {
      return {
        bind() {
          return this;
        },
        async first() {
          if (sql.includes('"maxUpdatedAt"')) return { maxUpdatedAt: currentMax };
          // readSnapshot is a star select as of 2026-08-02 (v1 named the new
          // source_rows column explicitly and ran DDL on the read path, which
          // took production down). Match either shape.
          if (sql.includes("SELECT * FROM") || sql.includes('"builtFrom"')) {
            return snapshotRow;
          }
          return null;
        },
        async all() {
          if (sql.includes("information_schema")) {
            return {
              results: [
                { tableName: "production_orders", columnName: "updated_at" },
                { tableName: "job_cards", columnName: "updated_at" },
              ],
            };
          }
          // Cross-table freshness probe — UNION of per-table MAX(col)::text AS t.
          // 2026-06-08: the probe now takes the chronological MAX in JS via
          // .all() (was a lexical SQL MAX(t)::first()) — see snapshot-freshness.ts.
          // Hand it the watermark as one per-table row.
          if (sql.includes("AS t")) {
            if (probeDelayMs) await new Promise((r) => setTimeout(r, probeDelayMs));
            db.probeDone = true;
            if (probeFails) throw new Error("probe failed");
            // The probe now also returns COUNT(*) AS n — the only signal that
            // can perceive a DELETE. Echo the snapshot's own count so these
            // SWR cases stay about staleness, not about row counts.
            // `n` is OMITTED unless the fixture opts in: Number(undefined) is
            // NaN, so getSourceSignature reports rowCount null and the count
            // check is skipped. These cases are about staleness, not deletes —
            // the delete behaviour has its own file.
            return {
              results: [
                snapshotRow?.sourceRows === undefined
                  ? { t: currentMax }
                  : { t: currentMax, n: snapshotRow.sourceRows },
              ],
            };
          }
          return { results: [] };
        },
        async run() {
          if (sql.includes("INSERT INTO")) writes.push(sql);
          return {};
        },
      };
    },
  };
  return db;
}

function staleRow(v = "stale") {
  return {
    data: { v },
    builtFrom: "2020-01-01T00:00:00.000Z",
    builtAt: "2020-01-01T00:00:00.000Z",
    refreshCount: 1,
  };
}

test("cold cache → computeFresh runs once and writes back", async () => {
  const db = makeDb({ snapshotRow: null });
  let calls = 0;
  const out = await withSnapshot(
    db,
    CONFIG,
    "org1",
    async () => {
      calls++;
      return { v: "fresh" };
    },
    "k-cold",
  );
  assert.equal(calls, 1);
  assert.deepEqual(out, { v: "fresh" });
  assert.ok(db.writes.length >= 1, "snapshot written back on cold compute");
});

test("no stored copy: nobody waits on another person's request", async () => {
  const db = makeDb({ snapshotRow: null });
  // The first person leaves: their work never ends.
  void withSnapshot(db, CONFIG, "org1", () => new Promise(() => {}), "k-abandoned");
  await new Promise((r) => setTimeout(r, 15));
  const mine = await Promise.race([
    withSnapshot(db, CONFIG, "org1", async () => ({ v: "mine" }), "k-abandoned"),
    new Promise((r) => setTimeout(() => r("stuck"), 300)),
  ]);
  assert.deepEqual(mine, { v: "mine" });
});

test("SWR: one refresh at a time, and a refresh that died is replaced after 30 s", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2030-01-02T00:00:00Z") });
  const db = makeDb({ snapshotRow: staleRow(), currentMax: "2030-01-01T00:00:00.000Z" });
  let calls = 0;
  const fakeC = { env: {}, executionCtx: { waitUntil: () => {} } };
  const read = () =>
    withSnapshot(db, CONFIG, "org1", () => { calls++; return new Promise(() => {}); }, "k-dead", fakeC, {
      staleWhileRevalidate: true,
    });
  assert.deepEqual(await read(), { v: "stale" });
  assert.deepEqual(await read(), { v: "stale" });
  assert.equal(calls, 1, "a second reader starts no second refresh");
  t.mock.timers.tick(31_000);
  assert.deepEqual(await read(), { v: "stale" });
  assert.equal(calls, 2, "the dead refresh no longer blocks a new one");
});

test("SWR + waitUntil: stale copy returned instantly, refreshed in background", async () => {
  const db = makeDb({ snapshotRow: staleRow(), currentMax: "2030-01-01T00:00:00.000Z" });
  let calls = 0;
  let revalidated = 0;
  const bg = [];
  const fakeC = { env: {}, executionCtx: { waitUntil: (p) => bg.push(p) } };
  const out = await withSnapshot(
    db,
    CONFIG,
    "org1",
    async () => {
      calls++;
      return { v: "fresh" };
    },
    "k-swr",
    fakeC,
    { staleWhileRevalidate: true, onRevalidated: () => { revalidated++; } },
  );
  assert.deepEqual(out, { v: "stale" }, "served the stale copy immediately");
  assert.equal(bg.length, 1, "scheduled exactly one background refresh");
  await Promise.all(bg);
  assert.equal(calls, 1, "background recompute ran once");
  assert.equal(revalidated, 1, "onRevalidated fired after the refresh landed");
});

test("SWR requested but no Worker runtime → synchronous recompute", async () => {
  const db = makeDb({ snapshotRow: staleRow(), currentMax: "2030-01-01T00:00:00.000Z" });
  let calls = 0;
  const out = await withSnapshot(
    db,
    CONFIG,
    "org1",
    async () => {
      calls++;
      return { v: "fresh" };
    },
    "k-swr-nort",
    { env: {} }, // no executionCtx
    { staleWhileRevalidate: true },
  );
  assert.equal(calls, 1, "fell back to a synchronous recompute");
  assert.deepEqual(out, { v: "fresh" });
});

test("fresh snapshot → served from cache, computeFresh never runs", async () => {
  const fresh = {
    data: { v: "cached" },
    builtFrom: "2030-06-01T00:00:00.000Z",
    builtAt: "2030-06-01T00:00:00.000Z",
    refreshCount: 5,
  };
  const db = makeDb({ snapshotRow: fresh, currentMax: "2030-01-01T00:00:00.000Z" });
  let calls = 0;
  const out = await withSnapshot(
    db,
    CONFIG,
    "org1",
    async () => {
      calls++;
      return { v: "fresh" };
    },
    "k-fresh",
  );
  assert.equal(calls, 0, "no recompute when the snapshot is fresh");
  assert.deepEqual(out, { v: "cached" });
});

test("shouldStore false → result returned but not written back", async () => {
  const db = makeDb({ snapshotRow: null });
  const out = await withSnapshot(
    db,
    CONFIG,
    "org1",
    async () => ({ v: "partial", ok: false }),
    "k-should-store-no",
    undefined,
    { shouldStore: (d) => d.ok },
  );
  assert.deepEqual(out, { v: "partial", ok: false });
  assert.equal(db.writes.length, 0, "a payload the caller rejects is never saved");
});

test("shouldStore true → written back as usual", async () => {
  const db = makeDb({ snapshotRow: null });
  await withSnapshot(
    db,
    CONFIG,
    "org1",
    async () => ({ v: "whole", ok: true }),
    "k-should-store-yes",
    undefined,
    { shouldStore: (d) => d.ok },
  );
  assert.ok(db.writes.length >= 1);
});

// HK-0225: the freshness probe reads every source table. When the database
// stalls, the copy already stored must still be handed back.
test("SWR: probe slower than its budget → stored copy returned before the probe answers", async () => {
  const db = makeDb({ snapshotRow: staleRow(), probeDelayMs: 120 });
  let calls = 0;
  let revalidated = 0;
  let served;
  const bg = [];
  const fakeC = { env: {}, executionCtx: { waitUntil: (p) => bg.push(p) } };
  const out = await withSnapshot(
    db,
    CONFIG,
    "org1",
    async () => {
      calls++;
      return { v: "fresh" };
    },
    "k-probe-late",
    fakeC,
    {
      staleWhileRevalidate: true,
      probeBudgetMs: 10,
      onRevalidated: () => { revalidated++; },
      onServedStale: (copy) => { served = copy; },
    },
  );
  assert.deepEqual(out, { v: "stale" }, "served the stored copy");
  assert.equal(db.probeDone, false, "did not wait for the probe");
  assert.deepEqual(served, { builtFrom: "2020-01-01T00:00:00.000Z", sourceMax: null });
  await Promise.all(bg);
  assert.equal(db.probeDone, true, "the probe finished in the background");
  assert.equal(calls, 1, "the stale copy was rebuilt once the probe answered");
  assert.equal(revalidated, 1);
});

test("SWR: late probe finds the copy current → no rebuild, onRevalidated still fires", async () => {
  const current = {
    data: { v: "cached" },
    builtFrom: "2030-06-01T00:00:00.000Z",
    builtAt: "2030-06-01T00:00:00.000Z",
    refreshCount: 5,
  };
  const db = makeDb({ snapshotRow: current, probeDelayMs: 120 });
  let calls = 0;
  let revalidated = 0;
  const bg = [];
  const fakeC = { env: {}, executionCtx: { waitUntil: (p) => bg.push(p) } };
  const out = await withSnapshot(
    db,
    CONFIG,
    "org1",
    async () => {
      calls++;
      return { v: "fresh" };
    },
    "k-probe-late-current",
    fakeC,
    { staleWhileRevalidate: true, probeBudgetMs: 10, onRevalidated: () => { revalidated++; } },
  );
  assert.deepEqual(out, { v: "cached" });
  await Promise.all(bg);
  assert.equal(calls, 0, "a current copy is not rebuilt");
  assert.equal(revalidated, 1, "the caller can drop what it cached as possibly stale");
});

test("slow probe with no stored copy → waits for the probe and computes", async () => {
  const db = makeDb({ snapshotRow: null, probeDelayMs: 60 });
  let calls = 0;
  const fakeC = { env: {}, executionCtx: { waitUntil: () => {} } };
  const out = await withSnapshot(
    db,
    CONFIG,
    "org1",
    async () => {
      calls++;
      return { v: "fresh" };
    },
    "k-probe-late-cold",
    fakeC,
    { staleWhileRevalidate: true, probeBudgetMs: 10 },
  );
  assert.equal(db.probeDone, true);
  assert.equal(calls, 1);
  assert.deepEqual(out, { v: "fresh" });
});

test("SWR: late probe fails → no rebuild, onRevalidated still fires", async () => {
  const db = makeDb({ snapshotRow: staleRow(), probeDelayMs: 60, probeFails: true });
  let calls = 0;
  let revalidated = 0;
  const bg = [];
  const fakeC = { env: {}, executionCtx: { waitUntil: (p) => bg.push(p) } };
  const out = await withSnapshot(
    db,
    CONFIG,
    "org1",
    async () => {
      calls++;
      return { v: "fresh" };
    },
    "k-probe-late-fails",
    fakeC,
    { staleWhileRevalidate: true, probeBudgetMs: 10, onRevalidated: () => { revalidated++; } },
  );
  assert.deepEqual(out, { v: "stale" });
  await Promise.all(bg);
  assert.equal(calls, 0);
  assert.equal(revalidated, 1);
});

test("storeBehind: the new data, never the old copy, is answered before the copy is written", async () => {
  const db = makeDb({ snapshotRow: staleRow() });
  const prepare = db.prepare;
  let open;
  const gate = new Promise((r) => { open = r; });
  let written = false;
  db.prepare = (sql) => {
    const stmt = prepare(sql);
    if (!/INSERT INTO/.test(sql)) return stmt;
    const slow = { bind: () => slow, run: async () => { await gate; written = true; return {}; } };
    return slow;
  };
  const bg = [];
  const fakeC = { env: {}, executionCtx: { waitUntil: (p) => bg.push(p) } };
  const out = await withSnapshot(db, CONFIG, "org1", async () => ({ v: "fresh" }), "k-behind", fakeC, { storeBehind: true });
  assert.deepEqual(out, { v: "fresh" });
  assert.equal(written, false);
  assert.equal(bg.length, 1);
  open();
  await Promise.all(bg);
  assert.equal(written, true);
});

test("storeBehind: a copy that cannot be written is only logged", async () => {
  const db = makeDb();
  const prepare = db.prepare;
  db.prepare = (sql) => {
    if (!/INSERT INTO/.test(sql)) return prepare(sql);
    const fail = { bind: () => fail, run: async () => { throw new Error("no room"); } };
    return fail;
  };
  const bg = [];
  const fakeC = { env: {}, executionCtx: { waitUntil: (p) => bg.push(p) } };
  assert.deepEqual(await withSnapshot(db, CONFIG, "org1", async () => ({ v: 1 }), "k-behind-fails", fakeC, { storeBehind: true }), { v: 1 });
  await Promise.all(bg);
});
