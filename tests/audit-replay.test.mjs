// BUG-2026-12-25-977: a row that can never be written stayed first in the queue
// for good, the write and its "done" mark were two steps, and the replayed
// record got the time of the replay and no company.
import test from "node:test";
import assert from "node:assert/strict";
import { MAX_ATTEMPTS, replayAuditDlq } from "../src/api/lib/audit-replay.ts";

const AT = "2026-01-02T03:04:05.000Z";

/**
 * D1-shaped fake that keeps rows (no node:sqlite on the CI Node). batch is one
 * transaction. The select filters and sorts only as far as its SQL asks to.
 */
function makeDB({ failDoneMark = false, failAuditInsert = false } = {}) {
  const tables = { audit_dlq: [], audit_events: [], job_card_events: [] };
  const pending = () => tables.audit_dlq.filter((r) => r.replayed_at === null);
  const run = (text, binds) => {
    const insert = text.match(/INSERT INTO (\w+)\s*\(([^)]*)\)/);
    if (insert) {
      const [, table, list] = insert;
      if (failAuditInsert && table === "audit_events") throw new Error("insert refused");
      const row = Object.fromEntries(list.split(",").map((c, i) => [c.trim(), binds[i]]));
      row.ts ??= "time of the replay";
      if (tables[table].some((r) => r.id === row.id)) {
        if (/ON CONFLICT \(id\) DO NOTHING/.test(text)) return;
        throw new Error("duplicate id");
      }
      tables[table].push(row);
    } else if (/SET replayed_at/.test(text)) {
      if (failDoneMark) throw new Error("connection lost");
      tables.audit_dlq.find((r) => r.id === binds[1]).replayed_at = binds[0];
    } else if (/SET attempts = attempts \+ 1/.test(text)) {
      tables.audit_dlq.find((r) => r.id === binds[0]).attempts += 1;
    }
  };
  const select = (text, binds) => {
    if (!/FROM audit_dlq/.test(text)) return [];
    let rows = pending();
    if (/attempts < \?/.test(text)) rows = rows.filter((r) => r.attempts < binds[0]);
    const byTries = /ORDER BY attempts/.test(text);
    rows.sort((a, b) => (byTries && a.attempts - b.attempts) || a.attempted_at.localeCompare(b.attempted_at));
    // The names the query gives them (the driver never hands back snake_case).
    return rows.slice(0, binds.at(-1)).map((r) => ({ id: r.id, payload: r.original_payload, kind: r.error_kind, at: r.attempted_at, attempts: r.attempts }));
  };
  const stmt = (text, binds = []) => ({
    bind: (...b) => stmt(text, b),
    all: async () => ({ results: select(text, binds) }),
    first: async () => ({ n: pending().filter((r) => r.attempts >= binds[0]).length }),
    run: async () => {
      run(text, binds);
      return { success: true };
    },
  });
  return {
    tables,
    prepare: (text) => stmt(text),
    batch: async (statements) => {
      const before = structuredClone(tables);
      try {
        for (const s of statements) await s.run();
      } catch (e) {
        Object.assign(tables, before);
        throw e;
      }
    },
  };
}

function park(db, id, payload, kind = "audit_events.insert_failed", at = AT, attempts = 0) {
  db.tables.audit_dlq.push({
    id, original_payload: JSON.stringify(payload), error_kind: kind,
    attempted_at: at, replayed_at: null, attempts,
  });
}
const audit = (id, extra = {}) => ({ id, resource: "sales-orders", resourceId: "so-1", action: "update", ...extra });
const all = (db, table) => db.tables[table];
const dlq = (db, id) => db.tables.audit_dlq.find((r) => r.id === id);

async function quiet(fn) {
  const warn = console.warn;
  console.warn = () => {};
  try {
    return await fn();
  } finally {
    console.warn = warn;
  }
}

test("an audit record keeps its original time and company, and is written once", async () => {
  const db = makeDB();
  park(db, "d1", audit("aud-1", { orgId: "org-2" }));
  const first = await replayAuditDlq(db);
  assert.equal(first.replayed, 1);
  const [row] = all(db, "audit_events");
  assert.equal(row.ts, "2026-01-02 03:04:05.000+00");
  assert.equal(row.orgId, "org-2");
  assert.ok(dlq(db, "d1").replayed_at);
  const second = await replayAuditDlq(db);
  assert.equal(second.pending, 0);
  assert.equal(all(db, "audit_events").length, 1);
});

test("job card events keep the original time", async () => {
  const db = makeDB();
  park(db, "d1", [{ jobCardId: "jc", productionOrderId: "po", eventType: "SCAN" }], "job_card_events.batch_failed");
  await replayAuditDlq(db);
  assert.equal(all(db, "job_card_events")[0].ts, AT);
});

test("an insert that fails is not marked done and counts an attempt", async () => {
  const db = makeDB({ failAuditInsert: true });
  park(db, "d1", audit("aud-1"));
  const res = await quiet(() => replayAuditDlq(db));
  assert.equal(res.failed, 1);
  assert.equal(dlq(db, "d1").replayed_at, null);
  assert.equal(dlq(db, "d1").attempts, 1);
});

test("rows that used up their tries do not block a good one", async () => {
  const db = makeDB();
  for (let i = 0; i < 100; i++) park(db, `bad-${i}`, {}, "nope", "2025-01-01T00:00:00.000Z", MAX_ATTEMPTS);
  park(db, "good", audit("aud-1"));
  const res = await replayAuditDlq(db);
  assert.equal(res.replayed, 1);
  assert.equal(res.parkedCount, 100);
});

test("when the done mark fails, the record is not written either", async () => {
  const db = makeDB({ failDoneMark: true });
  park(db, "d1", audit("aud-1"));
  const res = await quiet(() => replayAuditDlq(db));
  assert.equal(res.failed, 1);
  assert.equal(all(db, "audit_events").length, 0);
});

test("an unknown kind counts an attempt and the others go through", async () => {
  const db = makeDB();
  park(db, "odd", {}, "something.else", "2025-01-01T00:00:00.000Z");
  park(db, "good", audit("aud-1"));
  const res = await quiet(() => replayAuditDlq(db));
  assert.deepEqual([res.replayed, res.failed], [1, 1]);
  assert.equal(dlq(db, "odd").attempts, 1);
});
