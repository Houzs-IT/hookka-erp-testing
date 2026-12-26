// Reset and invite links, the record of what was done with them, and the order
// of the sign-in checks. The real handlers over SQLite. Made-up data only.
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
globalThis.fetch = async () => {
  throw new Error("network disabled");
};

const imp = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const { hashPassword } = await imp("src/api/lib/password.ts");
const { hashResetToken } = await imp("src/api/lib/reset-token.ts");
const { default: authRoute } = await imp("src/api/routes/auth.ts");
const { default: usersRoute } = await imp("src/api/routes/users.ts");

const DDL = `
CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, passwordHash TEXT, role TEXT, roleId TEXT, isActive INTEGER, createdAt TEXT, lastLoginAt TEXT, displayName TEXT, department TEXT, position TEXT, reports_to TEXT, must_change_password INTEGER DEFAULT 0, totpEnrolledAt TEXT, totpSecret TEXT);
CREATE TABLE password_reset_tokens (token TEXT PRIMARY KEY, email TEXT, expiresAt TEXT, usedAt TEXT, createdAt TEXT);
CREATE TABLE user_invites (token TEXT PRIMARY KEY, email TEXT, role TEXT, displayName TEXT, invitedBy TEXT, createdAt TEXT, expiresAt TEXT, acceptedAt TEXT, emailSentAt TEXT, emailResendId TEXT);
CREATE TABLE user_sessions (token TEXT, userId TEXT, createdAt TEXT, expiresAt TEXT);
CREATE TABLE audit_events (id TEXT, orgId TEXT, actorUserId TEXT, actorUserName TEXT, actorRole TEXT, resource TEXT, resourceId TEXT, action TEXT, beforeJson TEXT, afterJson TEXT, source TEXT, ipAddress TEXT, userAgent TEXT, ts TEXT);
CREATE TABLE login_failures (account_key TEXT PRIMARY KEY, window_start TEXT, failures INTEGER);
`;
const PASSWORD = "Zz-Made-up-pass-91!";
const NEW = "Qv-Another-pass-37?";
const FUTURE = "2999-01-01T00:00:00.000Z";

const userRow = async (over = {}) => ({
  id: "u1", email: "Zz.Person@Example.test", passwordHash: await hashPassword(PASSWORD), role: "SALES", isActive: 1, displayName: "ZZ", createdAt: "2026-01-01", ...over,
});

