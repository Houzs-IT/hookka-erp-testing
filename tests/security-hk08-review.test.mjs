// ---------------------------------------------------------------------------
// security-hk08-review.test.mjs — HK-08 independent review (2026-12-16).
//
//   M3  The "must set 2FA up" rule for SUPER_ADMIN / ADMIN / FINANCE is
//       enforced on the SERVER: /login hands a hard-case account a SETUP-ONLY
//       session, and auth-middleware lets that session call only the 2FA setup,
//       /me and /logout. Binding an authenticator needs the password again
//       (step-up), audited.
//   S1  A TOTP code is accepted once per 30-second step (no replay).
//   S2  The code-attempt throttle is an atomic DB counter, fails closed, and
//       counts only after the password step is proven.
//   S4  Reset 2FA needs the Super Admin's OWN current code; not on yourself.
//   S5  A recovery code is burned atomically (two racing requests, one wins).
//   S6  /totp/disable needs the current code.
//   S7  connect-login: one challenge, one success.
//   S3  Google sign-in obeys the same gates (disabled / 2FA / privileged).
//
// Behavioural over an in-memory DB that models the atomic statements for real
// (a stub that said "yes" to every UPDATE … RETURNING would prove nothing).
// ZZTEST users only; the network is disabled.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
  throw new Error("network disabled in security-hk08-review.test.mjs");
};

const imp = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const pwLib = await imp("src/api/lib/password.ts");
const totpLib = await imp("src/api/lib/totp.ts");
const pendingLib = await imp("src/api/lib/totp-pending.ts");
const { default: authRoute } = await imp("src/api/routes/auth.ts");
const { default: totpRoute } = await imp("src/api/routes/auth-totp.ts");
const { default: usersRoute } = await imp("src/api/routes/users.ts");
const { default: connectRoute } = await imp("src/api/routes/connect-login.ts");
const { authMiddleware } = await imp("src/api/lib/auth-middleware.ts");

const PASSWORD = "zztest-password-not-real";
const PW_HASH = await pwLib.hashPassword(PASSWORD);
const ctx = { waitUntil() {}, passThroughOnException() {} };

/** Run `fn` with Date.now() pinned (the policy depends on the date). */
async function at(iso, fn) {
  const real = Date.now;
  const ms = Date.parse(iso);
  Date.now = () => ms;
  try {
    return await fn();
  } finally {
    Date.now = real;
  }
}

