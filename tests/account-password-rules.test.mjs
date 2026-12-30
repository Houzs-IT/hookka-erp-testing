// ---------------------------------------------------------------------------
// One password rule wherever a password is set, and a changed password ends
// every session and connected AI app of that account. In-memory fakes only.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";

const auth = (await import("../src/api/routes/auth.ts")).default;
const users = (await import("../src/api/routes/users.ts")).default;
const { hashPassword } = await import("../src/api/lib/password.ts");
const { hashResetToken } = await import("../src/api/lib/reset-token.ts");

const OLD = "Old-Passw0rd!x";
const GOOD = "Fresh-Passw0rd!9";

async function world() {
  const writes = [];
  const user = { id: "u1", email: "person@example.test", role: "STAFF", isActive: 1, passwordHash: await hashPassword(OLD), displayName: "P" };
  const hashed = await hashResetToken("link-token");
  const db = {
    prepare(sql) {
      let bound = [];
      const st = {
        bind(...a) { bound = a; return st; },
        async first() {
          if (/FROM password_reset_tokens/.test(sql)) return bound.includes(hashed) ? { token: hashed, email: user.email, expiresAt: "2999-01-01T00:00:00Z", usedAt: null } : null;
          if (/FROM user_invites/.test(sql)) return { token: "inv", email: "new@example.test", role: "STAFF", acceptedAt: null, expiresAt: "2999-01-01T00:00:00Z" };
          if (/FROM users/.test(sql)) return /LOWER\(email\).*LIMIT 1/.test(sql) ? null : user;
          return null;
        },
        async all() {
          if (/^UPDATE mcp_tokens/.test(sql)) writes.push({ sql, bound });
          if (/SELECT token FROM user_sessions/.test(sql)) return { results: [{ token: "sess-1" }] };
          return { results: [] };
        },
        async run() { writes.push({ sql, bound }); return { success: true, meta: { changes: 1 } }; },
      };
      return st;
    },
    async batch(stmts) { for (const s of stmts) await s.run(); return []; },
  };
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("DB", db); c.set("userId", "admin"); c.set("userRole", "SUPER_ADMIN"); if (c.req.path.startsWith("/auth")) c.set("userId", "u1"); await next(); });
  app.route("/auth", auth);
  app.route("/users", users);
  const post = (path, body) => app.request(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }, {});
  return { post, writes, ran: (re) => writes.filter((w) => re.test(w.sql)) };
}

test("a short password is refused by invitation, admin create and admin reset", async () => {
  const w = await world();
  for (const [path, body] of [
    ["/auth/accept-invite", { token: "inv", password: "secret1" }],
    ["/users", { email: "n@example.test", role: "STAFF", password: "secret1" }],
    ["/users/u1/reset-password", { newPassword: "secret1" }],
  ]) {
    const res = await w.post(path, body);
    assert.equal(res.status, 400, path);
    assert.match((await res.json()).error, /at least 12 characters/, path);
  }
  assert.equal(w.ran(/passwordHash/).length, 0);
});

test("changing or resetting a password ends sessions and AI apps, and clears the change-it mark", async () => {
  for (const [path, body] of [
    ["/auth/change-password", { oldPassword: OLD, newPassword: GOOD }],
    ["/auth/reset-password", { token: "link-token", newPassword: GOOD }],
  ]) {
    const w = await world();
    const res = await w.post(path, body);
    assert.equal(res.status, 200, path);
    assert.equal(w.ran(/DELETE FROM user_sessions WHERE userId/).length, 1, path);
    assert.ok(w.ran(/UPDATE mcp_tokens SET revoked_at/).length === 1, `${path}: AI connector tokens revoked`);
    assert.equal(w.ran(/must_change_password = FALSE/).length, 1, path);
  }
});

test("a wrong current password is not reported as a signed-out session", async () => {
  const w = await world();
  const res = await w.post("/auth/change-password", { oldPassword: "nope", newPassword: GOOD });
  assert.equal(res.status, 400);
});

test("an admin reset asks the person to change the password at next sign-in", async () => {
  const w = await world();
  assert.equal((await w.post("/users/u1/reset-password", { newPassword: GOOD })).status, 200);
  assert.equal(w.ran(/must_change_password = \?/)[0].bound[1], true);
});
