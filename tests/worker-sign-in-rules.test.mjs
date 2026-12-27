// Worker app sign-in: how a PIN is stored, how tries are counted, the reset step,
// and how long a session from before "Remember me" lasts (the new lengths:
// remember-me-sessions.test.mjs). The real handlers over SQLite. Made-up data only.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Hono } from "hono";
import { sqliteD1, needsSqlite } from "./_sqlite-d1.mjs";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* Node 22.6+ strips types natively */
}

const imp = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const { default: route, resolveWorkerToken } = await imp("src/api/routes/worker-auth.ts");
const { hashPin } = await imp("src/api/lib/auth-utils.ts");

const DDL = `
CREATE TABLE workers (id TEXT PRIMARY KEY, empNo TEXT, name TEXT, departmentCode TEXT, position TEXT, phone TEXT, status TEXT, resignedAt TEXT, nationality TEXT);
CREATE TABLE worker_pins (workerId TEXT PRIMARY KEY, pin TEXT, updatedAt TEXT, must_reset INTEGER);
CREATE TABLE worker_tokens (token TEXT PRIMARY KEY, workerId TEXT, issuedAt INTEGER, expires_at INTEGER);
CREATE TABLE login_failures (account_key TEXT PRIMARY KEY, window_start TEXT, failures INTEGER);
CREATE TABLE users (id TEXT, email TEXT, role TEXT, orgId TEXT, isActive INTEGER, displayName TEXT);
CREATE TABLE org_reporting (person_key TEXT, manager_key TEXT);
CREATE TABLE notifications (id TEXT, type TEXT, title TEXT, message TEXT, severity TEXT, is_read INTEGER, link TEXT, created_at TEXT, org_id TEXT, user_id TEXT);
CREATE TABLE audit_events (id TEXT, orgId TEXT, actorUserId TEXT, actorUserName TEXT, actorRole TEXT, resource TEXT, resourceId TEXT, action TEXT, beforeJson TEXT, afterJson TEXT, source TEXT, ipAddress TEXT, userAgent TEXT, ts TEXT);
`;
const DAY = 86400000;
const worker = (over = {}) => ({ id: "w1", empNo: "EMP-001", name: "ZZ One", departmentCode: "FAB_CUT", phone: "012-345 6789", status: "ACTIVE", ...over });

