// Sign-in sessions are stored as a fingerprint; rows written before still work
// and are rewritten on use. Fake DB; no network.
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
const { Hono } = await import("hono");
const { authMiddleware } = await imp("src/api/lib/auth-middleware.ts");
const { resolveWorkerToken } = await imp("src/api/routes/worker-auth.ts");
const { sessionRowKey } = await imp("src/api/lib/session-token-hash.ts");
const { listOwnSessions, revokeOtherSessions } = await imp("src/api/lib/user-sessions.ts");

const FUTURE = new Date(Date.now() + 29 * 86400000).toISOString();

function makeDb(rows) {
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    async first() {
      const key = sql.includes("worker_tokens") || sql.includes("user_sessions") ? args : [];
      const row = rows.find((r) => key.includes(r.token));
      if (!row) return null;
      return { userId: "u-zz", workerId: "w-zz", expiresAt: FUTURE, role: "SALES", isActive: 1, status: "ACTIVE", stored: row.token };
    },
    async all() {
      return { results: rows.map((r) => ({ ...r, expiresAt: FUTURE, createdAt: "2026-01-01" })) };
    },
    async run() {
      if (/SET token = \?/.test(sql)) for (const r of rows) if (r.token === args[1]) r.token = args[0];
      if (/^DELETE FROM user_sessions WHERE userId = \? AND token IN/.test(sql)) {
        for (let i = rows.length - 1; i >= 0; i--) if (args.includes(rows[i].token)) rows.splice(i, 1);
      }
      return { meta: { changes: 1 } };
    },
  });
  return { prepare: (sql) => stmt(sql.replace(/\s+/g, " ").trim()) };
}

async function call(db, token) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db);
    await next();
  });
  app.use("/api/*", authMiddleware);
  app.get("/api/zz", (c) => c.json({ ok: true }));
  const res = await app.request("/api/zz", { headers: { authorization: `Bearer ${token}` } }, {}, { waitUntil: () => {} });
  return res.status;
}

test("a hashed session works, and its stored value cannot be presented", async () => {
  const stored = await sessionRowKey("zz-token");
  const db = makeDb([{ token: stored }]);
  assert.equal(await call(db, "zz-token"), 200);
  assert.equal(await call(db, stored), 401);
});

test("a session written before the change still works", async () => {
  assert.equal(await call(makeDb([{ token: "zz-old" }]), "zz-old"), 200);
});

test("the device list and 'sign out others' keep the current session in both forms", async () => {
  for (const current of [await sessionRowKey("zz-a"), "zz-a"]) {
    const rows = [{ token: current }, { token: await sessionRowKey("zz-b") }];
    const db = makeDb(rows);
    assert.equal((await listOwnSessions(db, "u-zz", "zz-a")).filter((s) => s.current).length, 1);
    assert.equal(await revokeOtherSessions(db, undefined, "u-zz", "zz-a"), 1);
    assert.deepEqual(rows.map((r) => r.token), [current]);
  }
});

test("a worker's old sign-in works and is rewritten to the fingerprint", async () => {
  const rows = [{ token: "zz-worker" }];
  const db = makeDb(rows);
  assert.equal(await resolveWorkerToken(db, "zz-worker"), "w-zz");
  assert.equal(rows[0].token, await sessionRowKey("zz-worker"));
  assert.equal(await resolveWorkerToken(db, "zz-worker"), "w-zz");
  assert.equal(await resolveWorkerToken(db, rows[0].token), null);
});
