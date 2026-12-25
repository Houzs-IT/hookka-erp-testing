// ---------------------------------------------------------------------------
// Adding and inviting people: a switched-off account refuses the invitation at
// once, expired invitations stay listed, and the old address is told when a
// sign-in email changes. In-memory fakes only.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";

const users = (await import("../src/api/routes/users.ts")).default;

function world({ account, invites = [] } = {}) {
  const sent = [];
  const sql = [];
  const db = {
    prepare(q) {
      let bound = [];
      const st = {
        bind(...a) { bound = a; return st; },
        async first() {
          if (/SELECT id, isActive FROM users WHERE LOWER\(email\)/.test(q)) return account ?? null;
          if (/SELECT \* FROM users WHERE id/.test(q)) return account ?? null;
          return null;
        },
        async all() {
          sql.push(q);
          return { results: /FROM user_invites/.test(q) ? invites : [] };
        },
        async run() {
          sql.push(q);
          if (/INSERT INTO outbox_emails/.test(q)) sent.push(bound);
          return { success: true, meta: { changes: 1 } };
        },
      };
      return st;
    },
    async batch(list) { for (const s of list) await s.run(); return []; },
  };
  const hono = new Hono();
  hono.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("userId", "admin");
    c.set("userRole", "SUPER_ADMIN");
    await next();
  });
  hono.route("/", users);
  const call = async (method, path, body) => {
    const res = await hono.request(path, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined }, {});
    return { status: res.status, body: await res.json() };
  };
  return { call, sent, sql };
}

test("a switched-off account refuses the invitation and says how to fix it", async () => {
  const w = world({ account: { id: "u1", isActive: 0 } });
  const r = await w.call("POST", "/invite", { email: "someone@example.test", role: "SUPER_ADMIN" });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /switched off.*switch the account on/i);
  assert.ok(!w.sql.some((q) => /INSERT INTO user_invites/.test(q)));
});

test("expired invitations stay in the list", async () => {
  const w = world({ invites: [{ token: "t", email: "a@example.test", role: "ADMIN", expiresAt: "2000-01-01T00:00:00.000Z" }] });
  const r = await w.call("GET", "/invites");
  assert.equal(r.body.data.length, 1);
  assert.ok(!w.sql.some((q) => /FROM user_invites[\s\S]*expiresAt >/.test(q)));
});

test("changing a sign-in email sends the old address one notice", async () => {
  const account = { id: "u1", email: "old@example.test", role: "ADMIN", isActive: 1, displayName: "A" };
  const w = world({ account });
  const r = await w.call("PUT", "/u1", { email: "new@example.test" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(w.sent.length, 1);
  assert.ok(w.sent[0].includes("old@example.test"));

  const same = world({ account });
  await same.call("PUT", "/u1", { displayName: "B" });
  assert.equal(same.sent.length, 0);
});
