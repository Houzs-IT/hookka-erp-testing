// Secrets at rest (follow-up to PR #1768): TOTP secrets AES-GCM encrypted,
// session tokens stored as SHA-256. Fakes and ZZTEST data only; the key below
// is a throwaway test value, not a real secret.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { Hono } from "hono";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* Node 22.6+ strips types natively */
}
globalThis.fetch = async () => {
  throw new Error("network disabled in security-secrets-at-rest.test.mjs");
};

const imp = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const crypt = await imp("src/api/lib/totp-secret-crypto.ts");
const hashLib = await imp("src/api/lib/session-token-hash.ts");
const totpLib = await imp("src/api/lib/totp.ts");
const pwLib = await imp("src/api/lib/password.ts");
const pendingLib = await imp("src/api/lib/totp-pending.ts");
const sessLib = await imp("src/api/lib/user-sessions.ts");
const { default: totpRoute } = await imp("src/api/routes/auth-totp.ts");
const { default: authRoute } = await imp("src/api/routes/auth.ts");
const { default: connectRoute } = await imp("src/api/routes/connect-login.ts");
const { authMiddleware } = await imp("src/api/lib/auth-middleware.ts");

const KEY = Buffer.alloc(32, 7).toString("base64"); // ZZTEST throwaway key
const OTHER_KEY = Buffer.alloc(32, 9).toString("base64");
const ENV = { TOTP_ENCRYPTION_KEY: KEY };
const PASSWORD = "zztest-password-not-real";
const PW_HASH = await pwLib.hashPassword(PASSWORD);
const ctx = { waitUntil() {}, passThroughOnException() {} };
const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");

const nowCode = async (secret, off = 0) => {
  const { hotp, base32Decode } = totpLib._internals;
  return hotp(base32Decode(secret), Math.floor(Date.now() / 1000 / 30) + off, 6);
};

