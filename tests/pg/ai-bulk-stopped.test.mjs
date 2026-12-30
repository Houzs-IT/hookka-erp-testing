// A bulk change of the AI that stopped part way: the person who asked for it is
// told once (src/api/lib/mcp-bulk-stopped.ts). Real Postgres, made-up data.
import test from "node:test";
import assert from "node:assert/strict";
import { wholeApp } from "./_app.mjs";
import { pgTestUrl } from "./_url.mjs";
import { SupabaseAdapter } from "../../src/api/lib/supabase-compat.ts";
import { getSql } from "../../src/api/lib/db-pg.ts";
import { ensureActionTables } from "../../src/api/lib/mcp-actions.ts";
import { bulkResultsFor } from "../../src/api/lib/mcp-bulk.ts";
import { ensureNotificationsUserColumn } from "../../src/api/routes/it-support.ts";
import { tellStoppedBulks } from "../../src/api/lib/mcp-bulk-stopped.ts";

const { db } = wholeApp();
const pg = new SupabaseAdapter(getSql(pgTestUrl(db.database)));
const NOW = Date.parse("2026-12-30T04:00:00Z");
const ago = (min) => new Date(NOW - min * 60_000).toISOString();

test("a bulk change that stopped part way is told once, to the person who asked for it", async () => {
  await ensureActionTables(pg);
  await ensureNotificationsUserColumn(pg);
  await bulkResultsFor(pg, "nobody", ["none"]); // makes the table of the rows
  const change = async (id, usedMin, { rows = 3, ran = 1, status = null, lastMin = usedMin } = {}) => {
    const payload = JSON.stringify({ title: `Rename ${id}`, bulkRows: Array.from({ length: rows }, () => ({ module: "products", tier: "high", title: "x" })) });
    await pg.prepare("INSERT INTO mcp_pending_actions (id, token_id, user_id, kind, payload_json, summary, created_at, expires_at, used_at, result_status) VALUES (?, 't', 'u1', 'bulk', ?, 's', ?, ?, ?, ?)")
      .bind(id, payload, ago(usedMin), ago(-60), ago(usedMin), status).run();
    for (let i = 1; i <= ran; i++)
      await pg.prepare("INSERT INTO mcp_bulk_row_results (id, row_no, user_id, record, total, started_at, done_at, row_json) VALUES (?, ?, 'u1', 'P', ?, ?, ?, ?)")
        .bind(id, i, rows, ago(lastMin), ago(lastMin), JSON.stringify({ row: i, record: "P", ok: true, status: 200, text: "" })).run();
  };
  await change("half", 30);
  await change("running", 30, { lastMin: 2 });
  await change("all-ran", 30, { ran: 3 });
  await change("finished", 30, { status: 200 });
  await change("old", 3 * 24 * 60);

  assert.equal(await tellStoppedBulks(pg, NOW), 1);
  const told = (await pg.prepare("SELECT id, message, user_id AS person, org_id AS org FROM notifications").all()).results;
  assert.deepEqual(told.map((r) => ({ ...r })), [{ id: "aihalf-half", message: "1 of 3 rows were done, 2 not yet. Open the approval and press Continue. Rename half", person: "u1", org: "hookka" }]);
  assert.equal(await tellStoppedBulks(pg, NOW + 60_000), 0, "never twice");
});
