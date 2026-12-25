// Two-step sign-in: a code works once, the Super Admin reset, and the
// must-change-password flag after the code. Fake DB; no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve as resolvePath } from "node:path";
try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* loaded by the test runner already */
}

const imp = (p) => import(pathToFileURL(resolvePath(process.cwd(), p)).href);
globalThis.fetch = async (u) => {
  throw new Error(`network disabled in tests: ${String(u)}`);
};

const { Hono } = await import("hono");
const { generateSecret, hashRecoveryCode, _internals } = await imp("src/api/lib/totp.ts");
const { hashPassword } = await imp("src/api/lib/password.ts");
const { default: totpRoute } = await imp("src/api/routes/auth-totp.ts");
const { default: usersRoute } = await imp("src/api/routes/users.ts");
const { issuePendingTotpToken } = await imp("src/api/lib/totp-pending.ts");

const codeNow = async (secret) =>
  _internals.hotp(_internals.base32Decode(secret), Math.floor(Date.now() / 1000 / 30), 6);

const RECOVERY = "ZZTESTCODE";

async function makeDb() {
  const person = {
    id: "u-zz",
    email: "zz@example.test",
    role: "SALES",
    isActive: 1,
    totpSecret: generateSecret(),
    totpEnrolledAt: "2026-01-01T00:00:00.000Z",
    totpRecoveryHashes: JSON.stringify([await hashRecoveryCode("u-zz", RECOVERY)]),
    mustChangePassword: true,
    lastStep: null,
  };
  const admin = { id: "u-admin", email: "admin@example.test", role: "SUPER_ADMIN", isActive: 1, passwordHash: await hashPassword("zz-Admin-Pass-1234") };
  const users = { [person.id]: person, [admin.id]: admin };
  const pending = new Map();
  const notices = [];
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    async first() {
      if (/^SELECT \* FROM users/.test(sql)) return users[args[0]] ? { ...users[args[0]] } : null;
      if (/SET totp_last_step/.test(sql)) {
        const u = users[args[1]];
        if (u.lastStep !== null && !(u.lastStep < args[2])) return null;
        u.lastStep = args[0];
        return { id: u.id };
      }
      if (/SET totpRecoveryHashes = \? WHERE id = \? AND/.test(sql)) {
        const u = users[args[1]];
        if (u.totpRecoveryHashes !== args[2]) return null;
        u.totpRecoveryHashes = args[0];
        return { id: u.id };
      }
      if (/FROM totp_pending_logins/.test(sql)) return pending.get(args[0]) ?? null;
      return null;
    },
    async all() {
      return { results: [] };
    },
    async run() {
      if (/INSERT INTO totp_pending_logins/.test(sql)) pending.set(args[0], { user_id: args[1], expires_at: args[3] });
      if (/DELETE FROM totp_pending_logins/.test(sql)) pending.clear();
      if (/SET totpSecret = NULL/.test(sql)) Object.assign(users[args[0]], { totpSecret: null, totpEnrolledAt: null, totpRecoveryHashes: null });
      if (/INSERT INTO notifications/.test(sql)) notices.push(args);
      return { meta: { changes: 1 } };
    },
  });
  const db = { prepare: (sql) => stmt(sql.replace(/\s+/g, " ").trim()), batch: async (list) => Promise.all(list.map((s) => s.run())) };
  return { db, person, admin, notices };
}

function appFor(db, route, who) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("orgId", "org-test");
    if (who) {
      c.set("userId", who.id);
      c.set("userRole", who.role);
    }
    await next();
  });
  app.route("/", route);
  return app;
}

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} };
const post = (app, path, body) =>
  app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, {}, ctx);

async function signIn(db, code) {
  const pendingToken = await issuePendingTotpToken(db, "u-zz");
  return post(appFor(db, totpRoute), "/login-verify", { userId: "u-zz", code, pendingToken });
}

test("an authenticator code works once", async () => {
  const { db, person } = await makeDb();
  const code = await codeNow(person.totpSecret);
  assert.equal((await signIn(db, code)).status, 200);
  const again = await signIn(db, code);
  assert.equal(again.status, 401);
  assert.match((await again.json()).error, /already been used/);
});

test("a recovery code works once", async () => {
  const { db } = await makeDb();
  assert.equal((await signIn(db, RECOVERY)).status, 200);
  assert.equal((await signIn(db, RECOVERY)).status, 401);
});

test("the two-step answer still asks for a password change", async () => {
  const { db, person } = await makeDb();
  const res = await signIn(db, await codeNow(person.totpSecret));
  assert.equal((await res.json()).data.user.mustChangePassword, true);
});

test("the setup picture is drawn in the page", async () => {
  const { db, person } = await makeDb();
  person.totpEnrolledAt = null;
  const res = await post(appFor(db, totpRoute, person), "/setup-start", {});
  const body = await res.text();
  assert.equal(res.status, 200);
  assert.doesNotMatch(body, /https?:\/\//);
});

test("a Super Admin resets somebody's two-step sign-in and they are told", async () => {
  const { db, person, admin, notices } = await makeDb();
  const app = appFor(db, usersRoute, admin);
  assert.equal((await post(app, "/u-zz/reset-2fa", { password: "wrong" })).status, 403);
  assert.ok(person.totpEnrolledAt);
  assert.equal((await post(app, "/u-zz/reset-2fa", { password: "zz-Admin-Pass-1234" })).status, 200);
  assert.equal(person.totpEnrolledAt, null);
  assert.equal(notices.length, 1);
});

test("nobody else can reset it, and not on your own account", async () => {
  const { db, person, admin } = await makeDb();
  const staff = { id: "u-staff", role: "SALES" };
  assert.equal((await post(appFor(db, usersRoute, staff), "/u-zz/reset-2fa", { password: "x" })).status, 403);
  assert.equal((await post(appFor(db, usersRoute, admin), "/u-admin/reset-2fa", { password: "zz-Admin-Pass-1234" })).status, 400);
  assert.ok(person.totpEnrolledAt);
});