function zzUser(over = {}) {
  return {
    id: "zz-user",
    email: "zztest-user@hookka.example",
    passwordHash: PW_HASH,
    role: "SUPER_ADMIN",
    isActive: 1,
    displayName: "ZZTEST",
    orgId: "zztest-org",
    totpSecret: null,
    totpEnrolledAt: null,
    totpRecoveryHashes: null,
    totp_last_step: null,
    privilegedSince: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

/**
 * In-memory DB: users, user_sessions, totp_pending_logins, totp_attempts,
 * audit_events. Reads return COPIES, as a real database would, so two racing
 * requests each hold their own snapshot.
 */
function makeDb(users, { attemptsBroken = false, afterClear = null } = {}) {
  const sessions = new Map(); // token -> { userId, expiresAt }
  const pendings = new Map();
  const attempts = new Map();
  const audits = [];
  const userUpdates = [];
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
        if (/INSERT INTO totp_attempts/i.test(s)) {
          if (attemptsBroken) throw new Error("db down");
          const n = (attempts.get(b[0]) ?? 0) + 1;
          attempts.set(b[0], n);
          return { attempts: n };
        }
        if (/^UPDATE users SET totp_last_step/i.test(s)) {
          const [step, uid] = b;
          const u = find(uid);
          if (!u || (u.totp_last_step != null && !(u.totp_last_step < step))) return null;
          u.totp_last_step = step;
          return { id: uid };
        }
        if (/^UPDATE users SET totpRecoveryHashes = \? WHERE id = \? AND totpRecoveryHashes = \?/i.test(s)) {
          const [next, uid, prev] = b;
          const u = find(uid);
          if (!u || u.totpRecoveryHashes !== prev) return null;
          u.totpRecoveryHashes = next;
          return { id: uid };
        }
        if (/^SELECT totp_pending_secret AS ps/i.test(s)) {
          const u = find(b[0]);
          return u ? { ps: u.totp_pending_secret ?? null, pe: u.totp_pending_expires ?? null, pr: u.totp_pending_recovery ?? null } : null;
        }
        if (/^SELECT totp_reenroll_until AS ru/i.test(s)) {
          const u = find(b[0]);
          return u ? { ru: u.totp_reenroll_until ?? null } : null;
        }
        if (/^UPDATE users SET totpSecret = totp_pending_secret/i.test(s)) {
          const [enrolledAt, hashes, uid, secret, now, now2] = b;
          const u = find(uid);
          if (!u || u.totp_pending_secret !== secret || !(u.totp_pending_expires > now)) return null;
          if (u.totpEnrolledAt && !(u.totp_reenroll_until && u.totp_reenroll_until > now2)) return null;
          Object.assign(u, {
            totpSecret: u.totp_pending_secret,
            totpEnrolledAt: enrolledAt,
            totpRecoveryHashes: hashes,
            totp_pending_secret: null,
            totp_pending_expires: null,
            totp_pending_recovery: null,
            totp_reenroll_until: null,
          });
          userUpdates.push(["swapped", uid]);
          return { id: uid };
        }
        if (/^UPDATE users SET totp_reenroll_until = NULL/i.test(s)) {
          const [uid, now] = b;
          const u = find(uid);
          if (!u || !u.totp_reenroll_until || !(u.totp_reenroll_until > now)) return null;
          u.totp_reenroll_until = null;
          return { id: uid };
        }
        if (/^DELETE FROM totp_pending_logins WHERE token_hash = \? AND user_id = \?/i.test(s)) {
          const row = pendings.get(b[0]);
          if (!row || row.user_id !== b[1]) return null;
          pendings.delete(b[0]);
          return { token_hash: b[0] };
        }
        if (/FROM totp_pending_logins/i.test(s)) {
          const row = pendings.get(b[0]);
          return row ? { ...row } : null;
        }
        if (/FROM user_sessions s JOIN users u/i.test(s)) {
          const sess = sessions.get(b[0]);
          if (!sess) return null;
          const u = find(sess.userId);
          return { userId: sess.userId, expiresAt: sess.expiresAt, role: u.role, isActive: u.isActive, orgId: u.orgId };
        }
        if (/FROM users WHERE LOWER\(email\)/i.test(s)) {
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
        if (/SELECT token FROM user_sessions WHERE userId/i.test(s)) {
          return { results: [...sessions].filter(([, v]) => v.userId === b[0]).map(([token]) => ({ token })) };
        }
        return { results: [] };
      },
      async run() {
        if (/INSERT INTO user_sessions/i.test(s)) sessions.set(b[0], { userId: b[1], expiresAt: b[3] });
        else if (/DELETE FROM user_sessions WHERE token = \?/i.test(s)) sessions.delete(b[0]);
        else if (/DELETE FROM user_sessions WHERE userId = \?/i.test(s)) {
          for (const [k, v] of [...sessions]) if (v.userId === b[0]) sessions.delete(k);
        } else if (/INSERT INTO totp_pending_logins/i.test(s)) {
          pendings.set(b[0], { token_hash: b[0], user_id: b[1], created_at: b[2], expires_at: b[3] });
        } else if (/DELETE FROM totp_pending_logins WHERE user_id/i.test(s)) {
          for (const [k, v] of [...pendings]) if (v.user_id === b[0]) pendings.delete(k);
        } else if (/DELETE FROM totp_attempts/i.test(s)) attempts.delete(b[0]);
        else if (/INSERT INTO audit_events/i.test(s)) audits.push({ resourceId: b[5], action: b[6], after: b[8] });
        else if (/^UPDATE users SET totp_reenroll_until = \?/i.test(s)) find(b[1]).totp_reenroll_until = b[0];
        else if (/^UPDATE users SET totp_pending_secret = \?/i.test(s)) {
          Object.assign(find(b[3]), { totp_pending_secret: b[0], totp_pending_expires: b[1], totp_pending_recovery: b[2] });
          userUpdates.push(["pending-start", b[3]]);
        } else if (/^UPDATE users SET totp_pending_secret = NULL/i.test(s)) {
          Object.assign(find(b[0]), { totp_pending_secret: null, totp_pending_expires: null, totp_pending_recovery: null });
        }
        else if (/^UPDATE users SET totpSecret = \?, totpEnrolledAt = NULL/i.test(s)) {
          Object.assign(find(b[1]), { totpSecret: b[0], totpEnrolledAt: null });
          userUpdates.push(["setup-start", b[1]]);
        } else if (/^UPDATE users SET totpEnrolledAt = \?, totpRecoveryHashes = \?/i.test(s)) {
          Object.assign(find(b[2]), { totpEnrolledAt: b[0], totpRecoveryHashes: b[1] });
          userUpdates.push(["enrolled", b[2]]);
        } else if (/^UPDATE users SET totpSecret = NULL/i.test(s)) {
          Object.assign(find(b[0]), { totpSecret: null, totpEnrolledAt: null, totpRecoveryHashes: null });
          if (/totp_pending_secret = NULL/i.test(s)) {
            Object.assign(find(b[0]), { totp_pending_secret: null, totp_pending_expires: null, totp_pending_recovery: null });
          }
          if (/totp_reenroll_until = NULL/i.test(s)) find(b[0]).totp_reenroll_until = null;
          userUpdates.push(["cleared", b[0]]);
          // Lets a test run another request right after this commit.
          if (afterClear) { const f = afterClear; afterClear = null; await f(); }
        }
        return { success: true };
      },
    };
    return api;
  };
  return {
    db: { prepare, async batch(st) { for (const x of st) await x.run(); return []; } },
    sessions,
    pendings,
    attempts,
    audits,
    userUpdates,
  };
}

/** Route mounted behind a stand-in auth layer (DB, user id, role). */
function mount(route, at_, db, who) {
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
  a.route(at_, route);
  return a;
}

const json = (body, headers = {}) => ({
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});

