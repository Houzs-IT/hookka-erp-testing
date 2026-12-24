// BUG-2026-12-25-977: a row that can never be written stayed first in the queue
// for good, the write and its "done" mark were two steps, and the replayed
// record got the time of the replay and no company.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { replayAuditDlq } from "../src/api/lib/audit-replay.ts";

const AT = "2026-01-02T03:04:05.000Z";

/** D1-shaped wrapper over in-memory SQLite; batch is one transaction. */
function makeDB({ failDoneMark = false } = {}) {
  const sql = new DatabaseSync(":memory:");
  // The 0080 shape: the first run has to add `attempts` itself.
  sql.exec(`CREATE TABLE audit_dlq (id TEXT PRIMARY KEY, original_payload TEXT NOT NULL, error_message TEXT NOT NULL DEFAULT '', error_kind TEXT NOT NULL DEFAULT 'unknown', attempted_at TEXT NOT NULL, replayed_at TEXT)`);
  sql.exec(`CREATE TABLE audit_events (id TEXT PRIMARY KEY, actorUserId TEXT, actorUserName TEXT, actorRole TEXT, resource TEXT, resourceId TEXT, action TEXT, beforeJson TEXT, afterJson TEXT, source TEXT, ipAddress TEXT, userAgent TEXT, ts TEXT DEFAULT CURRENT_TIMESTAMP, orgId TEXT)`);
  sql.exec(`CREATE TABLE job_card_events (id TEXT PRIMARY KEY, jobCardId TEXT, productionOrderId TEXT, eventType TEXT, payload TEXT, actorUserId TEXT, actorName TEXT, source TEXT, ts TEXT)`);
  const stmt = (text, binds = []) => {
    const q = () => sql.prepare(text.replace("ADD COLUMN IF NOT EXISTS", "ADD COLUMN"));
    return {
      bind: (...b) => stmt(text, b),
      all: async () => ({ results: q().all(...binds) }),
      first: async () => q().get(...binds) ?? null,
      run: async () => {
        if (failDoneMark && /SET replayed_at/.test(text)) throw new Error("connection lost");
        q().run(...binds);
        return { success: true };
      },
    };
  };
  return {
    sql,
    prepare: (text) => stmt(text),
    batch: async (statements) => {
      sql.exec("BEGIN");
      try {
        for (const s of statements) await s.run();
        sql.exec("COMMIT");
      } catch (e) {
        sql.exec("ROLLBACK");
        throw e;
      }
    },
  };
}

function park(db, id, payload, kind = "audit_events.insert_failed", at = AT) {
  db.sql.prepare("INSERT INTO audit_dlq (id, original_payload, error_kind, attempted_at) VALUES (?, ?, ?, ?)")
    .run(id, JSON.stringify(payload), kind, at);
}
const audit = (id, extra = {}) => ({ id, resource: "sales-orders", resourceId: "so-1", action: "update", ...extra });
const all = (db, table) => db.sql.prepare(`SELECT * FROM ${table}`).all();
const dlq = (db, id) => db.sql.prepare("SELECT * FROM audit_dlq WHERE id = ?").get(id);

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
  await ensureColumn(db);
  park(db, "d1", [{ jobCardId: "jc", productionOrderId: "po", eventType: "SCAN" }], "job_card_events.batch_failed");
  await replayAuditDlq(db);
  assert.equal(all(db, "job_card_events")[0].ts, AT);
});

test("an insert that fails is not marked done and counts an attempt", async () => {
  const db = makeDB();
  await ensureColumn(db);
  db.sql.exec("DROP TABLE audit_events");
  park(db, "d1", audit("aud-1"));
  const res = await quiet(() => replayAuditDlq(db));
  assert.equal(res.failed, 1);
  assert.equal(dlq(db, "d1").replayed_at, null);
  assert.equal(dlq(db, "d1").attempts, 1);
});

test("rows that used up their tries do not block a good one", async () => {
  const db = makeDB();
  await ensureColumn(db);
  for (let i = 0; i < 100; i++) park(db, `bad-${i}`, {}, "nope", "2025-01-01T00:00:00.000Z");
  db.sql.exec("UPDATE audit_dlq SET attempts = 10");
  park(db, "good", audit("aud-1"));
  const res = await replayAuditDlq(db);
  assert.equal(res.replayed, 1);
  assert.equal(res.parkedCount, 100);
});

test("when the done mark fails, the record is not written either", async () => {
  const db = makeDB({ failDoneMark: true });
  await ensureColumn(db);
  park(db, "d1", audit("aud-1"));
  const res = await quiet(() => replayAuditDlq(db));
  assert.equal(res.failed, 1);
  assert.equal(all(db, "audit_events").length, 0);
});

test("an unknown kind counts an attempt and the others go through", async () => {
  const db = makeDB();
  await ensureColumn(db);
  park(db, "odd", {}, "something.else", "2025-01-01T00:00:00.000Z");
  park(db, "good", audit("aud-1"));
  const res = await quiet(() => replayAuditDlq(db));
  assert.deepEqual([res.replayed, res.failed], [1, 1]);
  assert.equal(dlq(db, "odd").attempts, 1);
});

// The self-apply runs once per process, so later databases get the column here.
async function ensureColumn(db) {
  db.sql.exec("ALTER TABLE audit_dlq ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0");
}
