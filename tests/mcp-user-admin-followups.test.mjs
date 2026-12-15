// ---------------------------------------------------------------------------
// mcp-user-admin-followups.test.mjs — the follow-ups to #1764 (user management
// through the AI connector): the before-reads production really makes, the
// mailboxes a re-enable gives back, the all-or-nothing mailbox close, mailbox
// access as high risk with sign-in links masked, and the input / token nits.
// In-memory fakes only — no database, no email, no real data.
// ---------------------------------------------------------------------------
import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { fakeDb } from "./_mcp-fake-db.mjs";
import { grantsDb } from "./_mail-grants-fake.mjs";

const ch = await import("../src/api/lib/mcp-change.ts");
const wa = await import("../src/api/lib/mcp-write-actions.ts");
const actions = await import("../src/api/lib/mcp-actions.ts");
const access = await import("../src/api/lib/mcp-access.ts");
const mask = await import("../src/api/lib/mail-outbox-mask.ts");
const mp = await import("../src/api/lib/mail-provision.ts");
const ui = await import("../src/api/lib/user-input.ts");

const json = JSON.parse(readFileSync("src/api/lib/mcp-write-catalog.json", "utf8"));
const by = (m, p) => json.routes.find((r) => r.method === m && r.path === p);
const src = (f) => readFileSync(f, "utf8");

// The records behind the fake ERP (made up).
const USERS = {
  u1: { id: "u1", email: "person@example.test", role: "STAFF", isActive: false, displayName: "Person", department: "", position: "", reportsTo: "", createdAt: "2026-01-01", lastLoginAt: "2026-12-01" },
};
const PERMS = { u1: { userId: "u1", role: "STAFF", locked: false, customized: true, permissions: ["customers:read"] } };
const INVITES = [{ token: "tok-secret-123456", email: "new@example.test" }];

/** The ERP's GETs, as the routes answer them (users.ts publicUser, user-permissions.ts). */
function erpGet(path) {
  let m;
  if (path === "/api/users/invites") return { status: 200, body: { success: true, data: INVITES } };
  if (path === "/api/users") return { status: 200, body: { success: true, data: Object.values(USERS) } };
  if ((m = /^\/api\/users\/([^/]+)$/.exec(path)) && USERS[m[1]]) return { status: 200, body: { success: true, data: USERS[m[1]] } };
  if ((m = /^\/api\/user-permissions\/([^/]+)$/.exec(path)) && PERMS[m[1]]) return { status: 200, body: { success: true, data: PERMS[m[1]] } };
  return { status: 404, body: { error: "not found" } };
}

/** deps.read as production builds it (routes/mcp.ts): the REAL access classifier, plus the narrow user-admin before-reads. */
const connectorRead = async (path) => {
  const userRead = access.userAdminBeforeRead(path);
  const d = userRead ? { ok: true } : access.classifyPath(path);
  if (!d.ok) return { status: 400, body: { error: d.reason } };
  const r = erpGet(path);
  return r.status === 200 && userRead ? { status: 200, body: access.pickSafeFields(r.body, userRead.fields) } : r;
};
/** The same read before this change: the classifier alone. */
const classifierOnlyRead = async (path) => {
  const d = access.classifyPath(path);
  return d.ok ? erpGet(path) : { status: 400, body: { error: d.reason } };
};

async function propose(args, { read = connectorRead, db = fakeDb() } = {}) {
  await actions.setActionsEnabled(db, true, "admin");
  for (const m of ch.catalogModules()) {
    db.kv.set(ch.moduleSwitchKey(m.module, false), JSON.stringify({ enabled: true }));
    db.kv.set(ch.moduleSwitchKey(m.module, true), JSON.stringify({ enabled: true }));
  }
  const deps = { db, tokenId: "t1", userId: "u-admin", userName: "Owner", role: "SUPER_ADMIN", now: () => Date.parse("2026-12-15T02:00:00Z"), can: async () => true, read, write: async () => ({ status: 200, body: { success: true, data: {} } }), auditEntry: async () => {} };
  return wa.proposeChange(deps, "propose_change", args);
}