async function login(users, db) {
  const res = await mount(authRoute, "/api/auth", db).request(
    "/api/auth/login",
    json({ email: users[0].email, password: PASSWORD }),
    {},
    ctx,
  );
  return { res, body: await res.json() };
}

const nowCode = async (secret, offsetSteps = 0) => {
  const { hotp, base32Decode } = totpLib._internals;
  return hotp(base32Decode(secret), Math.floor(Date.now() / 1000 / 30) + offsetSteps, 6);
};

// ---- M3: the policy and the setup-only session -----------------------------

test("M3: a privileged account created after the rollout gets a SETUP-ONLY session", async () => {
  const users = [zzUser({ createdAt: "2026-12-15T01:00:00.000Z" })];
  const m = makeDb(users);
  const { res, body } = await at("2026-12-16T09:00:00.000Z", () => login(users, m.db));
  assert.equal(res.status, 200);
  assert.equal(body.data.setupRequired, true);
  assert.equal(body.data.severity, "hard");
  const [[token, sess]] = [...m.sessions];
  assert.match(token, /^setup2fa_/, "the session must be the restricted kind");
  assert.ok(Date.parse(sess.expiresAt) - Date.parse("2026-12-16T09:00:00.000Z") <= 60 * 60 * 1000, "and short-lived");
});

test("M3: an account PROMOTED to a privileged role after the rollout is a hard case too", async () => {
  const users = [zzUser({ role: "FINANCE", privilegedSince: "2026-12-15T08:00:00.000Z" })];
  const m = makeDb(users);
  const { body } = await at("2026-12-16T09:00:00.000Z", () => login(users, m.db));
  assert.equal(body.data.setupRequired, true);
  assert.match([...m.sessions.keys()][0], /^setup2fa_/);
});

test("M3: an existing privileged account gets a full session during the 14-day grace", async () => {
  const users = [zzUser({ role: "ADMIN" })];
  const m = makeDb(users);
  const { body } = await at("2026-12-16T09:00:00.000Z", () => login(users, m.db));
  assert.equal(body.data.severity, "soft");
  assert.equal(body.data.setupRequired, undefined);
  assert.doesNotMatch([...m.sessions.keys()][0], /^setup2fa_/);
});

test("M3: once the grace has ended, EVERY privileged account without 2FA is restricted", async () => {
  for (const role of ["SUPER_ADMIN", "ADMIN", "FINANCE"]) {
    const users = [zzUser({ role })];
    const m = makeDb(users);
    const { body } = await at("2026-12-29T00:00:01.000Z", () => login(users, m.db));
    assert.equal(body.data.setupRequired, true, role);
    assert.match([...m.sessions.keys()][0], /^setup2fa_/, role);
  }
  const users = [zzUser({ role: "SALES" })];
  const m = makeDb(users);
  const { body } = await at("2027-02-01T00:00:00.000Z", () => login(users, m.db));
  assert.equal(body.data.setupRequired, undefined, "non-privileged roles are never restricted");
});

test("M3: the middleware lets a setup-only session reach ONLY setup-*, /me and /logout", async () => {
  const users = [zzUser({ createdAt: "2026-12-15T01:00:00.000Z" })];
  const m = makeDb(users);
  await at("2026-12-16T09:00:00.000Z", () => login(users, m.db));
  const [setupToken] = [...m.sessions.keys()];
  m.sessions.set("full-token-zz", { userId: "zz-user", expiresAt: "2099-01-01T00:00:00.000Z" });

  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", m.db);
    await next();
  });
  app.use("/api/*", authMiddleware);
  app.all("*", (c) => c.json({ reached: true }));
  const call = (path, token, method = "GET") =>
    app.request(path, { method, headers: { authorization: `Bearer ${token}` } }, {}, ctx);

  for (const p of ["/api/users", "/api/purchase-invoices", "/api/auth/totp/disable", "/api/auth/totp/dismiss-prompt"]) {
    const r = await call(p, setupToken, "POST");
    assert.equal(r.status, 403, p);
    assert.equal((await r.json()).setupRequired, true, p);
  }
  for (const p of ["/api/auth/totp/setup-start", "/api/auth/totp/setup-confirm", "/api/auth/logout"]) {
    assert.equal((await call(p, setupToken, "POST")).status, 200, p);
  }
  assert.equal((await call("/api/auth/me", setupToken)).status, 200);
  assert.equal((await call("/api/users", "full-token-zz")).status, 200, "a full session is unaffected");
});

test("M3: setup-start and setup-confirm need the password again (step-up), audited", async () => {
  const users = [zzUser({})];
  const m = makeDb(users);
  const app = mount(totpRoute, "/api/auth/totp", m.db, users[0]);
  const call = (p, body) => app.request(`/api/auth/totp/${p}`, json(body), {}, ctx);

  const none = await call("setup-start", {});
  assert.equal(none.status, 403);
  assert.equal((await none.json()).stepUpRequired, true);
  const wrong = await call("setup-start", { password: "zztest-wrong" });
  assert.equal(wrong.status, 403);
  assert.equal(m.userUpdates.length, 0, "no secret is written without the password");
  assert.ok(m.audits.some((a) => a.action === "totp.step-up.fail"));

  const ok = await call("setup-start", { password: PASSWORD });
  assert.equal(ok.status, 200);
  const { secret } = await ok.json();
  assert.ok(m.audits.some((a) => a.action === "totp.step-up"));

  const code = await nowCode(secret);
  const noPw = await call("setup-confirm", { code });
  assert.equal(noPw.status, 403, "confirm needs the password too");
  assert.equal(users[0].totpEnrolledAt, null);
  const done = await call("setup-confirm", { code, password: PASSWORD });
  assert.equal(done.status, 200, await done.clone().text());
  const out = await done.json();
  assert.ok(users[0].totpEnrolledAt, "2FA is on");
  assert.equal(out.recoveryCodes.length, 8, "recovery codes are issued once");
});

