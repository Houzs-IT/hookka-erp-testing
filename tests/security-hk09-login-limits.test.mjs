// ---------------------------------------------------------------------------
// security-hk09-login-limits.test.mjs — HK-09 (security audit 2026-12-15).
//
// 1. /api/auth/login was throttled only per `email:IP` in KV, so rotating IPs
//    gave unlimited guesses on one account. There is now a per-ACCOUNT counter
//    (lib/login-guard.ts): 20 failures in 15 minutes lock that account's
//    password step until the window ends, whatever the IP.
// 2. The global limiter only logged unless API_RATE_LIMIT_MODE=enforce. The
//    one-submit-per-person public surfaces (forgot / reset password, invite
//    acceptance, customer survey) now refuse over their cap in warn-only mode.
//
// Behavioural: the real login handler over an in-memory DB that models the
// login_failures upsert, and the real apiRateLimit middleware over a KV stub.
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
  throw new Error("network disabled in security-hk09-login-limits.test.mjs");
};

const imp = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const pwLib = await imp("src/api/lib/password.ts");
const { default: authRoute } = await imp("src/api/routes/auth.ts");
const { apiRateLimit } = await imp("src/api/lib/api-rate-limit.ts");

const PASSWORD = "zztest-Password-1!";
const EMAIL = "zztest-hk09@hookka.example";

async function makeDb() {
  const users = [
    {
      id: "zz-hk09",
      email: EMAIL,
      passwordHash: await pwLib.hashPassword(PASSWORD),
      role: "SALES",
      isActive: 1,
      displayName: "ZZTEST",
      totpSecret: null,
      totpEnrolledAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  ];
  const failures = new Map();
  const sessions = [];
  const prepare = (sql) => {
    let b = [];
    const api = {
      bind(...a) {
        b = a;
        return api;
      },
      async first() {
        if (/FROM users WHERE LOWER\(email\)/i.test(sql)) {
          return users.find((u) => u.email.toLowerCase() === String(b[0]).toLowerCase()) ?? null;
        }
        if (/SELECT window_start, failures FROM login_failures/i.test(sql)) {
          return failures.get(b[0]) ?? null;
        }
        if (/INSERT INTO login_failures/i.test(sql)) {
          const [key, now, floor] = b;
          const cur = failures.get(key);
          const next =
            !cur || cur.window_start < floor
              ? { window_start: now, failures: 1 }
              : { window_start: cur.window_start, failures: cur.failures + 1 };
          failures.set(key, next);
          return { failures: next.failures };
        }
        return null;
      },
      async all() {
        return { results: [] };
      },
      async run() {
        if (/DELETE FROM login_failures WHERE account_key = \?/i.test(sql)) failures.delete(b[0]);
        if (/INSERT INTO user_sessions/i.test(sql)) sessions.push(b[1]);
        return { success: true, meta: { changes: 1 } };
      },
    };
    return api;
  };
  return {
    db: { prepare, async batch(st) { for (const s of st) await s.run(); return []; } },
    failures,
    sessions,
  };
}

const ctx = { waitUntil() {}, passThroughOnException() {} };

function login(db, { email = EMAIL, password, ip }) {
  const a = new Hono();
  a.use("*", async (c, next) => {
    c.set("DB", db);
    await next();
  });
  a.route("/api/auth", authRoute);
  return a.request(
    "/api/auth/login",
    {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip },
      body: JSON.stringify({ email, password }),
    },
    {},
    ctx,
  );
}

test("HK-09: 20 wrong passwords from 20 different IPs lock the ACCOUNT, even for the right password", async () => {
  const { db, sessions } = await makeDb();
  for (let i = 0; i < 20; i++) {
    const r = await login(db, { password: `wrong-${i}`, ip: `198.51.100.${i + 1}` });
    assert.equal(r.status, 401, `attempt ${i + 1} is an ordinary wrong password`);
  }
  const locked = await login(db, { password: PASSWORD, ip: "203.0.113.77" });
  assert.equal(locked.status, 429, "a fresh IP does not reset the account lock");
  assert.equal(sessions.length, 0, "no session while locked");
});