test("should-fix 1: a user edit and a permission change can be proposed through the real access classifier", async () => {
  // The bug: /api/users and /api/user-permissions are blocked for the connector, so the before-read failed.
  assert.equal(access.classifyPath("/api/users/u1").ok, false);
  assert.equal(access.classifyPath("/api/user-permissions/u1").ok, false);
  const blocked = await propose({ method: "PUT", path: "/api/user-permissions/u1", body: { permissions: ["customers:read", "sales-orders:read"] } }, { read: classifierOnlyRead });
  assert.equal(blocked.ok, false, "fails on main: the classifier blocks the before-read");

  const perms = await propose({ method: "PUT", path: "/api/user-permissions/u1", body: { permissions: ["customers:read", "sales-orders:read"] } });
  assert.equal(perms.ok, true, perms.text);
  assert.match(perms.summary, /Adds: sales-orders:read/);
  const edit = await propose({ method: "PUT", path: "/api/users/u1", body: { role: "SALES" } });
  assert.equal(edit.ok, true, edit.text);
  assert.match(edit.summary, /Role: STAFF -> SALES/);
  // production wires it in both places a before-read runs
  assert.match(src("src/api/routes/mcp.ts"), /const userRead = userAdminBeforeRead\(path\);/);
  assert.match(src("src/api/routes/mcp-admin.ts"), /const userRead = userAdminBeforeRead\(path\);/);
});

test("should-fix 1: the before-reads are one record's safe fields — never the invite list, the user list or an email", async () => {
  for (const p of ["/api/users/invites", "/api/users", "/api/users/invite", "/api/users/me", "/api/users/invites/tok-secret-123456/resend", "/api/user-permissions/catalog", "/api/user-permissions", "/api/users/u1/sessions", "/api/users/..", "/api/users/u1?x=1"]) {
    assert.equal(access.userAdminBeforeRead(p), null, p);
    const r = await connectorRead(p);
    assert.notEqual(r.status, 200, p);
    assert.doesNotMatch(JSON.stringify(r.body), /tok-secret/, p);
  }
  const u = await connectorRead("/api/users/u1");
  assert.equal(u.status, 200);
  assert.deepEqual(Object.keys(u.body.data).sort(), ["department", "displayName", "id", "isActive", "position", "reportsTo", "role"]);
  assert.equal(JSON.stringify(u.body).includes("person@example.test"), false, "no email");
  const p = await connectorRead("/api/user-permissions/u1");
  assert.deepEqual(p.body.data.permissions, ["customers:read"]);
  // erp_get still cannot read any of it
  assert.equal(access.classifyPath("/api/users/u1").ok, false);
});

