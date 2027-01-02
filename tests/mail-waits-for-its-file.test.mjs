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
  let stopped = false;
  const stmt = (q, a = []) => ({
    bind: (...v) => stmt(q, v),
    first: async () => sql.prepare(q).get(...a) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...a) }),
    run: async () => {
      if (stopped && !q.includes("'SENDING', last_attempt_at")) throw new Error("the server stopped");
      return { success: true, meta: { changes: Number(sql.prepare(q).run(...a).changes) } };
    },
  });
  const db = { prepare: (q) => stmt(q), batch: async (l) => Promise.all(l.map((s) => s.run())) };
  return {
    row: () => sql.prepare("SELECT status, attempts, last_error FROM outbox_emails").get(),
    /** The server stopped after the provider had the mail and before the row was marked. */
    stopAfterSending: () => { stopped = true; },
    async drain() {
      sql.exec("UPDATE outbox_emails SET last_attempt_at = '2026-01-01T00:00:00.000Z' WHERE last_attempt_at IS NOT NULL");
      await processOutbox(db, ENV);
      stopped = false;
    },
  };
}

function network(t) {
  const state = { fileThere: false, sent: [], keys: [], answers: [] };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).includes("resend.com")) {
      state.sent.push(JSON.parse(init.body));
      state.keys.push(new Headers(init.headers).get("Idempotency-Key"));
      return (state.answers.shift() ?? (() => Response.json({ id: "1" })))();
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

const status = (code) => () => new Response("no", { status: code });
const timeout = () => { throw new Error("timed out"); };

test("the server stopped after the mail went out, then its file could not be read: the same key again", async (t) => {
  const net = network(t);
  const q = queue();
  net.fileThere = true;
  q.stopAfterSending();
  await q.drain();
  assert.equal(q.row().status, "SENDING");
  net.fileThere = false;
  await q.drain();
  assert.equal(q.row().status, "RETRYING");
  assert.match(q.row().last_error, /may have gone out.*its file could not be read \(DO-1\.pdf\)/);
  net.fileThere = true;
  await q.drain();
  assert.equal(q.row().status, "SENT");
  assert.equal(net.keys.length, 2);
  assert.equal(net.keys[1], net.keys[0], "a new key is a second mail for the customer");
});

test("a mail that may have gone out keeps its key whatever the next try is answered, and gets three tries", async (t) => {
  for (const first of ["stopped", timeout, status(502), status(504), status(520), status(524)]) {
    for (const second of [status(429), status(500), status(503), status(522), timeout]) {
      t.mock.restoreAll();
      const net = network(t);
      const q = queue();
      net.fileThere = true;
      if (first === "stopped") q.stopAfterSending();
      else net.answers.push(first);
      await q.drain();
      const before = q.row().attempts;
      net.answers.push(second, second, second);
      while (q.row().status !== "FAILED" && net.keys.length < 9) await q.drain();
      const name = `${first} then ${second}`;
      assert.equal(new Set(net.keys).size, 1, name);
      // The provider forgets a key (Brevo after 30 minutes): no hours of tries here.
      assert.equal(net.keys.length, 1 + 3 - before, name);
      assert.match(q.row().last_error, /\(key [0-9a-f-]{36}\)/, name);
    }
  }
});

test("a mail the provider refused was not sent: the next try has a new key", async (t) => {
  const net = network(t);
  const q = queue();
  net.fileThere = true;
  net.answers.push(status(503));
  await q.drain();
  await q.drain();
  assert.equal(q.row().status, "SENT");
  assert.notEqual(net.keys[1], net.keys[0]);
});
