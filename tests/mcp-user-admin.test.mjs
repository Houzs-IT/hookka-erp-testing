// ---------------------------------------------------------------------------
// mcp-user-admin.test.mjs — owner 2026-12-15: every function through the AI
// connector, including inviting users. User management is high (the in-app
// Approve); never more access than the approving person holds; the person sees
// the invite's address and role and every permission added / removed.
// Passwords, PINs, reset-password, accept-invite, role-level permissions and
// every delete stay never. In-memory fakes only — no database, no email.
// ---------------------------------------------------------------------------
import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { fakeDb } from "./_mcp-fake-db.mjs";

const ch = await import("../src/api/lib/mcp-change.ts");
const wa = await import("../src/api/lib/mcp-write-actions.ts");
const actions = await import("../src/api/lib/mcp-actions.ts");
const ua = await import("../src/api/lib/mcp-user-admin.ts");

const json = JSON.parse(readFileSync("src/api/lib/mcp-write-catalog.json", "utf8"));
const by = (m, p) => json.routes.find((r) => r.method === m && r.path === p);

async function attempt(args, reads = {}, { role = "SUPER_ADMIN", can = async () => true } = {}) {
  const db = fakeDb();
  await actions.setActionsEnabled(db, true, "admin");
  for (const m of ch.catalogModules()) {
    db.kv.set(ch.moduleSwitchKey(m.module, false), JSON.stringify({ enabled: true }));
    db.kv.set(ch.moduleSwitchKey(m.module, true), JSON.stringify({ enabled: true }));
  }
  const writes = [];
  const deps = {
    db,
    tokenId: "t1",
    userId: "u-admin",
    userName: "Owner",
    role,
    now: () => Date.parse("2026-12-15T02:00:00Z"),
    can,
    read: async (p) => (reads[p] !== undefined ? { status: 200, body: { success: true, data: typeof reads[p] === "function" ? reads[p]() : reads[p] } } : { status: 404, body: {} }),
    write: async (_id, req) => {
      writes.push(req);
      return { status: 200, body: { success: true, data: { id: "u-new" } } };
    },
    auditEntry: async () => {},
  };
  const p = await wa.proposeChange(deps, "propose_change", args);
  return { p, writes, deps };
}
const approve = async (a) => {
  const { tokenId: _t, ...inApp } = a.deps;
  assert.equal((await wa.confirmPending(a.deps, a.p.confirmationId)).status, 202);
  return wa.approveInApp(inApp, a.p.confirmationId);
};

