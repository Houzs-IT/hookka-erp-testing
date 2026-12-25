// BUG-2026-12-25-978: an activity record that could not be written only left a
// console line. It now goes to audit_dlq, which audit-replay.ts writes later.
import test from "node:test";
import assert from "node:assert/strict";
import { emitAudit } from "../src/api/lib/audit.ts";
import { writeChanges } from "../src/api/lib/entity-audit.ts";
import { replayAuditDlq } from "../src/api/lib/audit-replay.ts";

function makeCtx({ eventThrows = false, dlqThrows = false } = {}) {
  const runs = [];
  const DB = {
    prepare: (sql) => {
      const s = {
        binds: [],
        bind: (...b) => ((s.binds = b), s),
        first: async () => null,
        all: async () => ({ results: [] }),
        run: async () => {
          runs.push({ sql, binds: s.binds });
          if (eventThrows && /INSERT INTO audit_events/.test(sql)) throw new Error("boom");
          if (dlqThrows && /INSERT INTO audit_dlq/.test(sql)) throw new Error("boom too");
          return { success: true };
        },
      };
      return s;
    },
    batch: async (statements) => {
      for (const s of statements) await s.run();
    },
  };
  const vars = { userId: "u1", userRole: "STAFF", orgId: "org-2" };
  const c = { var: { DB }, req: { header: () => undefined }, get: (k) => vars[k] };
  return { c, runs };
}

const viaEmit = (c) => emitAudit(c, { resource: "sales-orders", resourceId: "so-1", action: "confirm" });
const viaWatch = (c) =>
  writeChanges(
    c,
    [{ resource: "sales-orders", resourceId: "so-1", action: "update", before: { a: 1 }, after: { a: 2 } }],
    { id: "u1", name: null, role: "STAFF", fromUsers: true },
    "ui",
  );
const dead = (runs) => runs.filter((r) => /INSERT INTO audit_dlq/.test(r.sql));

async function quiet(fn) {
  const { warn, error, log, info } = console;
  console.warn = console.error = console.log = console.info = () => {};
  try {
    return await fn();
  } finally {
    Object.assign(console, { warn, error, log, info });
  }
}

for (const [name, write] of [["emitAudit", viaEmit], ["writeChanges", viaWatch]]) {
  test(`${name}: a failed record is kept with all it needs for replay`, async () => {
    const { c, runs } = makeCtx({ eventThrows: true });
    await quiet(() => write(c));
    const [row, ...rest] = dead(runs);
    assert.equal(rest.length, 0);
    assert.equal(row.binds[3], "audit_events.insert_failed");
    const payload = JSON.parse(row.binds[1]);
    for (const k of ["id", "resource", "action", "source", "orgId", "ts"]) assert.ok(payload[k], k);
    assert.equal(payload.orgId, "org-2");
  });

  test(`${name}: never throws when the queue cannot be written either`, async () => {
    const { c } = makeCtx({ eventThrows: true, dlqThrows: true });
    await quiet(() => assert.doesNotReject(write(c)));
  });

  test(`${name}: a record that was written adds no queue statement`, async () => {
    const { c, runs } = makeCtx();
    await quiet(() => write(c));
    assert.equal(dead(runs).length, 0);
  });
}

test("a kept record replays into one activity record", async () => {
  const { c, runs } = makeCtx({ eventThrows: true });
  await quiet(() => viaEmit(c));
  const [kept] = dead(runs);
  const written = [];
  let done = false;
  const db = {
    prepare: (sql) => {
      const s = {
        binds: [],
        bind: (...b) => ((s.binds = b), s),
        all: async () => ({
          results: /FROM audit_dlq/.test(sql) && !done
            ? [{ id: kept.binds[0], original_payload: kept.binds[1], error_kind: kept.binds[3], attempted_at: kept.binds[4] }]
            : [],
        }),
        first: async () => ({ n: 0 }),
        run: async () => {
          if (/INSERT INTO audit_events/.test(sql)) written.push(s.binds);
          if (/SET replayed_at/.test(sql)) done = true;
          return { success: true };
        },
      };
      return s;
    },
    batch: async (statements) => {
      for (const s of statements) await s.run();
    },
  };
  assert.equal((await replayAuditDlq(db)).replayed, 1);
  await replayAuditDlq(db);
  assert.equal(written.length, 1);
  assert.equal(written[0][0], JSON.parse(kept.binds[1]).id);
  assert.equal(written[0][13], "org-2");
});
