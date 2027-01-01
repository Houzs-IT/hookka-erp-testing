// A mail whose stored file cannot be read is not sent without it: it waits, goes out
// once the file can be read, and after the last try stands as not sent with the name.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { processOutbox } from "../src/api/lib/email-outbox.ts";

const ENV = { RESEND_API_KEY: "k", RESEND_FROM_EMAIL: "ERP <erp@zz.test>", SUPABASE_PROJECT_REF: "test", SUPABASE_SERVICE_KEY: "test" };

function queue() {
  const sql = new DatabaseSync(":memory:");
  sql.exec(`CREATE TABLE outbox_emails (id TEXT, to_address TEXT, subject TEXT, body_html TEXT, body_text TEXT, status TEXT, attempts INTEGER,
    last_attempt_at TEXT, last_error TEXT, sent_at TEXT, created_at TEXT, payload_json TEXT, org_id TEXT, attachments_json TEXT)`);
  sql.prepare("INSERT INTO outbox_emails (id, to_address, subject, body_html, status, attempts, created_at, attachments_json) VALUES ('m', 'a@zz.test', 's', 'h', 'PENDING', 0, '2026-01-01', ?)")
    .run(JSON.stringify([{ filename: "DO-1.pdf", storagePath: "outbox/m/1-DO-1.pdf", contentType: "application/pdf", sizeBytes: 4 }]));
  const stmt = (q, a = []) => ({
    bind: (...v) => stmt(q, v),
    first: async () => sql.prepare(q).get(...a) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...a) }),
    run: async () => ({ success: true, meta: { changes: Number(sql.prepare(q).run(...a).changes) } }),
  });
  const db = { prepare: (q) => stmt(q), batch: async (l) => Promise.all(l.map((s) => s.run())) };
  return {
    row: () => sql.prepare("SELECT status, last_error FROM outbox_emails").get(),
    async drain() {
      sql.exec("UPDATE outbox_emails SET last_attempt_at = '2026-01-01T00:00:00.000Z' WHERE attempts > 0");
      await processOutbox(db, ENV);
    },
  };
}

function network(t) {
  const state = { fileThere: false, sent: [] };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).includes("resend.com")) {
      state.sent.push(JSON.parse(init.body));
      return Response.json({ id: "1" });
    }
    return state.fileThere ? new Response("%PDF") : new Response("no", { status: 503 });
  });
  return state;
}

test("the mail waits while its file cannot be read, and goes out with it", async (t) => {
  const net = network(t);
  const q = queue();
  await q.drain();
  assert.equal(net.sent.length, 0);
  assert.equal(q.row().status, "RETRYING");
  net.fileThere = true;
  await q.drain();
  assert.equal(q.row().status, "SENT");
  assert.equal(net.sent[0].attachments.length, 1);
});

test("after the last try it stands as not sent, with the file's name", async (t) => {
  const net = network(t);
  const q = queue();
  for (let i = 0; i < 3; i++) await q.drain();
  assert.equal(net.sent.length, 0);
  assert.equal(q.row().status, "FAILED");
  assert.match(q.row().last_error, /^Not sent: its file could not be read \(DO-1\.pdf\)/);
});
