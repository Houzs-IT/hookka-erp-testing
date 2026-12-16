// ---------------------------------------------------------------------------
// security-hk14-hk19-passwords.test.mjs — HK-14 and HK-19 (security audit
// 2026-12-15).
//
// HK-14: completing a password reset (and changing your own password) deleted
//   the DB sessions only. The KV session cache (up to 5 minutes) and the AI
//   connector's MCP tokens kept working. Both now go through
//   purgeUserSessions, which drops all three.
// HK-19: accept-invite took any password of 6+ characters; reset and change
//   used validatePasswordStrength. The invite and the Super Admin "reset
//   someone's password" now use the same validator.
//
// Behavioural: the real auth and users routes over in-memory DB + KV stubs.
// ZZTEST data only; no network.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Hono } from "hono";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* Node 22.6+ strips types natively */
}

globalThis.fetch = async () => {
  throw new Error("network disabled in security-hk14-hk19-passwords.test.mjs");
};

const imp = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const { default: authRoute } = await imp("src/api/routes/auth.ts");
const { default: usersRoute } = await imp("src/api/routes/users.ts");
const resetLib = await imp("src/api/lib/reset-token.ts");

const STRONG = "Zztest-Strong-Pass-42!";
const EMAIL = "zztest-hk14@hookka.example";

function makeDb(extra = {}) {
  const log = [];
  const prepare = (sql) => {
    let b = [];
    const api = {
      bind(...a) {
        b = a;
        return api;
      },
      async first() {
        log.push({ sql, b });
        if (/FROM password_reset_tokens/i.test(sql)) return extra.resetRow ?? null;
        if (/SELECT id FROM users WHERE email = \?/i.test(sql)) return { id: "zz-u" };
        if (/FROM user_invites WHERE token = \?/i.test(sql)) return extra.invite ?? null;
        if (/SELECT \* FROM users WHERE id = \?/i.test(sql)) return { id: "zz-u", email: EMAIL, role: "SALES" };
        return null;
      },
      async all() {
        log.push({ sql, b });
        if (/SELECT token FROM user_sessions WHERE userId = \?/i.test(sql)) return { results: [{ token: "zz-session-token" }] };
        return { results: [] };
      },
      async run() {
        log.push({ sql, b });
        return { success: true, meta: { changes: 1 } };
      },
    };
    return api;
  };
  return { db: { prepare, async batch(st) { for (const s of st) await s.run(); return []; } }, log };
}

function kvStub() {
  const deleted = [];
  return { deleted, async get() { return null; }, async put() {}, async delete(k) { deleted.push(k); } };
}

const ctx = { waitUntil() {}, passThroughOnException() {} };

function mount(route, path, db, kv, role) {
  const a = new Hono();
  a.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("orgId", "zztest-org");
    if (role) {
      c.set("userId", "zz-admin");
      c.set("userRole", role);
    }
    await next();
  });
  a.route(path, route);
  return (url, body) =>
    a.request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, { SESSION_CACHE: kv }, ctx);
}

test("HK-14: completing a password reset drops the KV session cache and the AI connector tokens", async () => {
  const token = "zz".repeat(32);
  const [stored] = await resetLib.resetTokenCandidates(token);
  const { db, log } = makeDb({
    resetRow: { token: stored, email: EMAIL, expiresAt: new Date(Date.now() + 3600_000).toISOString(), usedAt: null },
  });
  const kv = kvStub();
  const res = await mount(authRoute, "/api/auth", db, kv)("/api/auth/reset-password", { token, newPassword: STRONG });
  assert.equal(res.status, 200, JSON.stringify(await res.clone().json()));
  assert.ok(kv.deleted.length >= 1, "the cached session for the old token is purged");
  assert.ok(
    log.some((l) => /UPDATE mcp_tokens SET revoked_at/i.test(l.sql) && l.b.includes("zz-u")),
    "the user's MCP tokens are revoked",
  );
  assert.ok(log.some((l) => /DELETE FROM user_sessions WHERE userId = \?/i.test(l.sql)), "DB sessions still deleted");
});

test("HK-19: accept-invite refuses a weak password, with the same rule as reset", async () => {
  const invite = { token: "zz-invite", email: "zztest-invitee@hookka.example", role: "SALES", acceptedAt: null, expiresAt: "2099-01-01T00:00:00.000Z" };
  for (const weak of ["hookka", "abcdef", "Password1", "zztest-invitee-Aa1!"]) {
    const { db, log } = makeDb({ invite });
    const res = await mount(authRoute, "/api/auth", db, kvStub())("/api/auth/accept-invite", { token: "zz-invite", password: weak });
    assert.equal(res.status, 400, `"${weak}" must be refused`);
    assert.ok(!log.some((l) => /INSERT INTO users/i.test(l.sql)), "no account created");
  }
});

test("HK-19: a Super Admin cannot set someone else's password to a weak one", async () => {
  const { db, log } = makeDb();
  const res = await mount(usersRoute, "/api/users", db, kvStub(), "SUPER_ADMIN")("/api/users/zz-u/reset-password", { newPassword: "hookka" });
  assert.equal(res.status, 400);
  assert.ok(!log.some((l) => /UPDATE users SET passwordHash/i.test(l.sql)), "password not changed");
});

test("HK-19: a strong password is still accepted by the Super Admin reset", async () => {
  const { db, log } = makeDb();
  const res = await mount(usersRoute, "/api/users", db, kvStub(), "SUPER_ADMIN")("/api/users/zz-u/reset-password", { newPassword: STRONG });
  assert.equal(res.status, 200);
  assert.ok(log.some((l) => /UPDATE users SET passwordHash/i.test(l.sql)));
});