test("catalog: user management is high; passwords, invites' acceptance and every delete stay never", () => {
  for (const [m, p] of [["POST", "/api/users/invite"], ["POST", "/api/users/invites/:token/resend"], ["PUT", "/api/users/:id"], ["PUT", "/api/user-permissions/:userId"], ["POST", "/api/users"]]) assert.equal(by(m, p)?.tier, "high", `${m} ${p}`);
  for (const [m, p] of [["POST", "/api/users/:id/reset-password"], ["POST", "/api/auth/accept-invite"], ["DELETE", "/api/users/:id"], ["DELETE", "/api/users/invites/:token"], ["DELETE", "/api/user-permissions/:userId"]]) assert.equal(by(m, p)?.tier, "never", `${m} ${p}`);
  // The invite's delete: only the same email's stale invite row (a pending one is a 409), named per route.
  const inv = by("POST", "/api/users/invite");
  assert.deepEqual(inv.deletesRows.allowed, ["user_invites"]);
  assert.match(inv.allowDelete.why, /^upsert: replaces the same email's expired or already-used invite row/);
  assert.match(readFileSync("src/api/routes/users.ts", "utf8"), /A pending invite already exists for this email[\s\S]{0,600}DELETE FROM user_invites WHERE LOWER\(email\) = LOWER\(\?\)/);
  assert.deepEqual(by("PUT", "/api/users/:id").bodyKeys, ["department", "displayName", "email", "isActive", "position", "reportsTo", "role"]);
  assert.deepEqual(by("POST", "/api/users").bodyKeys, ["email", "displayName", "role", "department", "position"]);
  // The run-time floor agrees.
  for (const [m, p] of [["POST", "/api/users/u1/reset-password"], ["POST", "/api/auth/accept-invite"]]) assert.equal(ch.matchRoute(m, p).route.tier, "never", `${m} ${p}`);
});

test("invite: high, and the person sees the address and the role before approving", async () => {
  const a = await attempt({ method: "POST", path: "/api/users/invite", body: { email: "new.person@example.test", role: "SALES", displayName: "New Person" } });
  assert.equal(a.p.ok, true, a.p.text);
  assert.equal(a.p.tier, "high");
  assert.match(a.p.summary, /Sends an invite email to new\.person@example\.test with the role SALES/);
  // No role given: the route makes it STAFF, and the summary says so.
  const d = await attempt({ method: "POST", path: "/api/users/invite", body: { email: "x@example.test" } });
  assert.match(d.p.summary, /with the role STAFF/);
  // Nothing is written until the in-app Approve; then one call, as the person.
  assert.equal(a.writes.length, 0);
  const run = await approve(a);
  assert.equal(run.status, 200, run.text);
  assert.deepEqual(a.writes.map((w) => `${w.method} ${w.path}`), ["POST /api/users/invite"]);
});

test("create a user: high; a password, PIN or mustChangePassword is refused — the person gets a set-password link", async () => {
  for (const extra of [{ password: "secret123" }, { pin: "1234" }, { mustChangePassword: false }, { newPassword: "x" }]) {
    const a = await attempt({ method: "POST", path: "/api/users", body: { email: "a@example.test", role: "SALES", ...extra } });
    assert.equal(a.p.ok, false, JSON.stringify(extra));
  }
  const ok = await attempt({ method: "POST", path: "/api/users", body: { email: "a@example.test", displayName: "A", role: "SALES", department: "Sales" } });
  assert.equal(ok.p.ok, true, ok.p.text);
  assert.equal(ok.p.tier, "high");
  assert.match(ok.p.summary, /Creates the account a@example\.test with the role SALES\. No password is set/);
  const users = readFileSync("src/api/routes/users.ts", "utf8");
  assert.match(users, /const setPasswordLink = password === undefined \|\| password === null \|\| password === "";/);
});

test("never more access than the approving person holds: roles", async () => {
  const route = (m, p) => ch.matchRoute(m, p).route;
  const inv = route("POST", "/api/users/invite");
  const no = async () => false;
  const yes = async () => true;
  assert.match(await ua.accessGrantError({ role: "ADMIN", can: yes }, inv, { email: "a@x.test", role: "SUPER_ADMIN" }, null), /Only a Super Admin/);
  assert.match(await ua.accessGrantError({ role: "HR", can: yes }, inv, { email: "a@x.test", role: "ADMIN" }, null), /Only an Admin or Super Admin/);
  assert.match(await ua.accessGrantError({ role: "HR", can: no }, inv, { email: "a@x.test", role: "SALES" }, null), /holds access you do not/);
  assert.match(await ua.accessGrantError({ role: "HR", can: yes }, inv, { email: "a@x.test", role: "SOME_CUSTOM_ROLE" }, null), /not one the AI connector can check/);
  assert.equal(await ua.accessGrantError({ role: "HR", can: yes }, inv, { email: "a@x.test", role: "SALES" }, null), null);
  assert.equal(await ua.accessGrantError({ role: "SUPER_ADMIN", can: no }, inv, { email: "a@x.test", role: "SUPER_ADMIN" }, null), null);
  // A promotion through the user edit is checked the same way; other edits are not role grants.
  const put = route("PUT", "/api/users/u1");
  assert.match(await ua.accessGrantError({ role: "ADMIN", can: yes }, put, { role: "SUPER_ADMIN" }, { role: "STAFF" }), /Only a Super Admin/);
  assert.equal(await ua.accessGrantError({ role: "HR", can: no }, put, { displayName: "X" }, { role: "STAFF" }), null);
  // Through the tool: refused at propose for a person who holds less.
  const a = await attempt({ method: "POST", path: "/api/users/invite", body: { email: "a@x.test", role: "SUPER_ADMIN" } }, {}, { role: "ADMIN" });
  assert.equal(a.p.ok, false);
});

test("never more access than the approving person holds: checked again just before the write", async () => {
  const payload = { name: "propose_change", module: "users", tier: "high", requests: [{ method: "POST", path: "/api/users/invite", body: { email: "a@x.test", role: "SUPER_ADMIN" } }], docs: [], title: "" };
  const writes = [];
  const out = await ch.runChange({ db: fakeDb(), role: "ADMIN", can: async () => true, read: async () => ({ status: 404, body: {} }), write: async (_i, r) => (writes.push(r), { status: 200, body: {} }), audit: async () => {}, auditEntry: async () => {} }, "c1", payload);
  assert.equal(out.ok, false);
  assert.equal(writes.length, 0);
});

test("per-account permissions: high; every permission added and removed is listed; removing one is allowed; giving one you lack is not", async () => {
  const cur = { userId: "u7", role: "SALES", locked: false, customized: true, permissions: ["customers:read", "sales-orders:read", "sales-orders:create"] };
  const reads = { "/api/user-permissions/u7": cur };
  const body = { permissions: ["customers:read", "sales-orders:read", "invoices:read"] };
  const a = await attempt({ method: "PUT", path: "/api/user-permissions/u7", body }, reads);
  assert.equal(a.p.ok, true, a.p.text);
  assert.equal(a.p.tier, "high");
  assert.match(a.p.summary, /Adds: invoices:read/);
  assert.match(a.p.summary, /Removes: sales-orders:create/);
  // The Approve runs it (the shorter list is an access change, not a dropped record).
  const run = await approve(a);
  assert.equal(run.status, 200, run.text);
  assert.equal(a.writes.length, 1);
  // Wildcards on file are expanded before the comparison.
  assert.deepEqual(ua.permissionDiff(["sales-orders:*"], { permissions: ["sales-orders:read"] }).added, []);
  assert.ok(ua.permissionDiff(["sales-orders:*"], { permissions: ["sales-orders:read"] }).removed.includes("sales-orders:create"));
  // A permission the approving person lacks cannot be given.
  const route = ch.matchRoute("PUT", "/api/user-permissions/u7").route;
  const can = async (r, x) => !(r === "invoices" && x === "read");
  assert.match(await ua.accessGrantError({ role: "HR", can }, route, body, cur), /would give invoices:read, which you do not hold/);
  assert.equal(await ua.accessGrantError({ role: "HR", can }, route, { permissions: ["customers:read"] }, cur), null);
  // No read-back = no change.
  const blind = await attempt({ method: "PUT", path: "/api/user-permissions/u9", body });
  assert.equal(blind.p.ok, false);
});

test("resend: high, no body; the user edit's deactivate is high, a role change is listed", async () => {
  assert.equal(by("POST", "/api/users/invites/:token/resend").tier, "high");
  const a = await attempt({ method: "PUT", path: "/api/users/u1", body: { role: "SALES" } }, { "/api/users/u1": { id: "u1", role: "STAFF", isActive: 1 } });
  assert.equal(a.p.ok, true, a.p.text);
  assert.match(a.p.summary, /Role: STAFF -> SALES/);
  const off = await attempt({ method: "PUT", path: "/api/users/u1", body: { isActive: false } }, { "/api/users/u1": { id: "u1", role: "STAFF", isActive: 1 } });
  assert.equal(off.p.ok, true, off.p.text);
  assert.equal(off.p.tier, "high");
});
