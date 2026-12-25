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
  // users.ts: the account row is written in the same batch (see the route tests below).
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
  assert.match(auth.slice(i, j), /changes \?\? 0\) !== 1\)[\s\S]{0,300}USED_LINK_ERROR/);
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

// ── #1765 review: the user PUT, run for real against fakes ──────────────────
const { Hono } = await import("hono");
const usersApp = (await import("../src/api/routes/users.ts")).default;
const sb = await import("../src/api/lib/mail-snippet-backfill.ts");

/** The users route over grantsDb: account + mailbox statements are real fakes; everything else (schema, sessions) is a no-op, recorded. */
function routeDb(g) {
  const seen = [];
  const audits = [];
  const noop = (sql) => {
    let args = [];
    const s = {
      bind: (...a) => ((args = a), s),
      run: async () => {
        seen.push(sql.replace(/\s+/g, " ").trim());
        if (/INSERT INTO audit_events/.test(sql)) audits.push(args);
        return { meta: { changes: 0 } };
      },
      all: async () => ({ results: [] }),
      first: async () => {
        if (/^SELECT \* FROM users WHERE id = \?/.test(sql.trim())) return g.users.get(args[0]) ? { ...g.users.get(args[0]) } : null;
        return null;
      },
    };
    return s;
  };
  const db = {
    prepare: (sql) => (/email_address|^\s*UPDATE users SET email = \?/.test(sql) ? g.prepare(sql) : noop(sql)),
    batch: (xs) => g.batch(xs),
    exec: async () => {},
  };
  return { db, seen, audits };
}

function usersRoute(db, { connector = true } = {}) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("userRole", "SUPER_ADMIN");
    c.set("userId", "u-admin");
    if (connector) c.set("mcpTokenId", "tok-1");
    await next();
  });
  app.route("/", usersApp);
  return app;
}
const put = (app, id, body, raw) => app.request(`/${id}`, { method: "PUT", headers: { "content-type": "application/json" }, body: raw ?? JSON.stringify(body) }, {});

function seeded(opts) {
  const g = grantsDb(opts);
  g.users.set("u1", { id: "u1", email: "person@example.test", role: "STAFF", isActive: 1, displayName: "Person", department: "Sales", position: "Rep", reportsTo: "u2" });
  g.addresses.set("a-sup", { id: "a-sup", address: "support@hookka.com", active: 1, assigned_user_id: null });
  g.live.set("g1", { id: "g1", org_id: "hookka", address_id: "a-sup", user_id: "u1" });
  return g;
}

test("review should-fix 1: a disable whose mailbox close fails writes nothing — no role, no field, no session purge — and is audited", async () => {
  const g = seeded({ failOn: /^INSERT INTO email_address_access_archive/ });
  const { db, seen, audits } = routeDb(g);
  const res = await put(usersRoute(db), "u1", { isActive: false, role: "ADMIN", displayName: "Changed", department: "Ops" });
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.equal(body.success, false);
  assert.match(body.error, /Nothing was changed/);
  assert.deepEqual(g.users.get("u1"), { id: "u1", email: "person@example.test", role: "STAFF", isActive: 1, displayName: "Person", department: "Sales", position: "Rep", reportsTo: "u2" });
  assert.equal(g.live.size, 1, "grants untouched");
  assert.equal(seen.some((q) => /user_sessions/.test(q)), false, "sessions not purged");
  assert.ok(audits.some((a) => a.includes("disable-failed")), "the failure is audited");
});

test("review should-fix 1: a disable that works writes the account and closes the mailbox together", async () => {
  const g = seeded();
  const { db, audits } = routeDb(g);
  const res = await put(usersRoute(db), "u1", { isActive: false, role: "ADMIN" });
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(g.users.get("u1").isActive, 0);
  assert.equal(g.users.get("u1").role, "ADMIN");
  assert.equal(g.live.size, 0);
  assert.equal(g.archive.size, 1);
  assert.ok(audits.some((a) => a.includes("role-change")));
});

