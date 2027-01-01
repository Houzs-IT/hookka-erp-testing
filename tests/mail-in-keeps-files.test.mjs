// Incoming mail: a file that could not be saved is listed and tried again, a mail without a
// Message-ID is stored once, and conversation and message are saved together or not at all.
// Runs the real ingestInboundEmail on SQLite; Storage is a stub.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { ensureMailSchema, ingestInboundEmail } from "../src/api/routes/mail-center.ts";

console.error = () => {};
let tables = null;
function mailDb({ failMessage = false } = {}) {
  const sql = new DatabaseSync(":memory:");
  for (const s of tables ?? []) sql.exec(s);
  const stmt = (q, args = []) => ({
    bind: (...v) => stmt(q, v),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => {
      if (failMessage && /INSERT INTO email_messages/.test(q)) throw new Error("connection lost");
      return sql.prepare(q).run(...args);
    },
  });
  return {
    sql,
    prepare: (q) => stmt(q),
    async batch(list) {
      sql.exec("BEGIN");
      try {
        for (const s of list) await s.run();
        sql.exec("COMMIT");
      } catch (e) {
        sql.exec("ROLLBACK");
        throw e;
      }
    },
  };
}
const base = mailDb();
await ensureMailSchema(base);
tables = base.sql.prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid").all().map((r) => r.sql);

const ENV = { SUPABASE_PROJECT_REF: "test", SUPABASE_SERVICE_KEY: "test" };
const count = (db, table) => db.sql.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const files = (db) => db.sql.prepare("SELECT filename, storage_path FROM email_attachments ORDER BY filename").all().map((r) => [r.filename, !!r.storage_path]);
const mail = {
  from: "buyer@zz.test",
  deliveredTo: "box@zz.test",
  subject: "Order",
  text: "Two chairs",
  messageId: "<1@zz.test>",
  date: "2026-12-30T01:00:00Z",
  attachments: [
    { filename: "a.pdf", contentType: "application/pdf", contentBase64: btoa("file a") },
    { filename: "b.pdf", contentType: "application/pdf", contentBase64: btoa("the other") },
  ],
};

function storage(t, refuses) {
  const put = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    put.push(String(url));
    return refuses(String(url)) ? new Response("down", { status: 503 }) : Response.json({ Key: "x" });
  });
  return put;
}

test("a file that could not be saved is listed, and saved when the mail comes again", async (t) => {
  const db = mailDb();
  let down = true;
  const put = storage(t, (url) => down && url.includes("b.pdf"));
  await ingestInboundEmail(db, mail, ENV);
  assert.deepEqual(files(db), [["a.pdf", true], ["b.pdf", false]]);
  down = false;
  const before = put.length;
  assert.equal((await ingestInboundEmail(db, mail, ENV)).deduped, true);
  assert.deepEqual(files(db), [["a.pdf", true], ["b.pdf", true]]);
  assert.equal(put.slice(before).filter((u) => u.includes("a.pdf")).length, 0, "a saved file is not sent again");
  const decode = t.mock.method(globalThis, "atob", atob);
  await ingestInboundEmail(db, mail, ENV);
  assert.equal(files(db).length, 2);
  assert.equal(decode.mock.callCount(), 0, "saved files are not even decoded");
});

test("a file left out for its size is listed once", async (t) => {
  const db = mailDb();
  storage(t, () => false);
  const big = { ...mail, attachments: undefined, missingFiles: [{ filename: "plan.pdf", contentType: "application/pdf", sizeBytes: 9_000_000 }] };
  await ingestInboundEmail(db, big, ENV);
  await ingestInboundEmail(db, big, ENV);
  assert.deepEqual(files(db), [["plan.pdf", false]]);
});

test("a mail without a Message-ID is stored once, and a different one is still stored", async () => {
  const db = mailDb();
  const plain = { ...mail, messageId: undefined, attachments: undefined };
  await ingestInboundEmail(db, plain);
  assert.equal((await ingestInboundEmail(db, plain)).deduped, true);
  const undated = { ...plain, date: undefined, subject: "No date" };
  await ingestInboundEmail(db, undated);
  assert.equal((await ingestInboundEmail(db, undated)).deduped, true);
  assert.equal(count(db, "email_messages"), 2);
  await ingestInboundEmail(db, { ...plain, text: "Three chairs" });
  await ingestInboundEmail(db, { ...plain, date: "2026-12-31T01:00:00Z" });
  assert.equal(count(db, "email_messages"), 4);
});

test("when the message cannot be saved, no empty conversation is left", async () => {
  const db = mailDb({ failMessage: true });
  await assert.rejects(ingestInboundEmail(db, mail));
  assert.equal(count(db, "email_threads"), 0);
});