test("M3: confirming setup on a setup-only session swaps it for a full session", async () => {
  const users = [zzUser({ createdAt: "2026-12-15T01:00:00.000Z" })];
  const m = makeDb(users);
  await at("2026-12-16T09:00:00.000Z", () => login(users, m.db));
  const [setupToken] = [...m.sessions.keys()];
  const app = mount(totpRoute, "/api/auth/totp", m.db, users[0]);
  const cookie = { cookie: `hookka_session=${setupToken}` };
  const start = await app.request("/api/auth/totp/setup-start", json({ password: PASSWORD }, cookie), {}, ctx);
  const { secret } = await start.json();
  const done = await app.request(
    "/api/auth/totp/setup-confirm",
    json({ code: await nowCode(secret), password: PASSWORD }, cookie),
    {},
    ctx,
  );
  assert.equal(done.status, 200);
  assert.equal(m.sessions.has(setupToken), false, "the restricted session is gone");
  const tokens = [...m.sessions.keys()];
  assert.equal(tokens.length, 1);
  assert.doesNotMatch(tokens[0], /^setup2fa_/, "and a full one replaces it");
  assert.match(done.headers.get("set-cookie") ?? "", new RegExp(`hookka_session=${tokens[0]}`));
});

// ---- S1 / S2 / S5: login-verify -------------------------------------------

async function enrolledUser(over = {}) {
  const secret = totpLib.generateSecret();
  return zzUser({
    totpSecret: secret,
    totpEnrolledAt: "2026-12-01T00:00:00.000Z",
    totpRecoveryHashes: JSON.stringify([await totpLib.hashRecoveryCode("zz-user", "ZZRECOVERY01")]),
    ...over,
  });
}

const verify = (m, body) =>
  mount(totpRoute, "/api/auth/totp", m.db).request("/api/auth/totp/login-verify", json(body), {}, ctx);

test("S1: the same TOTP code cannot sign in twice (no replay within its window)", async () => {
  const users = [await enrolledUser()];
  const m = makeDb(users);
  const code = await nowCode(users[0].totpSecret);
  const t1 = await pendingLib.issuePendingTotpToken(m.db, "zz-user");
  const t2 = await pendingLib.issuePendingTotpToken(m.db, "zz-user");
  assert.equal((await verify(m, { userId: "zz-user", code, pendingToken: t1 })).status, 200);
  const replay = await verify(m, { userId: "zz-user", code, pendingToken: t2 });
  assert.equal(replay.status, 401, "a code already used is refused");
  assert.equal(m.sessions.size, 1);
  const older = await nowCode(users[0].totpSecret, -1);
  const t3 = await pendingLib.issuePendingTotpToken(m.db, "zz-user");
  assert.equal((await verify(m, { userId: "zz-user", code: older, pendingToken: t3 })).status, 401, "an OLDER step is refused too");
});

test("S2: wrong codes are throttled by a DB counter, only after the password step", async () => {
  const users = [await enrolledUser()];
  const m = makeDb(users);
  // Without a valid pending token nothing is counted — nobody can lock the
  // account out without its password.
  for (let i = 0; i < 15; i++) await verify(m, { userId: "zz-user", code: "000000", pendingToken: "zz-bogus" });
  assert.equal(m.attempts.get("zz-user") ?? 0, 0);

  const t = await pendingLib.issuePendingTotpToken(m.db, "zz-user");
  for (let i = 0; i < 10; i++) {
    assert.equal((await verify(m, { userId: "zz-user", code: "000000", pendingToken: t })).status, 401);
  }
  const eleventh = await verify(m, { userId: "zz-user", code: await nowCode(users[0].totpSecret), pendingToken: t });
  assert.equal(eleventh.status, 429, "the 11th attempt is refused even with the right code");
  assert.equal(m.sessions.size, 0);
});

test("S2: if the attempt counter cannot be written, the code is refused (fail closed)", async () => {
  const users = [await enrolledUser()];
  const m = makeDb(users, { attemptsBroken: true });
  const t = await pendingLib.issuePendingTotpToken(m.db, "zz-user");
  const r = await verify(m, { userId: "zz-user", code: await nowCode(users[0].totpSecret), pendingToken: t });
  assert.equal(r.status, 503);
  assert.equal(m.sessions.size, 0);
});