test("HK-09: the lock ends with the window, and a correct password clears the count", async () => {
  const { db, failures, sessions } = await makeDb();
  const real = Date.now;
  try {
    Date.now = () => Date.parse("2026-12-16T09:00:00.000Z");
    for (let i = 0; i < 20; i++) await login(db, { password: "nope", ip: `198.51.100.${i + 1}` });
    assert.equal((await login(db, { password: PASSWORD, ip: "203.0.113.1" })).status, 429);
    Date.now = () => Date.parse("2026-12-16T09:16:00.000Z");
    const ok = await login(db, { password: PASSWORD, ip: "203.0.113.1" });
    assert.equal(ok.status, 200);
    assert.equal(sessions.length, 1);
    assert.equal(failures.size, 0, "success clears the account counter");
  } finally {
    Date.now = real;
  }
});

test("HK-09: unknown emails are counted the same way (a 429 does not reveal whether an account exists)", async () => {
  const { db } = await makeDb();
  const ghost = "zztest-nobody@hookka.example";
  for (let i = 0; i < 20; i++) {
    assert.equal((await login(db, { email: ghost, password: "x", ip: `198.51.100.${i + 1}` })).status, 401);
  }
  assert.equal((await login(db, { email: ghost, password: "x", ip: "203.0.113.9" })).status, 429);
});

test("HK-09: the counter key is a hash — no email address is stored", async () => {
  const { db, failures } = await makeDb();
  await login(db, { password: "wrong", ip: "198.51.100.1" });
  const keys = [...failures.keys()];
  assert.equal(keys.length, 1);
  assert.match(keys[0], /^e1:[0-9a-f]{64}$/);
  assert.ok(!keys[0].includes("zztest"));
});

// ---- 2. the global limiter --------------------------------------------------

function kvStub() {
  const store = new Map();
  return {
    async get(k) {
      return store.get(k) ?? null;
    },
    async put(k, v) {
      store.set(k, v);
    },
    async delete(k) {
      store.delete(k);
    },
  };
}

function limiterCtx(path, kv, env = {}) {
  return {
    req: { path, method: "POST", header: (n) => (n.toLowerCase() === "cf-connecting-ip" ? "198.51.100.9" : undefined) },
    env: { SESSION_CACHE: kv, ...env },
    get: () => undefined,
    res: { headers: { set() {} } },
    json: (body, status) => ({ status, body }),
  };
}

async function hammer(path, n, env) {
  const kv = kvStub();
  const mw = apiRateLimit();
  let refused = 0;
  for (let i = 0; i < n; i++) {
    const out = await mw(limiterCtx(path, kv, env), async () => {});
    if (out && out.status === 429) refused++;
  }
  return refused;
}

test("HK-09: one-submit public surfaces are capped even in warn-only mode", async () => {
  for (const p of ["/api/auth/forgot-password", "/api/auth/reset-password", "/api/auth/accept-invite"]) {
    assert.ok((await hammer(p, 8, {})) > 0, `${p}: 8 posts in a minute from one IP must hit the 5/min cap`);
  }
  assert.ok((await hammer("/api/public/survey/zz-token", 35, {})) > 0, "survey: 30/min cap enforced");
});

test("HK-09: ordinary paths stay warn-only unless API_RATE_LIMIT_MODE=enforce", async () => {
  assert.equal(await hammer("/api/auth/login", 15, {}), 0, "login keeps warn-only on the IP ceiling (shared office NAT)");
  assert.equal(await hammer("/api/public/do-qr/zz-token", 35, {}), 0, "driver QR keeps warn-only");
  assert.ok((await hammer("/api/auth/login", 15, { API_RATE_LIMIT_MODE: "enforce" })) > 0, "the switch still works");
});
