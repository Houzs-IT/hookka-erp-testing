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
  assert.deepEqual(by("PUT", "/api/users/:id").bodyKeys, ["department", "displayName", "isActive", "position", "reportsTo", "role"]);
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

// The access ceiling is defence in depth: every one of these routes is already
// Super Admin only in the ERP (requireSuperAdmin), and a Super Admin holds all
// access. The ceiling keeps that true if a route's gate is ever widened.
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

// ── #1764 security review ───────────────────────────────────────────────────
test("security must-fix: a sign-in identifier of an existing account is never changed through the connector (account takeover)", async () => {
  const at = (m, p, body) => ch.changeRequestAllowed({ method: m, path: p, body });
  for (const body of [{ email: "attacker@evil.test" }, { displayName: "X", profile: { email: "attacker@evil.test" } }, { username: "x" }]) {
    const r = at("PUT", "/api/users/u1", body);
    assert.equal(r.ok, false, JSON.stringify(body));
  }
  assert.match(at("PUT", "/api/users/u1", { profile: { email: "a@evil.test" } }).error, /signs in or recovers/);
  assert.equal(by("PUT", "/api/users/:id").bodyKeys.includes("email"), false);
  const a = await attempt({ method: "PUT", path: "/api/users/u1", body: { email: "attacker@evil.test" } }, { "/api/users/u1": { id: "u1", role: "SUPER_ADMIN", email: "owner@example.test", isActive: 1 } });
  assert.equal(a.p.ok, false);
  // Workers: empNo is the worker-app login, phone's last 4 digits reset the PIN.
  for (const body of [{ phone: "0123456789" }, { empNo: "E999" }, { mobile: "1" }, { contact: { phone: "1" } }]) assert.equal(at("PUT", "/api/workers/w1", body).ok, false, JSON.stringify(body));
  // Checked again when the stored proposal runs.
  const writes = [];
  const run = await ch.runChange({ db: fakeDb(), role: "SUPER_ADMIN", can: async () => true, read: async () => ({ status: 404, body: {} }), write: async (_i, r) => (writes.push(r), { status: 200, body: {} }), audit: async () => {}, auditEntry: async () => {} }, "c1", { name: "x", module: "users", tier: "high", requests: [{ method: "PUT", path: "/api/users/u1", body: { email: "attacker@evil.test" } }], docs: [], title: "" });
  assert.equal(run.ok, false);
  assert.equal(writes.length, 0);
  // A new account is given its own address (shown to the person approving).
  assert.equal(at("POST", "/api/users/invite", { email: "new@example.test", role: "SALES" }).ok, true);
  assert.equal(at("POST", "/api/users", { email: "new@example.test", role: "SALES" }).ok, true);
  assert.equal(at("PUT", "/api/users/u1", { displayName: "New name", isActive: true }).ok, true);
});

// A D1-shaped in-memory fake for the mailbox-grant statements (CI's Node has no
// node:sqlite) — no real data. Unknown statements (schema DDL) are no-ops.
function grantsDb() {
  const live = new Map(); // id -> row
  const archive = new Map();
  const norm = (sql) => sql.replace(/\s+/g, " ").trim();
  const exec = (sql, args) => {
    const q = norm(sql);
    let changes = 0;
    if (/^INSERT INTO email_address_access_archive .* FROM email_address_access WHERE user_id = \? ON CONFLICT \(id\) DO UPDATE SET archived_at = excluded\.archived_at, restored_at = NULL$/.test(q)) {
      const [at, user] = args;
      for (const r of live.values()) if (r.user_id === user) (archive.set(r.id, { ...r, archived_at: at, restored_at: null }), changes++);
    } else if (q === "DELETE FROM email_address_access WHERE user_id = ?") {
      for (const [id, r] of live) if (r.user_id === args[0]) (live.delete(id), changes++);
    } else if (/^INSERT INTO email_address_access \(.*\) SELECT .* FROM email_address_access_archive WHERE user_id = \? AND restored_at IS NULL ON CONFLICT DO NOTHING$/.test(q)) {
      for (const r of archive.values()) {
        if (r.user_id !== args[0] || r.restored_at !== null) continue;
        const dup = live.has(r.id) || [...live.values()].some((x) => x.org_id === r.org_id && x.address_id === r.address_id && x.user_id === r.user_id);
        if (!dup) (live.set(r.id, { id: r.id, org_id: r.org_id, address_id: r.address_id, user_id: r.user_id }), changes++);
      }
    } else if (q === "UPDATE email_address_access_archive SET restored_at = ? WHERE user_id = ? AND restored_at IS NULL") {
      for (const r of archive.values()) if (r.user_id === args[1] && r.restored_at === null) (r.restored_at = args[0], changes++);
    } else if (/DELETE|INSERT|UPDATE/.test(q) && /email_address_access/.test(q)) {
      throw new Error(`grantsDb: unexpected statement ${q}`);
    }
    return changes;
  };
  const prepare = (sql) => {
    let args = [];
    const s = { bind: (...a) => ((args = a), s), run: async () => ({ meta: { changes: exec(sql, args) } }), all: async () => ({ results: [] }), first: async () => null };
    return s;
  };
  return { prepare, batch: async (xs) => Promise.all(xs.map((x) => x.run())), exec: async () => {}, live, archive };
}