function app(route, db, user) {
  const a = new Hono();
  a.use("*", async (c, next) => {
    c.set("DB", db.DB);
    if (user) {
      c.set("userId", user.id);
      c.set("userRole", user.role);
    }
    await next();
  });
  a.route("/", route);
  return a;
}
const send = (a, path, body, method = "POST") =>
  a.request(path, { method, headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.9" }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) }, {});

const tokenRow = async (raw, email) => ({ token: await hashResetToken(raw), email, expiresAt: FUTURE, createdAt: "2026-01-01T00:00:00.000Z" });
const unused = (db) => db.all("SELECT token FROM password_reset_tokens WHERE usedAt IS NULL").length;

test("forgot password finds an address stored with capitals, and only the newest link works", needsSqlite, async () => {
  const db = sqliteD1(DDL, { users: [await userRow()], password_reset_tokens: [await tokenRow("older", "zz.person@example.test")] });
  const res = await send(app(authRoute, db), "/forgot-password", { email: "zz.person@example.test" });
  assert.equal(res.status, 200);
  const rows = db.all("SELECT usedAt FROM password_reset_tokens WHERE usedAt IS NULL");
  assert.equal(db.all("SELECT token FROM password_reset_tokens").length, 2, "a new link was made");
  assert.equal(rows.length, 1);
  const old = await send(app(authRoute, db), "/reset-password", { token: "older", newPassword: NEW });
  assert.equal(old.status, 410);
});

test("using one link ends the others", needsSqlite, async () => {
  const db = sqliteD1(DDL, { users: [await userRow()], password_reset_tokens: [await tokenRow("first", "zz.person@example.test"), await tokenRow("second", "Zz.Person@Example.test")] });
  const res = await send(app(authRoute, db), "/reset-password", { token: "second", newPassword: NEW });
  assert.equal(res.status, 200);
  assert.equal(unused(db), 0);
});

test("changing the password, or an admin setting it, ends every link", needsSqlite, async () => {
  const me = await userRow();
  const own = sqliteD1(DDL, { users: [me], password_reset_tokens: [await tokenRow("a", "zz.person@example.test")] });
  const r1 = await send(app(authRoute, own, me), "/change-password", { oldPassword: PASSWORD, newPassword: NEW });
  assert.equal(r1.status, 200);
  assert.equal(unused(own), 0);

  const admin = await userRow({ id: "boss", email: "boss@example.test", role: "SUPER_ADMIN" });
  const db = sqliteD1(DDL, { users: [me, admin], password_reset_tokens: [await tokenRow("a", "zz.person@example.test")] });
  const r2 = await send(app(usersRoute, db, admin), "/u1/reset-password", { newPassword: NEW });
  assert.equal(r2.status, 200);
  assert.equal(unused(db), 0);
});

test("resending, cancelling and accepting an invite are each recorded with the address", needsSqlite, async () => {
  const admin = await userRow({ id: "boss", email: "boss@example.test", role: "SUPER_ADMIN" });
  const invite = (token, email) => ({ token, email, role: "SALES", invitedBy: "boss", createdAt: "2026-01-01", expiresAt: FUTURE });
  const db = sqliteD1(DDL, { users: [admin], user_invites: [invite("t1", "a@example.test"), invite("t2", "b@example.test")] });
  assert.equal((await send(app(usersRoute, db, admin), "/invites/t1/resend")).status, 200);
  assert.equal((await send(app(usersRoute, db, admin), "/invites/t2", undefined, "DELETE")).status, 200);
  assert.equal((await send(app(authRoute, db), "/accept-invite", { token: "t1", password: NEW })).status, 200);
  const log = db.all("SELECT action, resourceId, ipAddress, afterJson, beforeJson FROM audit_events");
  assert.deepEqual(log.map((r) => r.action), ["invite-resend", "invite-revoke", "invite-accept"]);
  assert.ok(log.every((r) => r.ipAddress === "203.0.113.9"));
  assert.ok(!JSON.stringify(log).includes('"t1"'), "the link is never recorded");
});

test("a failure in our own database is not called bad input", needsSqlite, async () => {
  const admin = await userRow({ id: "boss", email: "boss@example.test", role: "SUPER_ADMIN" });
  for (const path of ["/", "/invite"]) {
    const db = sqliteD1(DDL, { users: [admin] });
    db.sqlite.exec("DROP TABLE user_invites");
    db.sqlite.exec("ALTER TABLE users RENAME COLUMN createdAt TO made");
    const a = app(usersRoute, db, admin);
    a.onError((e, c) => c.json({ success: false, error: "server" }, 500));
    const res = await send(a, path, { email: "new@example.test", password: NEW, role: "SALES" });
    assert.equal(res.status, 500, path);
    assert.equal((await send(a, path, "{not json")).status, 400, path);
  }
});

test("only the right password learns that an account is switched off", needsSqlite, async () => {
  const db = sqliteD1(DDL, { users: [await userRow({ isActive: 0 })] });
  const wrong = await send(app(authRoute, db), "/login", { email: "zz.person@example.test", password: "not-it" });
  assert.equal(wrong.status, 401);
  assert.equal((await wrong.json()).error, "Invalid credentials");
  const right = await send(app(authRoute, db), "/login", { email: "zz.person@example.test", password: PASSWORD });
  assert.equal(right.status, 403);
  assert.match((await right.json()).error, /switched off/);
});

test("a switched-off account gets no reset link, and an older link does not work", needsSqlite, async () => {
  const db = sqliteD1(DDL, { users: [await userRow({ isActive: 0 })], password_reset_tokens: [] });
  assert.equal((await send(app(authRoute, db), "/forgot-password", { email: "zz.person@example.test" })).status, 200);
  assert.equal(unused(db), 0);
  const again = sqliteD1(DDL, { users: [await userRow({ isActive: 0 })], password_reset_tokens: [await tokenRow("sent-before", "zz.person@example.test")] });
  const res = await send(app(authRoute, again), "/reset-password", { token: "sent-before", newPassword: NEW });
  assert.equal(res.status, 403);
  assert.match((await res.json()).error, /switched off/);
});