test("review nit: a failed connector re-enable is not a success and names the mailboxes it was giving back", async () => {
  const g = seeded();
  const { db } = routeDb(g);
  const app = usersRoute(db);
  assert.equal((await put(app, "u1", { isActive: false })).status, 200);
  const bad = grantsDb({ failOn: /^INSERT INTO email_address_access \(id, org_id/ });
  for (const k of ["live", "archive", "addresses", "users"]) for (const [a, b] of g[k]) bad[k].set(a, b);
  const r1 = await put(usersRoute(routeDb(bad).db), "u1", { isActive: true });
  assert.equal(r1.status, 500);
  assert.match((await r1.json()).error, /not switched on again[\s\S]*support@hookka\.com/);
  assert.equal(bad.users.get("u1").isActive, 0, "still disabled: nothing written");
  assert.equal(bad.live.size, 0);
  const r2 = await put(app, "u1", { isActive: true });
  assert.equal(r2.status, 200);
  assert.deepEqual((await r2.json()).mailboxesRestored, ["support@hookka.com"]);
  assert.equal(g.users.get("u1").isActive, 1);
  assert.equal(g.live.size, 1);
});

test("review nit: a bad body is 400, a failed write 500; an email edit is normalised and checked", async () => {
  const g = seeded();
  const { db } = routeDb(g);
  const app = usersRoute(db, { connector: false });
  assert.equal((await put(app, "u1", null, "{not json")).status, 400);
  assert.equal((await put(app, "u1", { email: "аdmin@example.test" })).status, 400, "Cyrillic a refused");
  const ok = await put(app, "u1", { email: "  New.Person@Example.TEST " });
  assert.equal(ok.status, 200);
  assert.equal(g.users.get("u1").email, "new.person@example.test");
  const broken = seeded({ failOn: /^UPDATE users SET email/ });
  assert.equal((await put(usersRoute(routeDb(broken).db, { connector: false }), "u1", { displayName: "X" })).status, 500);
});

test("review nit: rows with no recorded owner are not handed back, and are named", async () => {
  const g = grantsDb();
  g.addresses.set("a-sup", { id: "a-sup", address: "support@hookka.com", active: 1, assigned_user_id: null });
  g.archive.set("g1", { id: "g1", org_id: "hookka", address_id: "a-sup", user_id: "u1", archived_at: "2026-12-14", restored_at: null }); // pre-#1765 row: no grant_id / address_owner
  const list = await mp.archivedGrantsPreview(g, "u1");
  assert.equal(list[0].restore, false);
  assert.match(list[0].why, /cannot be checked/);
  assert.equal(await mp.restoreArchivedGrants(g, "u1"), 0);
  assert.equal(g.live.size, 0);
});

test("review nit: a long mailbox list says +N more instead of being cut", () => {
  assert.equal(ch.listWithMore(["a", "b"]), "a, b");
  const many = Array.from({ length: 20 }, (_, i) => `m${i}@hookka.com`);
  assert.match(ch.listWithMore(many), /m14@hookka\.com \+5 more$/);
  assert.doesNotMatch(src("src/api/lib/mcp-change.ts"), /join\(", "\)\.slice\(0, 600\)/);
});

test("review nit: the archive DDL runs once per isolate and ships as a migration", async () => {
  mp._resetArchiveMemoForTests();
  let ddl = 0;
  const g = grantsDb();
  const db = { ...g, prepare: (sql) => (/^\s*(CREATE|ALTER) /.test(sql) && /archive/.test(sql) && ddl++, g.prepare(sql)) };
  await mp.archivedGrantsPreview(db, "u1");
  const first = ddl;
  await mp.archivedGrantsPreview(db, "u1");
  await mp.archivedGrantsPreview(db, "u1");
  assert.ok(first > 0);
  assert.equal(ddl, first, "no DDL after the first call");
  assert.match(readFileSync("migrations-postgres/0263_mail_access_archive.sql", "utf8"), /CREATE INDEX IF NOT EXISTS ix_email_access_archive_user/);
});

test("review should-fix 2: thread previews are stored masked, cut links included", async () => {
  const mc = await import("../src/api/routes/mail-center.ts");
  const token = "3f2a9c1e-8b7d-4e6f-a5b4-c3d2e1f0a9b8";
  const binds = [];
  const any = () => {
    let args = [];
    const s = { bind: (...a) => ((args = a), s), run: async () => (binds.push(args), { meta: { changes: 1 } }), all: async () => ({ results: [] }), first: async () => null };
    return s;
  };
  const db = { prepare: any, batch: async (xs) => Promise.all(xs.map((x) => x.run())), exec: async () => {} };
  const text = `${"Hello, you have been invited to join the team. ".repeat(3)}Accept here: https://erp.example.test/invite/${token} — this link expires in 7 days.`;
  const r = await mc.ingestInboundEmail(db, { from: "someone@example.test", to: ["person@hookka.com"], subject: "Invite", text, messageId: "<m1@example.test>" });
  assert.equal(r.ok, true, JSON.stringify(r));
  const flat = JSON.stringify(binds);
  const snippetArgs = binds.flat().filter((a) => typeof a === "string" && a.startsWith("Hello, you have been invited"));
  assert.ok(snippetArgs.length > 0);
  for (const s of snippetArgs.filter((s) => s.length <= 240)) assert.doesNotMatch(s, /3f2a9c1e/, "the stored snippet never holds the token");
  assert.match(flat, /sign-in link hidden/);
  // A link cut off at the end of an old 240-character preview.
  assert.equal(sb.maskStoredSnippet(`see https://erp.example.test/invite/3f2a9`), `see ${mask.HIDDEN_LINK}`);
  // The write paths mask before the cut.
  const mcs = src("src/api/routes/mail-center.ts");
  assert.match(mcs, /const snippet = maskLoginLinks\(\(payload\.text/);
  assert.match(mcs, /const snippet = maskLoginLinks\(text \|\| stripHtml\(htmlBody\)\)\.slice\(0, 240\);/);
  assert.match(mcs, /const snippet = maskLoginLinks\(text\)\.slice\(0, 200\);/);
});

test("review should-fix 2: the one-off backfill masks old previews only, once, and never the bodies", async () => {
  sb._resetSnippetBackfillMemoForTests();
  const token = "3f2a9c1e-8b7d-4e6f-a5b4-c3d2e1f0a9b8";
  const threads = new Map([
    ["t1", `Join: https://erp.example.test/invite/${token} soon`],
    ["t2", "Order 55 shipped"],
    ["t3", `cut at the end https://erp.example.test/reset/3f2a`],
    ["t4", "how to /reset the printer"],
  ]);
  const bodies = new Map([["m1", `Join: https://erp.example.test/invite/${token} soon`]]);
  const kv = new Map();
  const ran = [];
  const db = {
    prepare(sql) {
      let args = [];
      const q = sql.replace(/\s+/g, " ").trim();
      const s = {
        bind: (...a) => ((args = a), s),
        first: async () => (q.startsWith("SELECT value FROM kv_config") ? (kv.has(args[0]) ? { value: kv.get(args[0]) } : null) : null),
        all: async () => {
          ran.push(q);
          if (!q.startsWith("SELECT id, last_snippet AS snippet FROM email_threads")) return { results: [] };
          const like = (v) => ["/invite", "/reset", "/accept-invite", "token="].some((p) => v.toLowerCase().includes(p));
          return { results: [...threads].filter(([id, v]) => id > args[0] && like(v)).sort().map(([id, snippet]) => ({ id, snippet })) };
        },
        run: async () => {
          ran.push(q);
          if (q.startsWith("UPDATE email_threads SET last_snippet = ? WHERE id = ? AND last_snippet = ?") && threads.get(args[1]) === args[2]) threads.set(args[1], args[0]);
          if (q.startsWith("INSERT INTO kv_config")) kv.set(args[0], args[1]);
          return { meta: { changes: 1 } };
        },
      };
      return s;
    },
    batch: async (xs) => Promise.all(xs.map((x) => x.run())),
  };
  const out = await sb.maskStoredSnippets(db);
  assert.equal(out.masked, 2);
  assert.doesNotMatch([...threads.values()].join(" "), /3f2a/);
  assert.equal(threads.get("t2"), "Order 55 shipped");
  assert.equal(threads.get("t4"), "how to /reset the printer");
  assert.match(bodies.get("m1"), new RegExp(token), "message bodies are never touched");
  assert.equal(ran.some((q) => /email_messages/.test(q)), false);
  assert.ok(kv.has(sb.SNIPPET_MASK_FLAG));
  // Once: memo, then the flag in a fresh isolate.
  assert.equal((await sb.maskStoredSnippets(db)).ran, false);
  sb._resetSnippetBackfillMemoForTests();
  assert.equal((await sb.maskStoredSnippets(db)).ran, false);
  assert.match(src("src/api/routes/mail-center.ts"), /selfApplyForRead\("mail-center\.snippet-mask"/);
});

test("re-review should-fix: a used reset link is always 410 — no password check, no oracle — and the routes are rate limited", async () => {
  const auth = src("src/api/routes/auth.ts");
  const start = auth.indexOf('app.post("/reset-password"');
  const handler = auth.slice(start, auth.indexOf("\napp.", start + 10));
  assert.doesNotMatch(handler, /verifyPassword/, "the reset handler never checks a password");
  assert.doesNotMatch(auth, /alreadyDoneByThisRequest|RESET_RETRY_WINDOW_MS/);
  assert.match(handler, /if \(row\.usedAt\) \{\s*return c\.json\(\s*\{\s*success: false,\s*error: USED_LINK_ERROR,\s*\},\s*410,/);
  assert.match(auth, /const USED_LINK_ERROR = "This link was already used\. If you just set your password, sign in with it/);
  const rl = await import("../src/api/lib/api-rate-limit-config.ts");
  for (const p of ["/api/auth/reset-password", "/api/auth/accept-invite", "/api/auth/forgot-password"]) assert.equal(rl.getRateLimitConfig(p).perMinute, 5, p);
  assert.match(mask.HIDDEN_LINK, /only the person it was sent to/);
});

test("re-review nits: the failure audit holds an error class, never the DB message; an email UNIQUE race is 409", async () => {
  const g = seeded({ failOn: /^INSERT INTO email_address_access_archive/, failWith: () => Object.assign(new Error('relation "secret_internal" violates check on value person@example.test'), { code: "23514" }) });
  const { db, audits } = routeDb(g);
  assert.equal((await put(usersRoute(db), "u1", { isActive: false })).status, 500);
  const row = JSON.stringify(audits.find((a) => a.includes("disable-failed")));
  assert.match(row, /sqlstate:23514/);
  assert.doesNotMatch(row, /secret_internal|violates/);
  const race = seeded({ failOn: /^UPDATE users SET email/, failWith: () => Object.assign(new Error("duplicate key value violates unique constraint \"users_email_key\""), { code: "23505" }) });
  const r = await put(usersRoute(routeDb(race).db, { connector: false }), "u1", { email: "taken@example.test" });
  assert.equal(r.status, 409);
  const raceOff = seeded({ failOn: /^UPDATE users SET email/, failWith: () => Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" }) });
  assert.equal((await put(usersRoute(routeDb(raceOff).db), "u1", { email: "taken@example.test", isActive: false })).status, 409);
  assert.ok(readFileSync("migrations-postgres/0263_mail_access_archive.sql", "utf8"));
  const nums = (await import("node:fs")).readdirSync("migrations-postgres").filter((f) => f.startsWith("0263_"));
  assert.deepEqual(nums, ["0263_mail_access_archive.sql"]);
  assert.equal((await import("node:fs")).existsSync("migrations-postgres/0262_mail_access_archive.sql"), false);
});

test("re-review nit: the backfill saves its cursor at the page cap and carries on — never rescans", async () => {
  sb._resetSnippetBackfillMemoForTests();
  const threads = new Map(Array.from({ length: 1200 }, (_, i) => [`t${String(i).padStart(5, "0")}`, `https://erp.example.test/reset/abcdefgh${i}xyz`]));
  const kv = new Map();
  let selects = 0;
  const db = {
    prepare(sql) {
      let args = [];
      const q = sql.replace(/\s+/g, " ").trim();
      const s = {
        bind: (...a) => ((args = a), s),
        first: async () => (q.startsWith("SELECT value FROM kv_config") && kv.has(args[0]) ? { value: kv.get(args[0]) } : null),
        all: async () => {
          selects++;
          return { results: [...threads].filter(([id, v]) => id > args[0] && v.includes("/reset")).sort().slice(0, 500).map(([id, snippet]) => ({ id, snippet })) };
        },
        run: async () => {
          if (q.startsWith("UPDATE email_threads") && threads.get(args[1]) === args[2]) threads.set(args[1], args[0]);
          if (q.startsWith("INSERT INTO kv_config")) kv.set(args[0], args[1]);
          return { meta: { changes: 1 } };
        },
      };
      return s;
    },
    batch: async (xs) => Promise.all(xs.map((x) => x.run())),
  };
  const r1 = await sb.maskStoredSnippets(db, 1);
  assert.equal(r1.done, false);
  assert.equal(JSON.parse(kv.get(sb.SNIPPET_MASK_FLAG)).after, "t00499");
  const r2 = await sb.maskStoredSnippets(db, 1);
  assert.equal(r2.done, false);
  assert.equal(r2.scanned, 500, "carried on from the cursor, not from the start");
  const r3 = await sb.maskStoredSnippets(db, 1);
  assert.equal(r3.done, true);
  assert.equal(selects, 3);
  assert.equal([...threads.values()].filter((v) => v.includes("abcdefgh")).length, 0);
  assert.deepEqual(JSON.parse(kv.get(sb.SNIPPET_MASK_FLAG)), { done: true, after: "t01199", scanned: 1200, masked: 1200 });
  assert.equal((await sb.maskStoredSnippets(db, 1)).ran, false);
});