test("security should-fix 1: a connector disable keeps the mailbox grants as data and a connector re-enable restores them", async () => {
  const mp = await import("../src/api/lib/mail-provision.ts");
  const db = grantsDb();
  for (const [id, address, user] of [["g1", "support", "u1"], ["g2", "hr", "u1"], ["g3", "hr", "u2"]]) db.live.set(id, { id, org_id: "hookka", address_id: address, user_id: user });
  const live = (u) => [...db.live.values()].filter((r) => r.user_id === u).length;
  const kept = (u) => [...db.archive.values()].filter((r) => r.user_id === u && r.restored_at === null).length;
  const r = await mp.closePersonalMailOnDisable(db, "u1", { keepGrants: true });
  assert.equal(r.grantsRemoved, 2);
  assert.equal(live("u1"), 0, "a disabled account holds no mailbox access");
  assert.equal(kept("u1"), 2, "kept as data");
  assert.equal(await mp.restoreArchivedGrants(db, "u1"), 2);
  assert.equal(live("u1"), 2);
  assert.equal(live("u2"), 1);
  // A second restore adds nothing; an ERP re-enable settles the archive without handing grants back.
  assert.equal(await mp.restoreArchivedGrants(db, "u1"), 0);
  await mp.closePersonalMailOnDisable(db, "u1", { keepGrants: true });
  await mp.settleArchivedGrants(db, "u1");
  assert.equal(await mp.restoreArchivedGrants(db, "u1"), 0);
  assert.equal(live("u1"), 0);
  // The ERP's own disable (no keepGrants) is unchanged: nothing archived.
  db.live.set("g9", { id: "g9", org_id: "hookka", address_id: "support", user_id: "u3" });
  await mp.closePersonalMailOnDisable(db, "u3");
  assert.equal([...db.archive.values()].filter((x) => x.user_id === "u3").length, 0);
  assert.equal(live("u3"), 0);
  // users.ts passes the connector flag; the delete scan now follows the dynamic import and names the table for this route.
  const users = readFileSync("src/api/routes/users.ts", "utf8");
  assert.match(users, /syncMailboxWithActive\(id, justDisabled, merged\.isActive === 1 && existing\.isActive === 0, c\.var\.DB, viaConnector\(c\)\)/);
  const put = by("PUT", "/api/users/:id");
  assert.ok(put.deletesRows.tables.includes("email_address_access"), JSON.stringify(put.deletesRows));
  assert.deepEqual(put.deletesRows.unallowed, []);
  const gen = readFileSync("scripts/gen-mcp-write-catalog.mjs", "utf8");
  assert.match(gen, /await\\s\+import/);
});

test("security should-fix 2: reset tokens are stored as SHA-256, set-password links last 24 h, and the outbox never holds a link", async () => {
  const rt = await import("../src/api/lib/reset-token.ts");
  const h = await rt.hashResetToken("abc");
  assert.equal(h, "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.deepEqual(await rt.resetTokenCandidates("abc"), [h, "abc"], "legacy raw rows still work during the transition");
  assert.deepEqual(await rt.resetTokenCandidates(h), [], "a stored hash can never be replayed as a token");
  const users = readFileSync("src/api/routes/users.ts", "utf8");
  const auth = readFileSync("src/api/routes/auth.ts", "utf8");
  assert.match(users, /const SET_PASSWORD_TTL_HOURS = 24;/);
  assert.match(users, /\.bind\(await hashResetToken\(token\), email, new Date\(Date\.now\(\) \+ SET_PASSWORD_TTL_MS\)/);
  assert.match(auth, /\.bind\(await hashResetToken\(token\), email, expiresAt\)/);
  assert.match(auth, /const candidates = await resetTokenCandidates\(token\);/);
  assert.match(auth, /UPDATE password_reset_tokens SET usedAt = \? WHERE token = \?",\s*\)\s*\.bind\(new Date\(\)\.toISOString\(\), row\.token\)/);
  const fallback = users.slice(users.indexOf("// Fallback: no link in the stored email"), users.indexOf("async function sendInviteEmail("));
  assert.match(fallback, /enqueueEmail\(c, \{ to: email, subject, html: noLinkHtml, text: noLinkText \}\)/);
  assert.doesNotMatch(fallback.slice(fallback.indexOf("const noLinkText")), /\$\{url\}/);
  // What the link carries matches what the table holds, and the raw token is never stored.
  const stored = new Set([await rt.hashResetToken("raw-token")]);
  const cands = await rt.resetTokenCandidates("raw-token");
  assert.ok(stored.has(cands[0]));
  assert.equal(stored.has("raw-token"), false);
});

test("security nits: a bare \"*\" permission is an error; the invite clears only stale rows in one statement", async () => {
  assert.deepEqual(ua.malformedPermissions(["*", "sales-orders:read", "x"]), ["*", "x"]);
  const route = ch.matchRoute("PUT", "/api/user-permissions/u7").route;
  const cur = { permissions: ["customers:read"] };
  assert.match(await ua.accessGrantError({ role: "SUPER_ADMIN", can: async () => true }, route, { permissions: ["*"] }, cur), /is not a permission/);
  assert.match(await ua.accessGrantError({ role: "SUPER_ADMIN", can: async () => true }, route, { permissions: ["customers:read"] }, { permissions: ["*"] }), /not "resource:action"/);
  const users = readFileSync("src/api/routes/users.ts", "utf8");
  assert.match(users, /DELETE FROM user_invites WHERE LOWER\(email\) = LOWER\(\?\) AND \(acceptedAt IS NOT NULL OR expiresAt <= \?\)/);
  assert.doesNotMatch(users, /"DELETE FROM user_invites WHERE LOWER\(email\) = LOWER\(\?\)",/);
});
