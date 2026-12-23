// ---------------------------------------------------------------------------
// mail-waiting-count-read.test.mjs: the Mail Center menu badge must clear once
// I have read the email (YH 2026-11-30: two read test threads kept the badge on 2).
//
// waitingCount() (src/api/lib/mail-reply-guard.ts) counted every open thread
// whose last message is inbound, and never looked at my read row. It now uses
// the same per-person unread rule as the list (myUnreadSql in mail-acks.ts).
// The SQL runs on a real engine (node:sqlite, Node 22+; skips on older Node,
// like notifications-scope.test.mjs).
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import("node:sqlite"));
} catch {
  /* older Node: the case below skips */
}
const needsSqlite = DatabaseSync ? {} : { skip: "node:sqlite requires Node 22+" };

const { waitingCount } = await import("../src/api/lib/mail-reply-guard.ts");

function makeDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE email_threads (id TEXT, org_id TEXT, status TEXT, trashed_at TEXT,
      last_direction TEXT, assigned_to_user_id TEXT, mailbox_address TEXT,
      last_message_at TEXT, unread INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE email_addresses (org_id TEXT, address TEXT, assigned_user_id TEXT, active INTEGER);
    CREATE TABLE mail_thread_reads (org_id TEXT, thread_id TEXT, user_id TEXT, user_name TEXT, read_at TEXT);
  `);
  return {
    raw: db,
    prepare(sql) {
      return {
        bind: (...args) => ({ first: async () => db.prepare(sql).get(...args) ?? null }),
      };
    },
  };
}

test("badge counts only waiting emails I have not read since the last message", needsSqlite, async () => {
  const db = makeDb();
  const thread = db.raw.prepare(
    `INSERT INTO email_threads VALUES (?, 'org', 'open', NULL, 'inbound', NULL, 'yh@hookka.com', ?, ?)`,
  );
  thread.run("t-read", "2026-11-23T03:47:52.000Z", 1);
  thread.run("t-new-since-read", "2026-11-24T09:00:00.000Z", 1);
  thread.run("t-never-opened", "2026-11-25T09:00:00.000Z", 1);
  db.raw.exec(`INSERT INTO email_addresses VALUES ('org', 'yh@hookka.com', 'u-yh', 1)`);
  const read = db.raw.prepare(`INSERT INTO mail_thread_reads VALUES ('org', ?, 'u-yh', 'YH', ?)`);
  read.run("t-read", "2026-11-30T02:00:00.000Z");
  read.run("t-new-since-read", "2026-11-24T08:00:00.000Z");
  // A colleague's read does not clear MY badge.
  db.raw.exec(`INSERT INTO mail_thread_reads VALUES ('org', 't-never-opened', 'u-ann', 'Ann', '2026-11-30T02:00:00.000Z')`);

  // t-read is read after its last message: no longer counted.
  // t-new-since-read got a new message after my read: counted.
  // t-never-opened has no read row and the shared flag says unread: counted.
  assert.equal(await waitingCount(db, "org", "u-yh"), 2);
});