function zzUser(over = {}) {
  return {
    id: "zz-user",
    email: "zztest-user@hookka.example",
    passwordHash: PW_HASH,
    role: "SALES",
    isActive: 1,
    displayName: "ZZTEST",
    orgId: "zztest-org",
    totpSecret: null,
    totpEnrolledAt: null,
    totpRecoveryHashes: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

/** In-memory users / user_sessions / totp_pending_logins / audit_events. */
function makeDb(users, sessions = []) {
  const pendings = new Map();
  const audits = [];
  const find = (id) => users.find((u) => u.id === id);
  const prepare = (sql) => {
    let b = [];
    const s = sql.replace(/\s+/g, " ").trim();
    const api = {
      bind(...a) {
        b = a;
        return api;
      },
      async first() {
        if (/FROM user_sessions s JOIN users u/i.test(s)) {
          const keys = /IN \(\?, \?\)/i.test(s) ? [b[0], b[1]] : [b[0]];
          const row = sessions.find((x) => keys.includes(x.token));
          if (!row) return null;
          const u = find(row.userId);
          return { userId: row.userId, expiresAt: row.expiresAt, role: u.role, isActive: u.isActive, orgId: u.orgId, displayName: u.displayName, email: u.email };
        }
        if (/FROM totp_pending_logins WHERE token_hash/i.test(s)) {
          const r = pendings.get(b[0]);
          return r ? { ...r } : null;
        }
        if (/FROM users WHERE LOWER\(email\)|FROM users WHERE email/i.test(s)) {
          const u = users.find((x) => x.email.toLowerCase() === String(b[0]).toLowerCase());
          return u ? { ...u } : null;
        }
        if (/FROM users WHERE id = \?/i.test(s)) {
          const u = find(b[0]);
          return u ? { ...u } : null;
        }
        return null;
      },
      async all() {
        if (/SELECT id, totpSecret FROM users WHERE totpSecret IS NOT NULL/i.test(s)) {
          return { results: users.filter((u) => u.totpSecret && !u.totpSecret.startsWith("v1:")).map((u) => ({ id: u.id, totpSecret: u.totpSecret })) };
        }
        if (/FROM user_sessions WHERE userId = \?/i.test(s)) {
          return { results: sessions.filter((x) => x.userId === b[0]).map((x) => ({ ...x })) };
        }
        return { results: [] };
      },
      async run() {
        if (/^UPDATE users SET totpSecret = \? WHERE id = \? AND totpSecret = \?/i.test(s)) {
          const u = find(b[1]);
          if (u && u.totpSecret === b[2]) u.totpSecret = b[0];
        } else if (/INSERT INTO user_sessions/i.test(s)) sessions.push({ token: b[0], userId: b[1], createdAt: b[2], expiresAt: b[3] });
        else if (/DELETE FROM user_sessions WHERE token IN \(\?, \?\)/i.test(s)) {
          for (let i = sessions.length - 1; i >= 0; i--) if (sessions[i].token === b[0] || sessions[i].token === b[1]) sessions.splice(i, 1);
        } else if (/INSERT INTO totp_pending_logins/i.test(s)) pendings.set(b[0], { token_hash: b[0], user_id: b[1], created_at: b[2], expires_at: b[3] });
        else if (/DELETE FROM totp_pending_logins/i.test(s)) pendings.clear();
        else if (/INSERT INTO audit_events/i.test(s)) audits.push({ action: b[6], after: b[8] });
        else if (/^UPDATE users SET totpSecret = \?, totpRecoveryHashes = \?, totpEnrolledAt = NULL/i.test(s)) Object.assign(find(b[2]), { totpSecret: b[0], totpRecoveryHashes: b[1], totpEnrolledAt: null });
        else if (/^UPDATE users SET totpSecret = \?, totpEnrolledAt = NULL/i.test(s)) Object.assign(find(b[1]), { totpSecret: b[0], totpEnrolledAt: null });
        else if (/^UPDATE users SET totpEnrolledAt = \?/i.test(s)) {
          const id = b[b.length - 1];
          Object.assign(find(id), { totpEnrolledAt: b[0] }, /totpRecoveryHashes/i.test(s) ? { totpRecoveryHashes: b[1] } : {});
        }
        return { success: true, meta: { changes: 1 } };
      },
    };
    return api;
  };
  return { db: { prepare, async batch(st) { for (const x of st) await x.run(); return []; } }, audits, sessions, pendings };
}

function mount(route, at, db, who) {
  const a = new Hono();
  a.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("orgId", "zztest-org");
    if (who) {
      c.set("userId", who.id);
      c.set("userRole", who.role);
    }
    await next();
  });
  a.route(at, route);
  return a;
}
const json = (body, headers = {}) => ({ method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

// ---- 1. TOTP secret crypto ---------------------------------------------------

test("TOTP crypto: v1 round trip, bound to the user, legacy plaintext passes through", async () => {
  const secret = totpLib.generateSecret();
  const sealed = await crypt.sealTotpSecret(ENV, "zz-user", secret);
  assert.match(sealed, /^v1:[A-Za-z0-9_-]+:[A-Za-z0-9_-]+$/);
  assert.ok(!sealed.includes(secret), "ciphertext does not contain the secret");
  assert.notEqual(sealed, await crypt.sealTotpSecret(ENV, "zz-user", secret), "random IV");
  assert.equal(await crypt.openTotpSecret(ENV, "zz-user", sealed), secret);
  assert.equal(await crypt.openTotpSecret(ENV, "zz-other", sealed), null, "copied to another row: refused");
  assert.equal(await crypt.openTotpSecret({ TOTP_ENCRYPTION_KEY: OTHER_KEY }, "zz-user", sealed), null, "wrong key: refused");
  const tampered = sealed.slice(0, -2) + (sealed.endsWith("A") ? "BB" : "AA");
  assert.equal(await crypt.openTotpSecret(ENV, "zz-user", tampered), null, "tampered: refused");
  assert.equal(await crypt.openTotpSecret(ENV, "zz-user", secret), secret, "legacy plaintext read as is");
  assert.equal(await crypt.openTotpSecret({}, "zz-user", secret), secret, "legacy plaintext works without the key");
});

test("TOTP crypto: no key (or a malformed one) fails closed for writes and for v1 reads", async () => {
  const sealed = await crypt.sealTotpSecret(ENV, "zz-user", "JBSWY3DPEHPK3PXP");
  for (const env of [{}, { TOTP_ENCRYPTION_KEY: "short" }, undefined]) {
    assert.equal(await crypt.totpEncryptionReady(env), false);
    await assert.rejects(() => crypt.sealTotpSecret(env, "zz-user", "JBSWY3DPEHPK3PXP"), crypt.TotpKeyMissing);
    assert.equal(await crypt.openTotpSecret(env, "zz-user", sealed), null);
  }
});

test("TOTP at rest: setup stores only ciphertext; the code still confirms and signs in", async () => {
  const users = [zzUser()];
  const m = makeDb(users);
  const app = mount(totpRoute, "/api/auth/totp", m.db, users[0]);
  const start = await app.request("/api/auth/totp/setup-start", json({}), ENV, ctx);
  assert.equal(start.status, 200);
  const { secret } = await start.json();
  assert.match(users[0].totpSecret, /^v1:/, "stored encrypted");
  assert.ok(!users[0].totpSecret.includes(secret));
  const done = await app.request("/api/auth/totp/setup-confirm", json({ code: await nowCode(secret) }), ENV, ctx);
  assert.equal(done.status, 200, await done.clone().text());

  const t = await pendingLib.issuePendingTotpToken(m.db, "zz-user");
  const login = await mount(totpRoute, "/api/auth/totp", m.db).request(
    "/api/auth/totp/login-verify",
    json({ userId: "zz-user", code: await nowCode(secret, 1), pendingToken: t }),
    ENV,
    ctx,
  );
  assert.equal(login.status, 200, await login.clone().text());
});

test("TOTP at rest: /enroll also encrypts; without the key a new setup is refused and nothing is written", async () => {
  {
    const users = [zzUser()];
    const m = makeDb(users);
    const res = await mount(totpRoute, "/api/auth/totp", m.db, users[0]).request("/api/auth/totp/enroll", json({}), ENV, ctx);
    assert.equal(res.status, 200);
    assert.match(users[0].totpSecret, /^v1:/);
  }
  for (const p of ["setup-start", "enroll"]) {
    const users = [zzUser()];
    const m = makeDb(users);
    const res = await mount(totpRoute, "/api/auth/totp", m.db, users[0]).request(`/api/auth/totp/${p}`, json({}), {}, ctx);
    assert.equal(res.status, 503, p);
    assert.equal(users[0].totpSecret, null, `${p}: nothing written`);
  }
});

test("TOTP at rest: a legacy plaintext secret keeps working, with or without the key", async () => {
  const secret = totpLib.generateSecret();
  for (const env of [ENV, {}]) {
    const users = [zzUser({ totpSecret: secret, totpEnrolledAt: "2026-12-01T00:00:00.000Z" })];
    const m = makeDb(users);
    const t = await pendingLib.issuePendingTotpToken(m.db, "zz-user");
    const res = await mount(totpRoute, "/api/auth/totp", m.db).request(
      "/api/auth/totp/login-verify",
      json({ userId: "zz-user", code: await nowCode(secret), pendingToken: t }),
      env,
      ctx,
    );
    assert.equal(res.status, 200);
  }
});

test("TOTP at rest: Connect sign-in reads an encrypted secret", async () => {
  const secret = totpLib.generateSecret();
  const users = [zzUser({ totpSecret: await crypt.sealTotpSecret(ENV, "zz-user", secret), totpEnrolledAt: "2026-12-01T00:00:00.000Z" })];
  const m = makeDb(users);
  const env = { ...ENV, CONNECT_LOGIN_KEY: "zztest-connect-key-not-real" };
  const call = (body) =>
    mount(connectRoute, "/api/connect", m.db).request(
      "/api/connect/verify-login",
      json(body, { authorization: `Bearer ${env.CONNECT_LOGIN_KEY}` }),
      env,
      ctx,
    );
  const step1 = await (await call({ email: users[0].email, password: PASSWORD })).json();
  assert.equal(step1.twoStep, true);
  const step2 = await call({ challenge: step1.challenge, code: await nowCode(secret) });
  assert.equal(step2.status, 200, await step2.clone().text());
});

test("TOTP at rest: the one-time conversion is Super Admin only, idempotent and audited without secrets", async () => {
  const s1 = totpLib.generateSecret();
  const s2 = totpLib.generateSecret();
  const already = await crypt.sealTotpSecret(ENV, "zz-c", "JBSWY3DPEHPK3PXP");
  const users = [
    zzUser({ id: "zz-a", email: "zztest-a@hookka.example", totpSecret: s1 }),
    zzUser({ id: "zz-b", email: "zztest-b@hookka.example", totpSecret: s2 }),
    zzUser({ id: "zz-c", email: "zztest-c@hookka.example", totpSecret: already }),
    zzUser({ id: "zz-sa", email: "zztest-sa@hookka.example", role: "SUPER_ADMIN" }),
  ];
  const m = makeDb(users);
  const as = (u) => mount(totpRoute, "/api/auth/totp", m.db, u);
  const call = (u, body, env = ENV) => as(u).request("/api/auth/totp/admin/encrypt-secrets", json(body), env, ctx);

  assert.equal((await call({ ...users[0], role: "ADMIN" }, {})).status, 403, "Admin is refused");
  assert.equal((await call(users[3], {}, {})).status, 503, "no key: refused, nothing changed");
  assert.equal(users[0].totpSecret, s1);

  const dry = await (await call(users[3], { dryRun: true })).json();
  assert.deepEqual(dry.data, { dryRun: true, legacyRows: 2, converted: 0, legacyRemaining: 2 });
  assert.equal(users[0].totpSecret, s1, "dry run writes nothing");

  const run = await (await call(users[3], {})).json();
  assert.equal(run.data.converted, 2);
  assert.equal(run.data.legacyRemaining, 0);
  assert.match(users[0].totpSecret, /^v1:/);
  assert.equal(await crypt.openTotpSecret(ENV, "zz-a", users[0].totpSecret), s1);
  assert.equal(await crypt.openTotpSecret(ENV, "zz-b", users[1].totpSecret), s2);
  assert.equal(users[2].totpSecret, already, "already encrypted row untouched");

  const again = await (await call(users[3], {})).json();
  assert.equal(again.data.converted, 0, "idempotent");
  const rows = m.audits.filter((a) => a.action === "totp.secrets-encrypted");
  assert.equal(rows.length, 3);
  for (const r of rows) assert.ok(!String(r.after).includes(s1) && !String(r.after).includes(s2), "no secret in the audit");
});

// ---- 2. Session tokens hashed ------------------------------------------------

function apiApp(db) {
  const a = new Hono();
  a.use("*", async (c, next) => {
    c.set("DB", db);
    await next();
  });
  a.use("/api/*", authMiddleware);
  a.get("/api/zz-ping", (c) => c.json({ userId: c.get("userId") }));
  return a;
}
const ping = (db, token) => apiApp(db).request("/api/zz-ping", { headers: { cookie: `hookka_session=${token}` } }, {}, ctx);
const future = () => new Date(Date.now() + 86400000 * 3).toISOString();

test("sessions: sessionRowKey is h1: + SHA-256 hex, the same digest the 0266 SQL computes", async () => {
  const tok = "3f0c1b2a-zztest-token";
  assert.equal(await hashLib.sessionRowKey(tok), `h1:${sha(tok)}`);
  const sql = readFileSync(new URL("../migrations-postgres/0266_session_token_hash.sql", import.meta.url), "utf8");
  assert.match(sql, /'h1:' \|\| encode\(sha256\(convert_to\(token, 'UTF8'\)\), 'hex'\)/);
  assert.match(sql, /WHERE token NOT LIKE 'h1:%'/, "idempotent");
});

test("sessions: login stores only the hash; the cookie (raw token) authenticates", async () => {
  const users = [zzUser({ role: "SALES" })];
  const m = makeDb(users);
  const res = await mount(authRoute, "/api/auth", m.db).request("/api/auth/login", json({ email: users[0].email, password: PASSWORD }), {}, ctx);
  assert.equal(res.status, 200, await res.clone().text());
  const cookie = res.headers.get("set-cookie") ?? "";
  const raw = decodeURIComponent(cookie.match(/hookka_session=([^;]+)/)[1]);
  assert.equal(m.sessions.length, 1);
  assert.equal(m.sessions[0].token, `h1:${sha(raw)}`, "only the hash is stored");
  assert.notEqual(m.sessions[0].token, raw);
  assert.equal((await ping(m.db, raw)).status, 200);
});

test("sessions: a row written before hashing (raw) still works — nobody is signed out", async () => {
  const users = [zzUser()];
  const m = makeDb(users, [{ token: "zztest-legacy-raw-token", userId: "zz-user", createdAt: "2026-12-01", expiresAt: future() }]);
  const res = await ping(m.db, "zztest-legacy-raw-token");
  assert.equal(res.status, 200);
  assert.equal((await res.json()).userId, "zz-user");
});

test("sessions: the stored hash itself is not a usable cookie", async () => {
  const users = [zzUser()];
  const stored = await hashLib.sessionRowKey("zztest-real-token");
  const m = makeDb(users, [{ token: stored, userId: "zz-user", createdAt: "2026-12-01", expiresAt: future() }]);
  assert.equal((await ping(m.db, "zztest-real-token")).status, 200);
  assert.equal((await ping(m.db, stored)).status, 401, "a leaked hash is refused");
});

test("sessions: logout removes the row in either form", async () => {
  for (const legacy of [true, false]) {
    const tok = `zztest-logout-${legacy}`;
    const users = [zzUser()];
    const stored = legacy ? tok : await hashLib.sessionRowKey(tok);
    const m = makeDb(users, [{ token: stored, userId: "zz-user", createdAt: "2026-12-01", expiresAt: future() }]);
    const res = await mount(authRoute, "/api/auth", m.db, users[0]).request(
      "/api/auth/logout",
      { method: "POST", headers: { cookie: `hookka_session=${tok}` } },
      {},
      ctx,
    );
    assert.ok(res.status < 400, String(res.status));
    assert.equal(m.sessions.length, 0, legacy ? "legacy row" : "hashed row");
  }
});

test("sessions: the device list marks the current session for hashed and legacy rows, and never shows a token", async () => {
  const hashed = await hashLib.sessionRowKey("zztest-phone");
  const m = makeDb([zzUser()], [
    { token: hashed, userId: "zz-user", createdAt: "2026-12-10", expiresAt: future() },
    { token: "zztest-laptop", userId: "zz-user", createdAt: "2026-12-09", expiresAt: future() },
  ]);
  const fromPhone = await sessLib.listOwnSessions(m.db, "zz-user", "zztest-phone");
  assert.equal(fromPhone.filter((s) => s.current).length, 1);
  const fromLaptop = await sessLib.listOwnSessions(m.db, "zz-user", "zztest-laptop");
  assert.equal(fromLaptop.filter((s) => s.current).length, 1);
  // The same session has the same id before and after 0266 hashes its row.
  const legacyId = fromPhone.find((s) => !s.current).id;
  const m2 = makeDb([zzUser()], [{ token: await hashLib.sessionRowKey("zztest-laptop"), userId: "zz-user", createdAt: "2026-12-09", expiresAt: future() }]);
  assert.equal((await sessLib.listOwnSessions(m2.db, "zz-user", null))[0].id, legacyId, "id stable across the migration");
  assert.doesNotMatch(JSON.stringify(fromPhone), /zztest-phone|zztest-laptop|h1:/);
});