test("should-fix 2: a connector re-enable lists the mailboxes it gives back, and skips closed or reassigned ones", async () => {
  const g = grantsDb();
  g.addresses.set("a-sup", { id: "a-sup", address: "support@hookka.com", active: 1, assigned_user_id: null });
  g.addresses.set("a-hr", { id: "a-hr", address: "hr@hookka.com", active: 1, assigned_user_id: null });
  g.addresses.set("a-acc", { id: "a-acc", address: "accounts@hookka.com", active: 1, assigned_user_id: "u9" });
  g.addresses.set("a-own", { id: "a-own", address: "person@hookka.com", active: 1, assigned_user_id: "u1" });
  for (const [id, addr] of [["g1", "a-sup"], ["g2", "a-hr"], ["g3", "a-acc"]]) g.live.set(id, { id, org_id: "hookka", address_id: addr, user_id: "u1" });
  await mp.closePersonalMailOnDisable(g, "u1", { keepGrants: true });
  // Since then: hr closed, accounts given to someone else.
  g.addresses.get("a-hr").active = 0;
  g.addresses.get("a-acc").assigned_user_id = "u7";

  const db = fakeDb();
  const prep = db.prepare.bind(db);
  db.prepare = (sql) => (/email_address/.test(sql) ? g.prepare(sql) : prep(sql));
  const p = await propose({ method: "PUT", path: "/api/users/u1", body: { isActive: true } }, { db });
  assert.equal(p.ok, true, p.text);
  assert.match(p.summary, /gives back access to these mailboxes: support@hookka\.com\./);
  assert.match(p.summary, /Not given back: hr@hookka\.com \(the mailbox has been closed\), accounts@hookka\.com \(the mailbox has been given to someone else\)/);

  // And the restore does exactly that.
  assert.equal(await mp.restoreArchivedGrants(g, "u1"), 1);
  assert.deepEqual([...g.live.values()].filter((r) => r.user_id === "u1").map((r) => r.address_id), ["a-sup"]);
  assert.deepEqual([...g.archive.values()].map((r) => String(r.restored_at).startsWith("not restored")).sort(), [false, true, true]);
  // Nothing archived: said plainly.
  const g2 = grantsDb();
  const db2 = fakeDb();
  const prep2 = db2.prepare.bind(db2);
  db2.prepare = (sql) => (/email_address/.test(sql) ? g2.prepare(sql) : prep2(sql));
  const none = await propose({ method: "PUT", path: "/api/users/u1", body: { isActive: true } }, { db: db2 });
  assert.match(none.summary, /gives back no shared mailbox access/);
});

