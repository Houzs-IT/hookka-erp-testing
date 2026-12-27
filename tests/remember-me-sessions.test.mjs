// How long a sign-in lasts (owner 2026-12-27). Worker app: ticked 30 days from
// sign-in, not ticked 12 hours. Office: ticked inside the phone app 30 days from
// sign-in; everything else as before. The real handlers and the real sign-in
// check, over SQLite (`npm run test:pg`: real Postgres). Made-up data only.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
const { default: workerRoute, resolveWorkerToken } = await imp("src/api/routes/worker-auth.ts");
const { default: authRoute } = await imp("src/api/routes/auth.ts");
const { default: totpRoute } = await imp("src/api/routes/auth-totp.ts");
const { authMiddleware, purgeUserSessions } = await imp("src/api/lib/auth-middleware.ts");
const { hashPin } = await imp("src/api/lib/auth-utils.ts");
const { hashPassword } = await imp("src/api/lib/password.ts");
const { sessionRowKey } = await imp("src/api/lib/session-token-hash.ts");
const totp = await imp("src/api/lib/totp.ts");

const HOUR = 3600000;
const DAY = 24 * HOUR;
const START = Date.parse("2027-02-01T09:00:00+08:00");
const clock = (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  return (ms) => t.mock.timers.setTime(START + ms);
};

// ---- worker app ------------------------------------------------------------

const workerDdl = `
CREATE TABLE workers (id TEXT PRIMARY KEY, empNo TEXT, name TEXT, departmentCode TEXT, position TEXT, phone TEXT, status TEXT, resignedAt TEXT, nationality TEXT);
CREATE TABLE worker_pins (workerId TEXT PRIMARY KEY, pin TEXT, updatedAt TEXT, must_reset INTEGER);
CREATE TABLE worker_tokens (token TEXT PRIMARY KEY, workerId TEXT, issuedAt INTEGER, expires_at INTEGER);
CREATE TABLE login_failures (account_key TEXT PRIMARY KEY, window_start TEXT, failures INTEGER);
CREATE TABLE users (id TEXT, email TEXT, role TEXT, orgId TEXT, isActive INTEGER, displayName TEXT);
CREATE TABLE org_reporting (person_key TEXT, manager_key TEXT);
CREATE TABLE notifications (id TEXT, type TEXT, title TEXT, message TEXT, severity TEXT, is_read INTEGER, link TEXT, created_at TEXT, org_id TEXT, user_id TEXT);
CREATE TABLE audit_events (id TEXT, orgId TEXT, actorUserId TEXT, actorUserName TEXT, actorRole TEXT, resource TEXT, resourceId TEXT, action TEXT, beforeJson TEXT, afterJson TEXT, source TEXT, ipAddress TEXT, userAgent TEXT, ts TEXT);
`;

