// A query that fails (a cancelled 120 s statement, for example) must still count
// in the request's database time and in the slow-query list. Before this, the
// longest failures showed as ~0 s of database time (BUG-2026-12-25-155129).
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* native type-stripping handles the .ts import */
}

const WAIT_MS = 150; // over the 100 ms slow-query line
const SQL = "SELECT * FROM job_cards WHERE id = ?";

function setup(outcome) {
  const settle = () =>
    new Promise((resolve, reject) =>
      setTimeout(() => (outcome instanceof Error ? reject(outcome) : resolve(outcome)), WAIT_MS),
    );
  const stmt = { bind: () => stmt, all: settle, first: settle, run: settle, raw: settle };
  const written = [];
  return {
    db: { prepare: () => stmt, batch: settle },
    timer: { total: 0, count: 0, issued: 0, firstMs: 0 },
    env: { ERP_METRICS: { writeDataPoint: (d) => written.push(d) } },
    slowRows: () => written.filter((d) => d.blobs[0] === "slow_sql"),
  };
}

const calls = {
  all: (db) => db.prepare(SQL).bind("x").all(),
  first: (db) => db.prepare(SQL).bind("x").first(),
  run: (db) => db.prepare(SQL).bind("x").run(),
  raw: (db) => db.prepare(SQL).bind("x").raw(),
  batch: (db) => db.batch([{}, {}]),
};

for (const [name, call] of Object.entries(calls)) {
  for (const fails of [true, false]) {
    test(`${name}: a query that ${fails ? "fails" : "succeeds"} is timed and listed as slow`, async () => {
      const { instrumentD1 } = await import("../src/api/lib/observability.ts");
      const error = new Error("canceling statement due to statement timeout");
      const ok = { results: [], meta: { rows_read: 3 } };
      const s = setup(fails ? error : ok);
      const db = instrumentD1(s.db, "/api/thing", s.timer, s.env);

      if (fails) await assert.rejects(call(db), (e) => e === error);
      else assert.equal(await call(db), ok);

      assert.equal(s.timer.count, 1);
      assert.ok(s.timer.total >= 100, `total ${s.timer.total}`);
      assert.equal(s.timer.firstMs, s.timer.total);
      assert.equal(s.slowRows().length, 1);
      assert.deepEqual(s.slowRows()[0].blobs, ["slow_sql", "/api/thing", name, name === "batch" ? "batch:2" : SQL]);
    });
  }
}
