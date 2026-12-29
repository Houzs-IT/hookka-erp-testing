// ---------------------------------------------------------------------------
// content-reports.test.mjs — reporting a message or a person
// (src/api/routes/content-reports.ts). Real SQL on an in-memory SQLite:
// you can only report what you can see, once, a few an hour, and the person
// reported is never told.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // Native type-stripping handles the .ts import without a loader.
}

const { contentReportsWorker, contentReportsOffice, REPORTS_PER_HOUR } = await import("../src/api/routes/content-reports.ts");

function makeDb() {
  const sql = new DatabaseSync(":memory:");
  sql.exec(`
    CREATE TABLE announcements (id TEXT PRIMARY KEY, org_id TEXT, title TEXT, body TEXT, created_by TEXT,
      target_type TEXT, target_dept_codes TEXT, target_worker_ids TEXT, is_active INTEGER, expires_at TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, displayName TEXT, role TEXT, isActive INTEGER, orgId TEXT);
    CREATE TABLE workers (id TEXT PRIMARY KEY, name TEXT, empNo TEXT, departmentCode TEXT, departmentCodes TEXT, status TEXT);
    CREATE TABLE notifications (id TEXT PRIMARY KEY, type TEXT, title TEXT, message TEXT, severity TEXT, is_read INTEGER,
      link TEXT, created_at TEXT, org_id TEXT, user_id TEXT);
    CREATE TABLE assistant_conversations (id TEXT PRIMARY KEY, user_id TEXT, messages TEXT);
    INSERT INTO users VALUES ('boss','boss@x.test','Boss','ADMIN',1,'hookka'), ('poster','p@x.test','Poster','ADMIN',1,'hookka'),
      ('clerk','c@x.test','Clerk','CLERK',1,'hookka');
    INSERT INTO workers VALUES ('w1','Worker One','E1','SEW',NULL,'ACTIVE');
    INSERT INTO announcements (id, org_id, title, body, created_by, target_type, target_dept_codes, target_worker_ids) VALUES ('a-all','hookka','Hello','Words','poster','ALL',NULL,NULL),
      ('a-other','hookka','Hidden','Words','poster','DEPTS','["CUT"]',NULL);
    INSERT INTO assistant_conversations VALUES ('c1','clerk','[{"id":"m1","role":"assistant","blocks":[{"type":"text","text":"An answer"}]}]');
  `);
  sql.exec(readFileSync("migrations-postgres/0280_content_reports.sql", "utf8"));
  const prepare = (text) => {
    let args = [];
    // The route's ensure() calls are no-ops here; the tables are already made.
    const ddl = /^\s*(ALTER TABLE|CREATE (UNIQUE )?INDEX .* ON announcements|CREATE TABLE IF NOT EXISTS announcement)/i.test(text);
    const stmt = {
      bind(...a) { args = a; return stmt; },
      async first() { return ddl ? null : (sql.prepare(text).get(...args) ?? null); },
      async all() { return { results: ddl ? [] : sql.prepare(text).all(...args) }; },
      async run() {
        if (ddl) return { meta: { changes: 0 } };
        return { meta: { changes: Number(sql.prepare(text).run(...args).changes) } };
      },
    };
    return stmt;
  };
  return {
    sql,
    prepare,
    async batch(list) { for (const s of list) await s.run(); return []; },
    rows: (t) => sql.prepare(`SELECT * FROM ${t}`).all(),
  };
}

const env = () => ({ SESSION_CACHE: { get: async () => null, put: async () => {}, delete: async () => {} } });

async function post(app, db, body, { token = "", userId = "" } = {}) {
  const { Hono } = await import("hono");
  const root = new Hono();
  root.use("*", async (c, next) => {
    c.set("DB", db);
    if (userId) {
      c.set("userId", userId);
      c.set("userRole", "ADMIN");
      c.set("orgId", "hookka");
    }
    await next();
  });
  root.route("/", app);
  return root.request("/", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { "x-worker-token": token } : {}) },
    body: JSON.stringify(body),
  }, env());
}

const report = (over) => ({ kind: "announcement", ref: "a-all", about: "message", reason: "rude", note: "", ...over });

test("a report is stored, the administrators are told, the reported person is not", async () => {
  const db = makeDb();
  const res = await post(contentReportsOffice, db, report({ note: "see this" }), { userId: "clerk" });
  assert.equal(res.status, 200);
  const [row] = db.rows("content_reports");
  assert.equal(row.reporter_id, "clerk");
  assert.equal(row.reported_id, "poster");
  assert.equal(row.org_id, "hookka");
  const told = db.rows("notifications").map((n) => n.user_id);
  assert.deepEqual(told, ["boss"]);
});

test("the same report twice is stored and notified once", async () => {
  const db = makeDb();
  await post(contentReportsOffice, db, report(), { userId: "clerk" });
  const again = await post(contentReportsOffice, db, report(), { userId: "clerk" });
  assert.equal(again.status, 200);
  assert.equal(db.rows("content_reports").length, 1);
  assert.equal(db.rows("notifications").length, 1);
});

test("an AI answer can be reported only out of the reporter's own chat", async () => {
  const db = makeDb();
  const body = report({ kind: "ai_answer", ref: "m1", conversationId: "c1" });
  assert.equal((await post(contentReportsOffice, db, body, { userId: "boss" })).status, 404);
  assert.equal((await post(contentReportsOffice, db, body, { userId: "clerk" })).status, 200);
  assert.equal(db.rows("content_reports")[0].excerpt, "An answer");
});

test("a worker without a session cannot report", async () => {
  const db = makeDb();
  assert.equal((await post(contentReportsWorker, db, report())).status, 401);
});

test("there is a limit per hour", async () => {
  const db = makeDb();
  await post(contentReportsOffice, db, report(), { userId: "clerk" });
  const insert = db.sql.prepare("INSERT INTO content_reports (id, org_id, reporter_id, reporter_name, reported_name, kind, ref, about, reason, created_at) VALUES (?, 'hookka', 'clerk', 'Clerk', 'x', 'announcement', ?, 'message', 'rude', ?)");
  for (let i = 1; i < REPORTS_PER_HOUR; i++) insert.run(`r${i}`, `ref${i}`, new Date().toISOString());
  assert.equal((await post(contentReportsOffice, db, report({ about: "person" }), { userId: "clerk" })).status, 429);
});