async function factory({ pin = true } = {}) {
  const db = sqliteD1(workerDdl, {
    workers: [{ id: "w1", empNo: "EMP-001", name: "ZZ One", departmentCode: "FAB_CUT", phone: "012-345 6789", status: "ACTIVE" }],
    worker_pins: pin ? [{ workerId: "w1", pin: await hashPin("123456"), must_reset: 0 }] : [],
  });
  const app = new Hono();
  app.use("*", async (c, next) => {
    // SQLite has no true booleans and no camelCase mapping of its own.
    const DB = db.postgres ? db.DB : {
      ...db.DB,
      prepare(sql) {
        const st = db.DB.prepare(sql);
        if (!/SELECT \* FROM worker_pins/.test(sql)) return st;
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
  app.route("/", workerRoute);
  const signIn = async (body) => {
    const res = await app.request("/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ empNo: "EMP-001", pin: "123456", ...body }) }, {});
    const json = await res.json();
    assert.equal(json.success, true, JSON.stringify(json));
    return json.token;
  };
  const resolves = (token) => resolveWorkerToken(db.DB, token);
  return { db, app, signIn, resolves };
}

// First in the file on purpose: the column is added once per process.
test("before the release's first sign-in there is no end-time column: an old token still works", needsSqlite, async (t) => {
  const at = clock(t);
  const f = await factory();
  f.db.sqlite.exec("ALTER TABLE worker_tokens DROP COLUMN expires_at");
  f.db.insert("worker_tokens", { token: "old-token", workerId: "w1", issuedAt: START });
  at(2 * DAY);
  assert.equal(await f.resolves("old-token"), "w1");
  if (!f.db.postgres) return; // the SQLite stand-in does not run ADD COLUMN
  const fresh = await f.signIn({ rememberMe: true });
  assert.equal(await f.resolves(fresh), "w1");
});

test("worker, ticked: 30 days from sign-in, however much the app is used", needsSqlite, async (t) => {
  const at = clock(t);
  const f = await factory();
  const token = await f.signIn({ rememberMe: true });
  for (const d of [2, 10, 20, 29]) {
    at(d * DAY);
    assert.equal(await f.resolves(token), "w1", `day ${d}`);
  }
  at(30 * DAY - 1000);
  assert.equal(await f.resolves(token), "w1");
  at(30 * DAY);
  assert.equal(await f.resolves(token), null);
});

test("worker, not ticked or a made-up value: 12 hours, not renewed", needsSqlite, async (t) => {
  const at = clock(t);
  const f = await factory();
  const tokens = [];
  for (const rememberMe of [false, undefined, "true", 1, "yes", {}]) tokens.push(await f.signIn({ rememberMe }));
  at(12 * HOUR - 1000);
  for (const tk of tokens) assert.equal(await f.resolves(tk), "w1");
  at(12 * HOUR);
  for (const tk of tokens) assert.equal(await f.resolves(tk), null);
});

test("worker: registering a PIN signs in under the same tick", needsSqlite, async (t) => {
  const at = clock(t);
  const ticked = await factory({ pin: false });
  const setup = { pin: undefined, firstTimePin: "654321", phoneLast4: "6789" };
  const long = await ticked.signIn({ ...setup, rememberMe: true });
  const unticked = await factory({ pin: false });
  const short = await unticked.signIn({ ...setup, rememberMe: false });
  at(13 * HOUR);
  assert.equal(await ticked.resolves(long), "w1");
  assert.equal(await unticked.resolves(short), null);
});

test("worker: signing in again gets its own 30 days and leaves the earlier end where it was", needsSqlite, async (t) => {
  const at = clock(t);
  const f = await factory();
  const first = await f.signIn({ rememberMe: true });
  at(20 * DAY);
  const second = await f.signIn({ rememberMe: true });
  at(31 * DAY);
  assert.equal(await f.resolves(first), null);
  assert.equal(await f.resolves(second), "w1");
});

test("worker: a session from before keeps 30 days without use, renewed by use", needsSqlite, async (t) => {
  const at = clock(t);
  const f = await factory();
  f.db.insert("worker_tokens", { token: "old-token", workerId: "w1", issuedAt: START });
  for (const d of [20, 40, 60]) {
    at(d * DAY);
    assert.equal(await f.resolves("old-token"), "w1", `day ${d}`);
  }
  at(91 * DAY);
  assert.equal(await f.resolves("old-token"), null);
});

test("worker: a leaver or a switched-off worker loses a remembered session at once", needsSqlite, async (t) => {
  clock(t);
  const f = await factory();
  const token = await f.signIn({ rememberMe: true });
  f.db.sqlite.exec("UPDATE workers SET status = 'RESIGNED', resignedAt = '2027-01-31'");
  assert.equal(await f.resolves(token), null);
  f.db.sqlite.exec("UPDATE workers SET status = 'INACTIVE', resignedAt = NULL");
  assert.equal(await f.resolves(token), null);
});

// ---- office ----------------------------------------------------------------

const officeDdl = `
CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, passwordHash TEXT, role TEXT, isActive INTEGER, createdAt TEXT, lastLoginAt TEXT, displayName TEXT, orgId TEXT, totpSecret TEXT, totpEnrolledAt TEXT, totpRecoveryHashes TEXT, totp_last_step INTEGER);
CREATE TABLE user_sessions (token TEXT PRIMARY KEY, userId TEXT, createdAt TEXT, expiresAt TEXT, fixed_end INTEGER, user_agent TEXT, ip_address TEXT, last_seen_at TEXT);
CREATE TABLE totp_pending_logins (token_hash TEXT PRIMARY KEY, user_id TEXT, created_at TEXT, expires_at TEXT);
CREATE TABLE login_failures (account_key TEXT PRIMARY KEY, window_start TEXT, failures INTEGER);
CREATE TABLE audit_events (id TEXT, orgId TEXT, actorUserId TEXT, actorUserName TEXT, actorRole TEXT, resource TEXT, resourceId TEXT, action TEXT, beforeJson TEXT, afterJson TEXT, source TEXT, ipAddress TEXT, userAgent TEXT, ts TEXT);
`;
const PASSWORD = "Made-Up-Passw0rd!";
const SECRET = totp.generateSecret();

async function office({ twoStep = false } = {}) {
  const db = sqliteD1(officeDdl, {
    users: [{
      id: "u1", email: "office@example.test", passwordHash: await hashPassword(PASSWORD), role: "SALES", isActive: 1, displayName: "Office", orgId: "hookka",
      ...(twoStep ? { totpSecret: SECRET, totpEnrolledAt: "2027-01-01T00:00:00.000Z" } : {}),
    }],
  });
  // to_jsonb is Postgres; SQLite gets the same answer spelled its own way.
  const DB = db.postgres ? db.DB : {
    ...db.DB,
    prepare: (sql) => db.DB.prepare(sql
      .replace("(to_jsonb(u) ->> 'must_change_password') AS must_change", "NULL AS mustChange")
      .replace("(to_jsonb(s) ->> 'fixed_end') AS fixed_end", "CASE WHEN s.fixed_end THEN 'true' END AS fixedEnd")),
  };
  const kv = new Map();
  const SESSION_CACHE = {
    get: async (k, o) => (kv.has(k) ? (o?.type === "json" ? JSON.parse(kv.get(k)) : kv.get(k)) : null),
    put: async (k, v) => void kv.set(k, v),
    delete: async (k) => void kv.delete(k),
  };
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", DB);
    await next();
  });
  app.use("/api/*", authMiddleware);
  app.route("/api/auth/totp", totpRoute);
  app.route("/api/auth", authRoute);
  app.get("/api/probe", (c) => c.json({ success: true }));

  const later = [];
  const ctx = { waitUntil: (p) => later.push(p), passThroughOnException() {} };
  const send = async (path, init) => {
    const res = await app.request(path, init, { SESSION_CACHE }, ctx);
    while (later.length) await later.shift();
    return res;
  };
  const post = (path, body) => send(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  /** Signs in, through the code step when two-step is on. */
  const signIn = async (flags) => {
    let res = await post("/api/auth/login", { email: "office@example.test", password: PASSWORD, ...flags });
    if (twoStep) {
      const first = await res.json();
      assert.equal(first.totpRequired, true, JSON.stringify(first));
      const { userId, pendingToken } = first;
      const { hotp, base32Decode } = totp._internals;
      const code = await hotp(base32Decode(SECRET), Math.floor(Date.now() / 1000 / 30), 6);
      res = await post("/api/auth/totp/login-verify", { userId, pendingToken, code, ...flags });
    }
    assert.equal(res.status, 200);
    const cookies = res.headers.getSetCookie();
    const token = /hookka_session=([^;]+)/.exec(cookies[0])[1];
    const maxAge = cookies.map((c) => Number(/Max-Age=(\d+)/.exec(c)?.[1] ?? 0));
    return { token, maxAge };
  };
  const probe = async ({ token }) => (await send("/api/probe", { headers: { cookie: `hookka_session=${token}` } })).status;
  const endsAfter = async ({ token }) => {
    const [row] = db.all("SELECT expiresAt FROM user_sessions WHERE token = ?", await sessionRowKey(token));
    return new Date(row.expiresAt).getTime() - START;
  };
  return { db, DB, SESSION_CACHE, signIn, probe, endsAfter };
}

for (const twoStep of [false, true]) {
  const how = twoStep ? "password and code" : "password";

  test(`office, ${how}, ticked in the phone app: 30 days from sign-in, never renewed`, needsSqlite, async (t) => {
    const at = clock(t);
    const o = await office({ twoStep });
    const s = await o.signIn({ rememberMe: true, nativeApp: true });
    assert.deepEqual(s.maxAge, [30 * 86400, 30 * 86400]);
    assert.equal(await o.endsAfter(s), 30 * DAY);
    at(29 * DAY + 2 * HOUR); // inside the last day, where other sessions are renewed
    assert.equal(await o.probe(s), 200);
    assert.equal(await o.probe(s), 200); // the second answer comes from the session cache
    assert.equal(await o.endsAfter(s), 30 * DAY);
    at(30 * DAY);
    assert.equal(await o.probe(s), 401);
  });
}

test("office, two-step, in a browser or not ticked: the 30-day session renewed by use, as before", needsSqlite, async (t) => {
  clock(t);
  const o = await office({ twoStep: true });
  const s = await o.signIn({ rememberMe: true });
  assert.deepEqual(s.maxAge, [7 * 86400, 7 * 86400]);
  assert.equal(await o.endsAfter(s), 30 * DAY);
});

test("office: a browser, an unticked box and a made-up value keep the 7 days renewed by use", needsSqlite, async (t) => {
  const at = clock(t);
  const cases = [
    [{ rememberMe: true }, 7 * 86400],
    [{ rememberMe: false, nativeApp: true }, 0],
    [{ rememberMe: "true", nativeApp: true }, 0],
    [{ rememberMe: true, nativeApp: "true" }, 7 * 86400],
    [{ rememberMe: true, nativeApp: 1 }, 7 * 86400],
  ];
  for (const [flags, maxAge] of cases) {
    at(0);
    const o = await office();
    const s = await o.signIn(flags);
    assert.deepEqual(s.maxAge, [maxAge, maxAge], JSON.stringify(flags));
    assert.equal(await o.endsAfter(s), 7 * DAY, JSON.stringify(flags));
    at(6 * DAY + 2 * HOUR);
    assert.equal(await o.probe(s), 200);
    assert.equal(await o.endsAfter(s), 13 * DAY + 2 * HOUR, JSON.stringify(flags));
  }
});

test("office: a session from before the release is renewed as before", needsSqlite, async (t) => {
  const at = clock(t);
  const o = await office();
  o.db.insert("user_sessions", { token: "old-session", userId: "u1", createdAt: new Date(START).toISOString(), expiresAt: new Date(START + 7 * DAY).toISOString() });
  at(6 * DAY + 2 * HOUR);
  assert.equal(await o.probe({ token: "old-session" }), 200);
  assert.equal(await o.endsAfter({ token: "old-session" }), 13 * DAY + 2 * HOUR);
});

test("office: a switched-off account or an ended session stops a remembered sign-in at once", needsSqlite, async (t) => {
  clock(t);
  const off = await office();
  const s = await off.signIn({ rememberMe: true, nativeApp: true });
  off.db.sqlite.exec("UPDATE users SET isActive = 0");
  assert.equal(await off.probe(s), 401);

  const ended = await office();
  const e = await ended.signIn({ rememberMe: true, nativeApp: true });
  assert.equal(await ended.probe(e), 200); // now in the session cache
  await purgeUserSessions(ended.DB, ended.SESSION_CACHE, "u1");
  assert.equal(await ended.probe(e), 401);
});

// ---- what the pages send ----------------------------------------------------

test("the sign-in pages send the tick, and the office pages say when they are in the phone app", () => {
  const page = (p) => readFileSync(resolve(process.cwd(), p), "utf8").replace(/\r\n/g, "\n");
  assert.match(page("src/pages/login.tsx"), /password, rememberMe, nativeApp: isNativeApp\(\) \}/);
  assert.match(page("src/pages/login-code-step.tsx"), /rememberMe, nativeApp: isNativeApp\(\) \}/);
  const worker = page("src/pages/worker/login.tsx");
  assert.match(worker, /useState\(true\);\n/);
  assert.match(worker, /pin: usePin, rememberMe \}/);
  assert.match(worker, /phoneLast4,\n\s+rememberMe,/);
  assert.equal(worker.match(/<RememberTick /g).length, 2, "sign-in and first-time setup");
  assert.match(worker, /\[mode, empNo, pin, rememberMe\]/, "a typed PIN must send the box as it is now");
});
