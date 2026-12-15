// ---------------------------------------------------------------------------
// security-hk08-totp-login.test.mjs — HK-08 (security audit 2026-12-15).
//
// 2FA was switched off at login (TOTP_LOGIN_ENFORCEMENT_ENABLED = false, the
// BUG-2026-08-04-006 kill switch), so an enrolled account signed in with the
// password alone. The gate is back on, the login page has the code step, and
// accounts without 2FA keep a safe rollout path (password still works; the
// privileged roles are prompted; Super Admin can reset a lost 2FA).
//
// Behavioural: the real /api/auth/login and /api/users/:id/reset-2fa handlers
// over an in-memory DB. ZZTEST users only; no network.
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
  throw new Error("network disabled in security-hk08-totp-login.test.mjs");
};

const imp = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const pwLib = await imp("src/api/lib/password.ts");
const totpLib = await imp("src/api/lib/totp.ts");
const { default: authRoute } = await imp("src/api/routes/auth.ts");
const { default: usersRoute } = await imp("src/api/routes/users.ts");

const PASSWORD = "zztest-password-not-real";

async function user(over) {
  return {
    id: "zz-user",
    email: "zztest-user@hookka.example",
    passwordHash: await pwLib.hashPassword(PASSWORD),
    role: "SUPER_ADMIN",
    isActive: 1,
    displayName: "ZZTEST",
    totpSecret: null,
    totpEnrolledAt: null,
    totpRecoveryHashes: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function makeDb(users) {
  const sessions = [];
  const updates = [];
  const prepare = (sql) => {
    let bound = [];
    const api = {
      bind(...a) {
        bound = a;
        return api;
      },
      async first() {
        if (/FROM users WHERE LOWER\(email\)/i.test(sql)) {
          return users.find((u) => u.email.toLowerCase() === String(bound[0]).toLowerCase()) ?? null;
        }
        if (/FROM users WHERE id = \?/i.test(sql)) return users.find((u) => u.id === bound[0]) ?? null;
        return null;
      },
      async all() {
        return { results: [] };
      },
      async run() {
        if (/INSERT INTO user_sessions/i.test(sql)) sessions.push(bound[1]);
        if (/UPDATE users SET totpSecret = NULL/i.test(sql)) {
          updates.push(bound[0]);
          const u = users.find((x) => x.id === bound[0]);
          if (u) Object.assign(u, { totpSecret: null, totpEnrolledAt: null, totpRecoveryHashes: null });
        }
        return { success: true };
      },
    };
    return api;
  };
  return {
    db: { prepare, async batch(st) { for (const s of st) await s.run(); return []; } },
    sessions,
    updates,
  };
}

function app(route, mount, db, role) {
  const a = new Hono();
  a.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("orgId", "zztest-org");
    if (role) {
      c.set("userRole", role);
      c.set("userId", "zz-admin");
    }
    await next();
  });
  a.route(mount, route);
  return a;
}

const ctx = { waitUntil() {}, passThroughOnException() {} };

/** Pin Date.now — the rollout policy depends on the date. */
async function at(iso, fn) {
  const real = Date.now;
  Date.now = () => Date.parse(iso);
  try {
    return await fn();
  } finally {
    Date.now = real;
  }
}

async function login(users, when = "2026-12-16T09:00:00.000Z") {
  return at(when, () => loginNow(users));
}

async function loginNow(users) {
  const { db, sessions } = makeDb(users);
  const res = await app(authRoute, "/api/auth", db).request(
    "/api/auth/login",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: users[0].email, password: PASSWORD }),
    },
    {},
    ctx,
  );
  return { res, body: await res.json(), sessions };
}

test("HK-08: an account with 2FA set up is asked for its code — no session from the password alone", async () => {
  const { res, body, sessions } = await login([
    await user({ totpSecret: totpLib.generateSecret(), totpEnrolledAt: "2026-12-01T00:00:00.000Z" }),
  ]);
  assert.equal(res.status, 200);
  assert.equal(body.totpRequired, true);
  assert.equal(typeof body.pendingToken, "string");
  assert.equal(body.data, undefined, "no user / csrf blob before the code");
  assert.equal(sessions.length, 0, "no session row");
  assert.equal(res.headers.get("set-cookie"), null, "no auth cookie");
});

test("HK-08 rollout: a Super Admin WITHOUT 2FA still signs in, and is prompted to set it up", async () => {
  const { res, body, sessions } = await login([await user({})]);
  assert.equal(res.status, 200);
  assert.equal(sessions.length, 1, "password-only sign-in still works — nobody is locked out");
  assert.equal(body.data.totpPromptRequired, true);
  assert.equal(body.data.severity, "soft", "an existing account is not forced during the grace");
});

test("HK-08 rollout: Finance and Admin are prompted too; other roles are not", async () => {
  for (const role of ["FINANCE", "ADMIN"]) {
    const { body } = await login([await user({ role })]);
    assert.equal(body.data.totpPromptRequired, true, `${role} is prompted`);
  }
  const { body } = await login([await user({ role: "SALES" })]);
  assert.equal(body.data.totpPromptRequired, undefined, "SALES is not prompted");
});

test("HK-08 rollout: a privileged account created after the rollout must set 2FA up at first sign-in", async () => {
  const { body, sessions } = await login([await user({ createdAt: "2026-12-15T01:00:00.000Z" })]);
  assert.equal(sessions.length, 1, "a session is issued — the setup-only kind (security-hk08-review)");
  assert.equal(body.data.severity, "hard");
  assert.equal(body.data.setupRequired, true);
});

test("HK-08: only a Super Admin can reach Reset 2FA (the step-up is in security-hk08-review)", async () => {
  const target = await user({ id: "zz-lost", totpSecret: "X", totpEnrolledAt: "2026-12-01T00:00:00.000Z" });
  const { db, updates } = makeDb([target]);
  const res = await app(usersRoute, "/api/users", db, "OFFICE").request(
    "/api/users/zz-lost/reset-2fa",
    { method: "POST" },
    {},
    ctx,
  );
  assert.equal(res.status, 403);
  assert.equal(updates.length, 0);
  assert.ok(target.totpEnrolledAt);
});

test("HK-08: the login page has the code step and sends the pending token", () => {
  const src = readFileSync(new URL("../src/pages/login.tsx", import.meta.url), "utf8");
  assert.match(src, /fetch\("\/api\/auth\/totp\/login-verify"/);
  assert.match(src, /JSON\.stringify\(\{ \.\.\.totpStep, code, rememberMe \}\)/);
  assert.doesNotMatch(src, /Two-factor sign-in isn't available yet/);
  const auth = readFileSync(new URL("../src/api/routes/auth.ts", import.meta.url), "utf8");
  assert.match(auth, /const TOTP_LOGIN_ENFORCEMENT_ENABLED = true;/);
});