test("should-fix 3: archive + delete + close are one all-or-nothing batch; a failed disable is undone", async () => {
  const seed = (g) => {
    g.addresses.set("a-sup", { id: "a-sup", address: "support@hookka.com", active: 1, assigned_user_id: null });
    g.live.set("g1", { id: "g1", org_id: "hookka", address_id: "a-sup", user_id: "u1" });
  };
  const bad = grantsDb({ failOn: /^INSERT INTO email_address_access_archive/ });
  seed(bad);
  await assert.rejects(mp.closePersonalMailOnDisable(bad, "u1", { keepGrants: true }));
  assert.equal(bad.live.size, 1, "nothing half-done: the grant is still there and nothing was archived");
  assert.equal(bad.archive.size, 0);
  const bad2 = grantsDb({ failOn: /^UPDATE email_addresses SET active = 0/ });
  seed(bad2);
  await assert.rejects(mp.closePersonalMailOnDisable(bad2, "u1", { keepGrants: true }));
  assert.equal(bad2.archive.size, 0, "a failed later statement rolls back the archive too");
  const ok = grantsDb();
  seed(ok);
  assert.equal((await mp.closePersonalMailOnDisable(ok, "u1", { keepGrants: true })).grantsRemoved, 1);
  assert.equal(ok.live.size, 0);
  // users.ts: a disable whose mailbox close failed is reverted, never left disabled-with-access.
  const users = src("src/api/routes/users.ts");
  assert.match(users, /if \(justDisabled && !mailSynced\) \{[\s\S]{0,400}UPDATE users SET isActive = \? WHERE id = \?[\s\S]{0,200}was not disabled/);
  assert.match(src("src/api/lib/mail-provision.ts"), /const res = await db\.batch\(stmts\);/);
});

test("archive history: each disable keeps its own rows; user_id is indexed", async () => {
  const g = grantsDb();
  g.addresses.set("a-sup", { id: "a-sup", address: "support@hookka.com", active: 1, assigned_user_id: null });
  g.live.set("g1", { id: "g1", org_id: "hookka", address_id: "a-sup", user_id: "u1" });
  await mp.closePersonalMailOnDisable(g, "u1", { keepGrants: true });
  await mp.restoreArchivedGrants(g, "u1");
  await new Promise((r) => setTimeout(r, 2));
  await mp.closePersonalMailOnDisable(g, "u1", { keepGrants: true });
  assert.equal(g.archive.size, 2, "the first cycle is not overwritten");
  assert.deepEqual([...g.archive.values()].map((r) => r.grant_id), ["g1", "g1"]);
  assert.equal(await mp.restoreArchivedGrants(g, "u1"), 1);
  assert.equal(g.live.get("g1")?.address_id, "a-sup", "restored under its own grant id");
  assert.match(src("src/api/lib/mail-provision.ts"), /CREATE INDEX IF NOT EXISTS ix_email_access_archive_user ON email_address_access_archive \(user_id, restored_at\)/);
});

test("should-fix 4: every route that grants mailbox access is high", () => {
  for (const [m, p] of [["POST", "/api/mail-center/access"], ["PUT", "/api/mail-center/scope-level"], ["POST", "/api/mail-center/addresses"], ["PATCH", "/api/mail-center/addresses/:id"], ["PUT", "/api/users/:id"], ["POST", "/api/users/invite"], ["POST", "/api/users"]]) {
    assert.equal(by(m, p)?.tier, "high", `${m} ${p}`);
  }
  // A body key that can widen mailbox access, on a route that is not high, would be a gap.
  const widening = /^(assignedUserId|assignedDept|assignedPosition|level|addressId|userId)$/;
  const gaps = json.routes.filter((r) => r.module === "mail-center" && r.tier === "normal" && r.bodyKeys.some((k) => widening.test(k)) && !/threads\//.test(r.path));
  assert.deepEqual(gaps.map((r) => `${r.method} ${r.path}`), []);
});

test("should-fix 4: sign-in links in mail are masked for the connector, and in the thread view for anyone but the mailbox owner", () => {
  const thread = { data: { messages: [{ direction: "inbound", textBody: "Reset: https://erp.example.test/reset/abcdef1234567890 now", htmlBody: '<a href="https://erp.example.test/reset-password?token=abcdef1234567890">x</a>' }], lastSnippet: "join /invite/abcdefgh12345678" } };
  const out = JSON.stringify(mask.maskLoginLinksDeep(thread));
  assert.doesNotMatch(out, /abcdef1234567890|abcdefgh12345678/);
  assert.match(out, /sign-in link hidden/);
  assert.equal(mask.maskLoginLinksDeep(7), 7);
  const mcp = src("src/api/routes/mcp.ts");
  assert.match(mcp, /\/\^\\\/api\\\/mail-center\(\\\/\|\$\)\/i\.test\(d\.path\) \? maskLoginLinksDeep\(redacted\) : redacted/);
  const mc = src("src/api/routes/mail-center.ts");
  assert.match(mc, /const maskInbound = !\(scope\.userId && mailboxOwner && mailboxOwner === scope\.userId\);/);
  assert.match(mc, /lastSnippet: maskLoginLinks\(/);
});

test("nits: emails are lower-case plain ASCII; look-alike and punycode addresses are refused", () => {
  assert.deepEqual(ui.normaliseEmail("  New.Person@Example.TEST "), { ok: true, value: "new.person@example.test" });
  for (const bad of ["аdmin@example.test" /* Cyrillic а */, "admin@exаmple.test", "a b@example.test", "admin@xn--exmple-cua.test", "noat", "", null, 5]) {
    assert.equal(ui.normaliseEmail(bad).ok, false, String(bad));
  }
  const users = src("src/api/routes/users.ts");
  assert.equal((users.match(/const em = normaliseEmail\(email\);/g) ?? []).length, 2, "create and invite");
});

test("nits: a role is upper-cased and must be one the ERP knows", async () => {
  const db = { prepare: () => ({ bind: (r) => ({ first: async () => (r === "FINANCE" ? { name: "FINANCE" } : null) }) }) };
  assert.deepEqual(await ui.normaliseRole(db, " sales "), { ok: true, value: "SALES" });
  assert.deepEqual(await ui.normaliseRole(db, "finance"), { ok: true, value: "FINANCE" });
  assert.deepEqual(await ui.normaliseRole(db, undefined), { ok: true, value: "STAFF" });
  assert.equal((await ui.normaliseRole(db, "GOD_MODE")).ok, false);
  assert.equal((await ui.normaliseRole(db, "super admin")).ok, false);
  assert.equal((await ui.normaliseRole(db, { x: 1 })).ok, false);
  const users = src("src/api/routes/users.ts");
  assert.equal((users.match(/const ro = await normaliseRole\(c\.var\.DB, role\);/g) ?? []).length, 2);
  assert.match(users, /const r = await normaliseRole\(c\.var\.DB, body\.role, existing\.role\);/);
});

test("nits: an invite token is never shown or logged — titles, summary, Done text, audit calls", async () => {
  assert.equal(ch.shownPath("/api/users/invites/tok-secret-123456/resend"), "/api/users/invites/[invite token]/resend");
  assert.equal(ch.shownPath("/api/users/u1"), "/api/users/u1");
  const audits = [];
  const db = fakeDb();
  await actions.setActionsEnabled(db, true, "admin");
  for (const m of ch.catalogModules()) {
    db.kv.set(ch.moduleSwitchKey(m.module, false), JSON.stringify({ enabled: true }));
    db.kv.set(ch.moduleSwitchKey(m.module, true), JSON.stringify({ enabled: true }));
  }
  const deps = { db, tokenId: "t1", userId: "u-admin", userName: "Owner", role: "SUPER_ADMIN", now: () => Date.parse("2026-12-15T02:00:00Z"), can: async () => true, read: connectorRead, write: async () => ({ status: 200, body: { success: true } }), auditEntry: async (e) => void audits.push(e) };
  const p = await wa.proposeChange(deps, "propose_change", { method: "POST", path: "/api/users/invites/tok-secret-123456/resend" });
  assert.equal(p.ok, true, p.text);
  assert.doesNotMatch(p.summary + p.target, /tok-secret/);
  assert.equal((await wa.confirmPending(deps, p.confirmationId)).status, 202);
  const { tokenId: _t, ...inApp } = deps;
  const done = await wa.approveInApp(inApp, p.confirmationId);
  assert.equal(done.ok, true, done.text);
  assert.doesNotMatch(done.text + done.target + JSON.stringify(audits), /tok-secret/);
  assert.match(JSON.stringify(audits), /\[invite token\]/);
});

test("nits: a reset link is claimed in one conditional statement; concurrent invites get a clear message", () => {
  const auth = src("src/api/routes/auth.ts");
  const i = auth.indexOf('"UPDATE password_reset_tokens SET usedAt = ? WHERE token = ? AND usedAt IS NULL"');
  const j = auth.indexOf('"UPDATE users SET passwordHash = ? WHERE id = ?"', auth.indexOf('app.post("/reset-password"'));
  assert.ok(i > 0 && j > i, "claim first, then the password");
  assert.match(auth.slice(i, j), /changes \?\? 0\) !== 1\)[\s\S]{0,200}already been used/);
  assert.match(auth, /SET usedAt = NULL WHERE token = \? AND usedAt = \?/);
  assert.equal(ui.isUniqueViolation(new Error('duplicate key value violates unique constraint "user_invites_email_key"')), true);
  assert.equal(ui.isUniqueViolation(new Error("UNIQUE constraint failed: user_invites.email")), true);
  assert.equal(ui.isUniqueViolation(new Error("timeout")), false);
  assert.match(src("src/api/routes/users.ts"), /An invite for this email was just created by someone else/);
  assert.doesNotMatch(src("src/api/lib/reset-token.ts"), /a log, the outbox\) cannot be turned/);
});

test("nits: the delete scan follows namespace imports", () => {
  const gen = src("scripts/gen-mcp-write-catalog.mjs");
  assert.match(gen, /import\\s\+\\\*\\s\+as/);
  assert.match(gen, /\(\?:const\|let\|var\)\\s\+\(\\w\+\)\\s\*=\\s\*await\\s\+import/);
  assert.match(gen, /mod\.namespaces\.get\(m\[1\]\)/);
});