async function world({ workers = [worker()], pin, mustReset = 0 } = {}) {
  const db = sqliteD1(DDL, {
    workers,
    worker_pins: pin === null ? [] : [{ workerId: "w1", pin: pin ?? (await hashPin("123456")), must_reset: mustReset }],
    users: [{ id: "boss", email: "boss@example.test", role: "SUPER_ADMIN", isActive: 1 }],
  });
  const app = new Hono();
  app.use("*", async (c, next) => {
    // The driver hands columns over in camelCase.
    const DB = {
      ...db.DB,
      prepare(sql) {
        const st = db.DB.prepare(sql);
        if (db.postgres || !/SELECT \* FROM worker_pins/.test(sql)) return st;
        const wrap = {
          bind: (...a) => (st.bind(...a), wrap),
          first: async () => {
            const r = await st.first();
            return r && { workerId: r.workerId, pin: r.pin, mustReset: r.must_reset === 1 };
          },
        };
        return wrap;
      },
    };
    c.set("DB", DB);
    await next();
  });
  app.route("/", route);
  const post = async (path, body, ip = "203.0.113.1") => {
    const res = await app.request(path, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": ip }, body: JSON.stringify(body) }, {});
    return { status: res.status, body: await res.json() };
  };
  const me = async (token) => (await app.request("/me", { headers: { "x-worker-token": token } }, {})).status;
  return { db, post, me };
}
const storedPin = (db) => db.all("SELECT pin FROM worker_pins")[0].pin;
const signIn = { empNo: "EMP-001", pin: "123456" };

for (const [name, old] of [["plain SHA-256", null], ["the digits", "123456"]]) {
  test(`a PIN stored as ${name} still signs in and is rewritten the stronger way`, needsSqlite, async () => {
    const w = await world({ pin: old ?? undefined });
    assert.equal((await w.post("/login", signIn)).body.success, true);
    assert.match(storedPin(w.db), /^pbkdf2-sha256\$/);
    assert.equal((await w.post("/login", signIn)).body.success, true);
    assert.equal((await w.post("/login", { ...signIn, pin: "000000" })).status, 401);
  });
}

test("a first PIN and a reset PIN are stored the stronger way and recorded", needsSqlite, async () => {
  const w = await world({ pin: null });
  assert.equal((await w.post("/login", { empNo: "EMP-001", firstTimePin: "111222", phoneLast4: "6789" })).body.success, true);
  assert.match(storedPin(w.db), /^pbkdf2-sha256\$/);
  w.db.sqlite.prepare("UPDATE worker_pins SET must_reset = TRUE").run();
  assert.equal((await w.post("/reset-pin", { empNo: "EMP-001", phoneLast4: "6789", newPin: "333444" })).body.success, true);
  assert.match(storedPin(w.db), /^pbkdf2-sha256\$/);
  assert.deepEqual(w.db.all("SELECT action FROM audit_events").map((r) => r.action), ["pin-first-setup", "pin-self-reset"]);
  const notice = w.db.all("SELECT user_id, message FROM notifications");
  assert.equal(notice.length, 2);
  assert.equal(notice[1].user_id, "boss");
  assert.match(notice[0].message, /ZZ One \(EMP-001\) created their first worker app PIN/);
  assert.match(notice[1].message, /ZZ One \(EMP-001\) set a new worker app PIN/);
});

test("a flagged PIN goes to the reset step, or to the office when there is no phone", needsSqlite, async () => {
  const flagged = await world({ mustReset: 1 });
  assert.equal((await flagged.post("/login", signIn)).body.needsReset, true);
  const noPhone = await world({ mustReset: 1, workers: [worker({ phone: "" })] });
  const r = await noPhone.post("/login", signIn);
  assert.equal(r.body.error, "PIN_RESET_NEEDS_OFFICE");
  assert.equal(r.body.token, undefined);
});

test("a leaver cannot set a new PIN", needsSqlite, async () => {
  const w = await world({ workers: [worker({ status: "RESIGNED", resignedAt: "2026-01-01" })], mustReset: 1 });
  const before = storedPin(w.db);
  const r = await w.post("/reset-pin", { empNo: "EMP-001", phoneLast4: "6789", newPin: "333444" });
  assert.equal(r.status, 401);
  assert.equal(storedPin(w.db), before);
});

test("tries are counted per person and connection, per person, and per connection", needsSqlite, async () => {
  const w = await world();
  const wrong = { empNo: "EMP-001", pin: "000000" };
  const burst = await Promise.all(Array.from({ length: 14 }, () => w.post("/login", wrong, "198.51.100.1")));
  assert.equal(burst.filter((r) => r.status === 401).length, 10);
  assert.equal((await w.post("/login", signIn, "198.51.100.2")).body.success, true, "another connection is not locked out");
  const many = await world();
  let refused = 0;
  for (let ip = 0; ip < 4; ip++) for (let i = 0; i < 10; i++) if ((await many.post("/login", wrong, `198.51.100.${ip}`)).status === 429) refused++;
  assert.equal(refused, 10, "thirty for one person, whatever the connection");

  const people = Array.from({ length: 25 }, (_, i) => worker({ id: `w${i}`, empNo: `EMP-${100 + i}` }));
  const r = await world({ workers: people, pin: null });
  const codes = [];
  for (const p of people) codes.push((await r.post("/reset-pin", { empNo: p.empNo, phoneLast4: "0000", newPin: "333444" })).status);
  assert.deepEqual([codes.filter((c) => c === 401).length, codes.filter((c) => c === 429).length], [20, 5]);
});

test("a session from before Remember me lasts while it is used and ends after 30 days without use", needsSqlite, async (t) => {
  const w = await world();
  const token = (await w.post("/login", signIn)).body.token;
  const start = Date.parse("2027-03-01T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: start });
  w.db.sqlite.prepare("UPDATE worker_tokens SET issuedAt = ?, expires_at = NULL").run(start);
  for (let day = 20; day <= 200; day += 20) {
    t.mock.timers.setTime(start + day * DAY);
    assert.equal(await resolveWorkerToken(w.db.DB, token), "w1", `day ${day}`);
  }
  assert.equal(await w.me(token), 200);
  t.mock.timers.setTime(start + 231 * DAY);
  assert.equal(await resolveWorkerToken(w.db.DB, token), null);
  assert.equal(await w.me(token), 401);
});

test("a session from before the rule has 30 days from the day the rule began", needsSqlite, async (t) => {
  const w = await world();
  const token = (await w.post("/login", signIn)).body.token;
  w.db.sqlite.prepare("UPDATE worker_tokens SET issuedAt = ?, expires_at = NULL").run(Date.parse("2026-01-01T00:00:00Z"));
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-10T00:00:00Z") });
  assert.equal(await resolveWorkerToken(w.db.DB, token), "w1");
});

test("the identity check refuses a leaver", needsSqlite, async () => {
  const w = await world();
  const token = (await w.post("/login", signIn)).body.token;
  w.db.sqlite.prepare("UPDATE workers SET status = 'RESIGNED', resignedAt = '2026-01-01'").run();
  assert.equal(await w.me(token), 401);
});

test("a picture address carries a ticket for one file and one hour, never the session", needsSqlite, async () => {
  const { fileTicket, readFileTicket, FILE_TICKET_MS } = await imp("src/api/lib/worker-file-ticket.ts");
  const at = 1_000_000;
  const t = await fileTicket("key", "w1", "f1", at);
  assert.equal(await readFileTicket("key", t, "f1", at + 1), "w1");
  assert.equal(await readFileTicket("key", t, "f2", at + 1), null);
  assert.equal(await readFileTicket("other", t, "f1", at + 1), null);
  assert.equal(await readFileTicket("key", t, "f1", at + FILE_TICKET_MS + 1), null);

  const { default: workerRoute } = await imp("src/api/routes/worker.ts");
  const w = await world();
  const token = (await w.post("/login", signIn)).body.token;
  w.db.sqlite.exec("CREATE TABLE file_assets (id TEXT, orgId TEXT, resourceType TEXT, filename TEXT, contentType TEXT, sizeBytes INTEGER, r2Key TEXT)");
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", w.db.DB);
    await next();
  });
  app.route("/api/worker", workerRoute);
  const env = { SUPABASE_PROJECT_REF: "ref", SUPABASE_SERVICE_KEY: "key" };
  const listed = await (await app.request("/api/worker/ann-files/links?ids=f1", { headers: { "x-worker-token": token } }, env)).json();
  assert.ok(!listed.links.f1.includes(token));
  // Past the sign-in check: the file itself is not there.
  assert.equal((await app.request(listed.links.f1, {}, env)).status, 404);
  assert.equal((await app.request(`/api/worker/ann-files/f1/download?wt=${token}`, {}, env)).status, 401);
  w.db.sqlite.prepare("UPDATE workers SET status = 'RESIGNED', resignedAt = '2026-01-01'").run();
  assert.equal((await app.request(listed.links.f1, {}, env)).status, 401);
});