test("S5: one recovery code, two racing sign-ins → exactly one session", async () => {
  const users = [await enrolledUser()];
  const m = makeDb(users);
  const t1 = await pendingLib.issuePendingTotpToken(m.db, "zz-user");
  const t2 = await pendingLib.issuePendingTotpToken(m.db, "zz-user");
  const [a, b] = await Promise.all([
    verify(m, { userId: "zz-user", code: "ZZRECOVERY01", pendingToken: t1 }),
    verify(m, { userId: "zz-user", code: "ZZRECOVERY01", pendingToken: t2 }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 401]);
  assert.equal(m.sessions.size, 1);
});

// ---- S6: /disable ----------------------------------------------------------

test("S6: turning 2FA off needs the current code, not just the password", async () => {
  const users = [await enrolledUser()];
  const m = makeDb(users);
  const app = mount(totpRoute, "/api/auth/totp", m.db, users[0]);
  const call = (body) => app.request("/api/auth/totp/disable", json(body), {}, ctx);
  assert.equal((await call({ password: PASSWORD })).status, 403, "no code, no recovery sign-in → refused");
  assert.equal((await call({ password: PASSWORD, code: "000000" })).status, 403);
  assert.ok(users[0].totpEnrolledAt, "still on");
  assert.equal((await call({ password: PASSWORD, code: await nowCode(users[0].totpSecret) })).status, 200);
  assert.equal(users[0].totpEnrolledAt, null);
});

// ---- S4: Reset 2FA ---------------------------------------------------------

test("S4: Reset 2FA needs the Super Admin's OWN current code, and not on yourself", async () => {
  const admin = await enrolledUser({ id: "zz-admin", email: "zztest-admin@hookka.example" });
  const target = await enrolledUser({ id: "zz-lost", email: "zztest-lost@hookka.example" });
  const m = makeDb([admin, target]);
  const app = mount(usersRoute, "/api/users", m.db, { id: "zz-admin", role: "SUPER_ADMIN" });
  const call = (id, body) => app.request(`/api/users/${id}/reset-2fa`, json(body), {}, ctx);

  assert.equal((await call("zz-admin", { code: await nowCode(admin.totpSecret) })).status, 400, "not on yourself");
  assert.equal((await call("zz-lost", {})).status, 403, "no code, no reset");
  assert.equal((await call("zz-lost", { code: "000000" })).status, 403);
  assert.ok(target.totpEnrolledAt, "target untouched so far");
  const ok = await call("zz-lost", { code: await nowCode(admin.totpSecret) });
  assert.equal(ok.status, 200, await ok.clone().text());
  assert.equal(target.totpEnrolledAt, null);

  // An admin who has no 2FA of their own cannot reset anyone's.
  const bare = zzUser({ id: "zz-bare", email: "zztest-bare@hookka.example" });
  const t2 = await enrolledUser({ id: "zz-t2", email: "zztest-t2@hookka.example" });
  const m2 = makeDb([bare, t2]);
  const r = await mount(usersRoute, "/api/users", m2.db, { id: "zz-bare", role: "SUPER_ADMIN" }).request(
    "/api/users/zz-t2/reset-2fa",
    json({ code: "123456" }),
    {},
    ctx,
  );
  assert.equal(r.status, 403);
  assert.ok(t2.totpEnrolledAt);
});

// ---- S7: connect-login -----------------------------------------------------

test("S7: a connect-login challenge works once, even when raced", async () => {
  const users = [await enrolledUser()];
  const m = makeDb(users);
  const env = { CONNECT_LOGIN_KEY: "zztest-connect-key-not-real" };
  const app = mount(connectRoute, "/api/connect", m.db);
  const call = (body) =>
    app.request(
      "/api/connect/verify-login",
      json(body, { authorization: `Bearer ${env.CONNECT_LOGIN_KEY}` }),
      env,
      ctx,
    );
  const step1 = await (await call({ email: users[0].email, password: PASSWORD })).json();
  assert.equal(step1.twoStep, true);
  // Two still-valid recovery codes, sent at once on ONE challenge: only the
  // atomic burn of the challenge can stop the second from succeeding.
  users[0].totpRecoveryHashes = JSON.stringify([
    await totpLib.hashRecoveryCode("zz-user", "ZZRECOVERY01"),
    await totpLib.hashRecoveryCode("zz-user", "ZZRECOVERY02"),
  ]);
  const [a, b] = await Promise.all([
    call({ challenge: step1.challenge, code: "ZZRECOVERY01" }),
    call({ challenge: step1.challenge, code: "ZZRECOVERY02" }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 401], "the same challenge cannot be answered twice");
});

// ---- S3 + promotion tracking (structural: the OAuth exchange and the full
// user-update flow need live services to drive end-to-end) ------------------

test("S3: the Google callback refuses disabled, 2FA and privileged accounts BEFORE any session", () => {
  const src = readFileSync(new URL("../src/api/routes/auth-oauth.ts", import.meta.url), "utf8");
  const gate = src.indexOf("SELECT role, isActive, totpEnrolledAt FROM users WHERE id = ?");
  const session = src.indexOf("INSERT INTO user_sessions");
  assert.ok(gate > 0 && gate < session, "the gate must sit before the session insert");
  const between = src.slice(gate, session);
  assert.match(between, /isActive === 1/);
  assert.match(between, /gate\.totpEnrolledAt \|\| isPrivilegedRole\(gate\.role\)/);
  assert.equal((between.match(/return c\.json\(/g) || []).length, 2, "both refusals return");
});

test("M3: a promotion into a privileged role records privileged_since", () => {
  const src = readFileSync(new URL("../src/api/routes/users.ts", import.meta.url), "utf8");
  assert.match(
    src,
    /if \(roleChanged && isPrivilegedRole\(merged\.role\) && !isPrivilegedRole\(existing\.role\)\) \{\s*await markPrivilegedSince\(c\.var\.DB, id\);/,
  );
});

// ---- Re-review (2026-12-16 #2) --------------------------------------------

test("re-review 1: the MCP authorize page treats a setup-only session as signed out", () => {
  const src = readFileSync(new URL("../src/api/routes/mcp.ts", import.meta.url), "utf8");
  const fn = src.slice(src.indexOf("async function sessionUser("), src.indexOf("// ── OAuth: register"));
  const guard = fn.indexOf("if (isSetupSessionToken(token)) return null;");
  assert.ok(guard > 0, "sessionUser refuses a setup-only session");
  assert.ok(guard < fn.indexOf("FROM user_sessions"), "before the session lookup");
});

test("re-review 1: no other route mounted before authMiddleware resolves the session cookie itself", () => {
  const worker = readFileSync(new URL("../src/api/worker.ts", import.meta.url), "utf8");
  const gate = worker.indexOf('app.use("/api/*", authMiddleware);');
  assert.ok(gate > 0);
  const before = worker.slice(0, gate);
  // Map imported identifiers → route files.
  const imports = new Map();
  for (const m of worker.matchAll(/import\s+(\w+)(?:,\s*\{[^}]*\})?\s+from\s+"\.\/routes\/([\w-]+)"/g)) imports.set(m[1], m[2]);
  for (const m of worker.matchAll(/import\s+\{([^}]*)\}\s+from\s+"\.\/routes\/([\w-]+)"/g)) {
    for (const part of m[1].split(",")) {
      const name = part.trim().split(/\s+as\s+/).pop();
      if (name) imports.set(name, m[2]);
    }
  }
  const offenders = [];
  for (const m of before.matchAll(/app\.route\("[^"]+",\s*(\w+)\)/g)) {
    const file = imports.get(m[1]);
    if (!file) continue;
    const src = readFileSync(new URL(`../src/api/routes/${file}.ts`, import.meta.url), "utf8");
    if (/readCookie\([^)]*SESSION_COOKIE/.test(src) && !/isSetupSessionToken\(/.test(src)) offenders.push(file);
  }
  assert.deepEqual(offenders, [], "a pre-auth route reading the session cookie must refuse setup-only sessions");
});

test("re-review 2: Connect sign-in refuses a privileged account that must set 2FA up", async () => {
  const users = [zzUser({ createdAt: "2026-12-15T01:00:00.000Z" })];
  const m = makeDb(users);
  const env = { CONNECT_LOGIN_KEY: "zztest-connect-key-not-real" };
  const res = await at("2026-12-16T09:00:00.000Z", () =>
    mount(connectRoute, "/api/connect", m.db).request(
      "/api/connect/verify-login",
      json({ email: users[0].email, password: PASSWORD }, { authorization: `Bearer ${env.CONNECT_LOGIN_KEY}` }),
      env,
      ctx,
    ),
  );
  assert.equal(res.status, 403);
  const body = await res.json();
  assert.equal(body.setupRequired, true);
  assert.equal(body.ok, undefined, "no Connect identity on the password alone");
  // A grace-period account (created before the rollout) still signs in.
  const old = [zzUser({ id: "zz-old", email: "zztest-old@hookka.example" })];
  const m2 = makeDb(old);
  const ok = await at("2026-12-16T09:00:00.000Z", () =>
    mount(connectRoute, "/api/connect", m2.db).request(
      "/api/connect/verify-login",
      json({ email: old[0].email, password: PASSWORD }, { authorization: `Bearer ${env.CONNECT_LOGIN_KEY}` }),
      env,
      ctx,
    ),
  );
  assert.equal(ok.status, 200);
});

test("re-review 5: a recovery-code sign-in lets the person set up a new phone, once", async () => {
  const users = [await enrolledUser()];
  const m = makeDb(users);
  const t = await pendingLib.issuePendingTotpToken(m.db, "zz-user");
  const signIn = await verify(m, { userId: "zz-user", code: "ZZRECOVERY01", pendingToken: t });
  assert.equal(signIn.status, 200);
  assert.equal((await signIn.json()).data.recoveryReenroll, true);
  assert.equal(JSON.parse(users[0].totpRecoveryHashes).length, 0, "that was the last recovery code");

  const app = mount(totpRoute, "/api/auth/totp", m.db, users[0]);
  const start = await app.request("/api/auth/totp/setup-start", json({ password: PASSWORD }), {}, ctx);
  assert.equal(start.status, 200, "re-enroll allowed right after the recovery sign-in");
  const { secret } = await start.json();
  const done = await app.request("/api/auth/totp/setup-confirm", json({ code: await nowCode(secret), password: PASSWORD }), {}, ctx);
  assert.equal(done.status, 200);
  assert.ok(m.audits.some((a) => a.action === "totp.recovery-reenroll"));
  assert.equal((await done.json()).recoveryCodes.length, 8, "fresh recovery codes");
  // Single-use: no second rotation from the same sign-in.
  const again = await app.request("/api/auth/totp/setup-start", json({ password: PASSWORD }), {}, ctx);
  assert.equal(again.status, 409);
});

test("re-review 5: turning 2FA off works with password + a recovery code, or right after a recovery sign-in", async () => {
  {
    const users = [await enrolledUser()];
    const m = makeDb(users);
    const app = mount(totpRoute, "/api/auth/totp", m.db, users[0]);
    const r = await app.request("/api/auth/totp/disable", json({ password: PASSWORD, code: "ZZRECOVERY01" }), {}, ctx);
    assert.equal(r.status, 200);
    assert.equal(users[0].totpEnrolledAt, null);
    assert.ok(m.audits.some((a) => a.action === "totp.disable" && /recovery/.test(String(a.after))));
  }
  {
    const users = [await enrolledUser({ totp_reenroll_until: "2099-01-01T00:00:00.000Z" })];
    const m = makeDb(users);
    const app = mount(totpRoute, "/api/auth/totp", m.db, users[0]);
    const r = await app.request("/api/auth/totp/disable", json({ password: PASSWORD }), {}, ctx);
    assert.equal(r.status, 200, "the recovery sign-in window stands in for a code");
    assert.ok(m.audits.some((a) => a.action === "totp.disable" && /recovery-sign-in/.test(String(a.after))));
  }
  {
    const users = [await enrolledUser()];
    const m = makeDb(users);
    const app = mount(totpRoute, "/api/auth/totp", m.db, users[0]);
    const r = await app.request("/api/auth/totp/disable", json({ password: "zztest-wrong", code: "ZZRECOVERY01" }), {}, ctx);
    assert.equal(r.status, 401, "the password is still required");
    assert.ok(users[0].totpEnrolledAt);
  }
});

test("re-review 6: the break-glass doc clears every totp column and writes an audit row, with no secret", () => {
  const doc = readFileSync(new URL("../docs/BREAK-GLASS-2FA.md", import.meta.url), "utf8");
  for (const col of ["totp_secret", "totp_enrolled_at", "totp_recovery_hashes", "totp_last_step", "totp_reenroll_until"]) {
    assert.match(doc, new RegExp(`${col}\\s*= NULL`), col);
  }
  assert.match(doc, /INSERT INTO audit_events/);
  assert.match(doc, /'totp\.admin-reset'/);
  assert.match(doc, /WHERE id = '<USER_ID>'/);
  assert.doesNotMatch(doc, /otpauth:\/\/|[A-Z2-7]{32}/, "no secret in the doc");
});

// ---- Re-review #3: setup never touches the live 2FA until it is confirmed ----

const connectCall = (m, body) => {
  const env = { CONNECT_LOGIN_KEY: "zztest-connect-key-not-real" };
  return mount(connectRoute, "/api/connect", m.db).request(
    "/api/connect/verify-login",
    json(body, { authorization: `Bearer ${env.CONNECT_LOGIN_KEY}` }),
    env,
    ctx,
  );
};

for (const role of ["SUPER_ADMIN", "SALES"]) {
  test(`re-review 3: an abandoned re-enroll leaves the old 2FA in force (${role})`, async () => {
    const users = [await enrolledUser({ role, totp_reenroll_until: "2099-01-01T00:00:00.000Z" })];
    const oldSecret = users[0].totpSecret;
    const oldHashes = users[0].totpRecoveryHashes;
    const m = makeDb(users);
    const app = mount(totpRoute, "/api/auth/totp", m.db, users[0]);
    const start = await app.request("/api/auth/totp/setup-start", json({ password: PASSWORD }), {}, ctx);
    assert.equal(start.status, 200);
    // ... and the person walks away.
    assert.equal(users[0].totpSecret, oldSecret, "live secret untouched");
    assert.ok(users[0].totpEnrolledAt, "still enrolled");
    assert.equal(users[0].totpRecoveryHashes, oldHashes, "recovery codes untouched");

    const { body } = await login(users, m.db);
    assert.equal(body.totpRequired, true, "password alone does not sign in");
    assert.equal(m.sessions.size, 0);
    const c1 = await (await connectCall(m, { email: users[0].email, password: PASSWORD })).json();
    assert.equal(c1.twoStep, true, "Connect still asks for the code");
    assert.equal(c1.ok, undefined);

    // The OLD authenticator still signs in.
    const t = await pendingLib.issuePendingTotpToken(m.db, "zz-user");
    const ok = await verify(m, { userId: "zz-user", code: await nowCode(oldSecret), pendingToken: t });
    assert.equal(ok.status, 200);
  });
}

test("re-review 3: confirming swaps the secret in and retires the old code and recovery codes", async () => {
  const users = [await enrolledUser({ totp_reenroll_until: "2099-01-01T00:00:00.000Z" })];
  const oldSecret = users[0].totpSecret;
  const m = makeDb(users);
  const app = mount(totpRoute, "/api/auth/totp", m.db, users[0]);
  const { secret } = await (await app.request("/api/auth/totp/setup-start", json({ password: PASSWORD }), {}, ctx)).json();
  assert.notEqual(secret, oldSecret);
  // A code from the OLD secret does not confirm the new one.
  const wrong = await app.request("/api/auth/totp/setup-confirm", json({ code: await nowCode(oldSecret, 1), password: PASSWORD }), {}, ctx);
  assert.equal(wrong.status, 400);
  const done = await app.request("/api/auth/totp/setup-confirm", json({ code: await nowCode(secret), password: PASSWORD }), {}, ctx);
  assert.equal(done.status, 200, await done.clone().text());
  assert.equal(users[0].totpSecret, secret, "new secret is live");
  assert.equal(users[0].totp_pending_secret, null, "pending cleared");
  assert.equal(users[0].totp_reenroll_until, null, "window burned");

  const t1 = await pendingLib.issuePendingTotpToken(m.db, "zz-user");
  const oldCode = await verify(m, { userId: "zz-user", code: await nowCode(oldSecret, -1), pendingToken: t1 });
  assert.notEqual(oldCode.status, 200, "old authenticator retired");
  const t2 = await pendingLib.issuePendingTotpToken(m.db, "zz-user");
  const oldRecovery = await verify(m, { userId: "zz-user", code: "ZZRECOVERY01", pendingToken: t2 });
  assert.notEqual(oldRecovery.status, 200, "old recovery code retired");
});

test("re-review 3: an expired setup cannot be confirmed", async () => {
  const users = [zzUser({ role: "SALES" })];
  const m = makeDb(users);
  const app = mount(totpRoute, "/api/auth/totp", m.db, users[0]);
  const t0 = "2026-12-16T09:00:00.000Z";
  const start = await at(t0, () => app.request("/api/auth/totp/setup-start", json({ password: PASSWORD }), {}, ctx));
  const { secret } = await start.json();
  const late = "2026-12-16T09:31:00.000Z";
  const res = await at(late, async () =>
    app.request("/api/auth/totp/setup-confirm", json({ code: await nowCode(secret), password: PASSWORD }), {}, ctx),
  );
  assert.equal(res.status, 400);
  assert.equal(users[0].totpEnrolledAt, null);
  assert.equal(users[0].totpSecret, null, "the expired secret never became live");
});

test("re-review 3: the legacy /enroll path also waits for /verify before touching the live 2FA", async () => {
  const users = [zzUser({ role: "SALES" })];
  const m = makeDb(users);
  const app = mount(totpRoute, "/api/auth/totp", m.db, users[0]);
  const res = await app.request("/api/auth/totp/enroll", json({ password: PASSWORD }), {}, ctx);
  assert.equal(res.status, 200);
  const { data } = await res.json();
  assert.equal(users[0].totpSecret, null, "nothing live yet");
  assert.equal(users[0].totpRecoveryHashes, null);
  const v = await app.request("/api/auth/totp/verify", json({ code: await nowCode(data.secret), password: PASSWORD }), {}, ctx);
  assert.equal(v.status, 200, await v.clone().text());
  assert.equal(users[0].totpSecret, data.secret);
  assert.ok(users[0].totpEnrolledAt);
  assert.equal(JSON.parse(users[0].totpRecoveryHashes).length, 8);
});

// ---- Re-review #4: turning 2FA off is ONE statement --------------------------

for (const path of ["disable", "reset-2fa"]) {
  test(`re-review 4: a setup-confirm right after ${path} cannot switch a pending secret on`, async () => {
    const users = [
      await enrolledUser({ totp_reenroll_until: "2099-01-01T00:00:00.000Z" }),
      await enrolledUser({ id: "zz-admin", email: "zztest-admin@hookka.example" }),
    ];
    let confirm = null;
    const m = makeDb(users, { afterClear: async () => { confirm = await confirmNow(); } });
    const app = mount(totpRoute, "/api/auth/totp", m.db, users[0]);
    const start = await app.request("/api/auth/totp/setup-start", json({ password: PASSWORD }), {}, ctx);
    assert.equal(start.status, 200);
    const { secret } = await start.json();
    const confirmNow = async () =>
      app.request("/api/auth/totp/setup-confirm", json({ code: await nowCode(secret), password: PASSWORD }), {}, ctx);

    let res;
    if (path === "disable") {
      res = await app.request("/api/auth/totp/disable", json({ password: PASSWORD, code: "ZZRECOVERY01" }), {}, ctx);
    } else {
      const admin = mount(usersRoute, "/api/users", m.db, users[1]);
      res = await admin.request(
        "/api/users/zz-user/reset-2fa",
        json({ code: await nowCode(users[1].totpSecret) }),
        {},
        ctx,
      );
    }
    assert.equal(res.status, 200, await res.clone().text());
    assert.ok(confirm, "the racing confirm ran");
    assert.notEqual(confirm.status, 200, "the racing confirm is refused");
    assert.equal(users[0].totpEnrolledAt, null, "2FA stays off");
    assert.equal(users[0].totpSecret, null);
    assert.equal(users[0].totp_pending_secret, null, "no pending secret survives");
    assert.equal(users[0].totp_reenroll_until, null, "recovery window closed");
  });
}
