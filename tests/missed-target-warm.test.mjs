// The first viewer of the day waited for the department-revenue query inline and
// the request timed out (prod 24 Dec: missed-target, no answer within 45 s).
// The 5-minute warm-up job computes it, and the stored answer lasts the day.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("after a warm-up, a viewer reads the stored answer and runs no query", async () => {
  const { warmMissedTarget } = await import("../src/api/routes/dashboard-overview.ts");
  let queries = 0;
  const statement = {
    bind: () => statement,
    all: async () => ({ results: [] }),
    run: async () => ({}),
    first: async () => null,
  };
  const DB = {
    prepare: (sql) => {
      if (/per_po_dept/.test(sql)) queries++;
      return statement;
    },
    batch: async () => [],
    exec: async () => {},
  };
  const store = new Map();
  const ttls = [];
  const pending = [];
  const c = {
    var: { DB },
    env: {
      SESSION_CACHE: {
        get: async (k) => (store.has(k) ? JSON.parse(store.get(k)) : null),
        put: async (k, v, o) => void (store.set(k, v), ttls.push(o.expirationTtl)),
        delete: async () => {},
      },
    },
    executionCtx: { waitUntil: (p) => void pending.push(p) },
  };

  await warmMissedTarget(c, "hookka");
  await Promise.all(pending);
  assert.equal(queries, 1);
  assert.deepEqual(ttls, [86_400]);

  await warmMissedTarget(c, "hookka");
  assert.equal(queries, 1);

  // Past its 30 minutes: a background refresh is cancelled 30 s after the
  // response, so the warm-up job must finish the query before it replies.
  const [key, raw] = [...store][0];
  const expire = () => store.set(key, JSON.stringify({ ...JSON.parse(raw), soft: 0 }));
  expire();
  pending.length = 0;
  await warmMissedTarget(c, "hookka", { awaitStale: true });
  assert.equal(queries, 2);
  assert.equal(pending.length, 0);
  assert.ok(JSON.parse(store.get(key)).soft > Date.now());

  // A viewer still gets the stored answer at once.
  expire();
  await warmMissedTarget(c, "hookka");
  assert.equal(pending.length, 1);
});

test("the warm-lists job warms it", () => {
  const worker = readFileSync(new URL("../src/api/worker.ts", import.meta.url), "utf8");
  const job = worker.slice(worker.indexOf('"/api/internal/warm-lists"'), worker.indexOf('"/api/internal/process-email-outbox"'));
  assert.match(job, /await warmMissedTarget\(c, DEFAULT_ORG_ID, \{ awaitStale: true, onBuild \}\)/);
});
