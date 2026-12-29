// A server that starts must not wait for, or hold up, a table whose structure is
// already right (BUG-2026-12-27-173843). Another connection reads each table in an
// open transaction here: any ALTER TABLE would wait behind it, and everybody else
// behind the ALTER.
import test from "node:test";
import assert from "node:assert/strict";
import { getSql } from "../../src/api/lib/db-pg.ts";
import { runSelfApply } from "../../src/api/lib/self-apply.ts";
import { DDL_LOCK_WAIT } from "../../src/api/lib/supabase-compat.ts";
import { pgDatabase, STRICT_TABLES } from "./_pg-d1.mjs";
import { pgTestUrl } from "./_url.mjs";

const OUTBOX = [
  "ALTER TABLE outbox_emails ADD COLUMN IF NOT EXISTS attachments_json TEXT",
  "ALTER TABLE outbox_emails DROP CONSTRAINT IF EXISTS outbox_emails_status_check",
  "ALTER TABLE outbox_emails ADD CONSTRAINT outbox_emails_status_check CHECK (status IN ('PENDING','SENDING','RETRYING','SENT','FAILED'))",
];

/** Runs `work` while another connection is in the middle of reading `tables`. */
async function whileRead(db, tables, work) {
  const name = (await db.prepare("SELECT current_database() AS n").first()).n;
  const other = getSql(pgTestUrl(name));
  let finish;
  const reading = other.begin(async (tx) => {
    for (const table of tables) await tx.unsafe(`SELECT 1 FROM ${table} LIMIT 1`);
    await new Promise((done) => {
      finish = done;
    });
  });
  while (!finish) await new Promise((r) => setTimeout(r, 10));
  const from = Date.now();
  try {
    return { got: await work().then(() => null, (e) => e), ms: Date.now() - from };
  } finally {
    finish();
    await reading;
    await other.end();
  }
}

test("a structure that is already right asks for no lock", async () => {
  const db = pgDatabase(STRICT_TABLES);
  await runSelfApply(db, "first", OUTBOX); // makes it right, whatever the template holds
  const { ensureActionTables, _resetActionStoreForTests } = await import("../../src/api/lib/mcp-actions.ts");
  const { ensureDelegationTables, _resetDelegationStoreForTests } = await import("../../src/api/lib/mcp-delegation.ts");
  const { ensurePartialPaymentColumns } = await import("../../src/api/lib/ensure-partial-payment.ts");
  const all = async () => {
    await runSelfApply(db, "again", OUTBOX);
    await ensureActionTables(db);
    await ensureDelegationTables(db);
    await ensurePartialPaymentColumns(db);
    await db.prepare("CREATE INDEX IF NOT EXISTS mcp_pending_actions_user_idx ON mcp_pending_actions (user_id, used_at)").run();
    await db.prepare("ALTER TABLE outbox_emails DROP CONSTRAINT IF EXISTS not_there").run();
  };
  await all();
  _resetActionStoreForTests();
  _resetDelegationStoreForTests();
  const tables = ["outbox_emails", "mcp_pending_actions", "mcp_approval_delegations", "mcp_delegated_decisions", "purchase_invoices", "supplier_payments"];
  const { got, ms } = await whileRead(db, tables, all);
  assert.equal(got, null);
  assert.ok(ms < 2000, `waited ${ms} ms`);
});

test("the statuses the mail queue needs are taken, others still refused", async () => {
  const db = pgDatabase(STRICT_TABLES);
  await db.prepare("ALTER TABLE outbox_emails DROP CONSTRAINT IF EXISTS outbox_emails_status_check").run();
  await db.prepare("ALTER TABLE outbox_emails ADD CONSTRAINT outbox_emails_status_check CHECK (status IN ('PENDING','SENT','FAILED','RETRYING'))").run();
  await runSelfApply(db, "widen", OUTBOX);
  const def = await db
    .prepare("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'outbox_emails_status_check'")
    .first();
  assert.match(def.def, /'SENDING'/);
});

test("a change that is needed gives up its place in the queue after a few seconds", async () => {
  const db = pgDatabase(STRICT_TABLES);
  const add = () => db.prepare("ALTER TABLE outbox_emails ADD COLUMN IF NOT EXISTS brand_new TEXT").run();
  const { got, ms } = await whileRead(db, ["outbox_emails"], add);
  assert.equal(got?.code, "55P03", String(got));
  assert.ok(ms >= parseInt(DDL_LOCK_WAIT, 10) * 1000 - 200 && ms < 9000, `gave up after ${ms} ms`);
  // The next request makes it, and the limit did not stay on the connection.
  await add();
  assert.equal((await db.prepare("SHOW lock_timeout").first()).lock_timeout ?? "0", "0");
  await db.prepare("SELECT brand_new FROM outbox_emails").all();
});
