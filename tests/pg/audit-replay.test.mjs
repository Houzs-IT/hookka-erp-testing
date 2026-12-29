// The replay job against real Postgres: its column names come back from the driver in
// another spelling than the query's, so a stand-in database proved nothing (made-up data).
import test from "node:test";
import assert from "node:assert/strict";
import { pgTestUrl } from "./_url.mjs";
import { wholeApp } from "./_app.mjs";

test("a kept activity record is written, and an unreadable one can be read by a person", async () => {
  const { db, call } = wholeApp();
  const { replayAuditDlq, ensureAuditDlq, MAX_ATTEMPTS } = await import("../../src/api/lib/audit-replay.ts");
  const { getSql } = await import("../../src/api/lib/db-pg.ts");
  const { SupabaseAdapter } = await import("../../src/api/lib/supabase-compat.ts");
  const DB = new SupabaseAdapter(getSql(pgTestUrl(db.database)));
  await ensureAuditDlq(DB);
  const put = (id, kind, payload) =>
    DB.prepare("INSERT INTO audit_dlq (id, original_payload, error_message, error_kind, attempted_at) VALUES (?, ?, ?, ?, ?)")
      .bind(id, payload, "made-up reason", kind, "2026-06-04T01:00:00.000Z").run();
  await put("dlq_good", "audit_events.insert_failed", JSON.stringify({ id: "ev_1", resource: "sales-orders", resourceId: "so-1", action: "confirm", source: "ui", orgId: "hookka", ts: "2026-06-04T01:00:00.000Z" }));
  await put("dlq_odd", "job_card.step_failed", JSON.stringify({ step: "labour" }));

  const first = await replayAuditDlq(DB);
  assert.deepEqual([first.pending, first.replayed, first.failed], [2, 1, 1]);
  assert.equal((await DB.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE id = ?").bind("ev_1").first()).n * 1, 1);

  for (let i = 1; i < MAX_ATTEMPTS; i++) await replayAuditDlq(DB);
  const res = await call("GET", "/api/admin/health/given-up-records");
  const { data } = typeof res.json === "function" ? await res.json() : res.body;
  assert.equal(data.length, 1);
  assert.deepEqual([data[0].id, data[0].kind, data[0].error, data[0].contents], ["dlq_odd", "job_card.step_failed", "made-up reason", '{"step":"labour"}']);
});
