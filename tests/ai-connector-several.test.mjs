// Settings › AI Connector: several at once (owner 27 Dec 2026). Modules, access requests, allowed people and
// connected apps go in ONE call each: all of them or none, the same right and the same log as one by one.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { Hono } from "hono";
import { needsSqlite, sqliteD1 } from "./_sqlite-d1.mjs";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
const { default: mcpAdmin } = await import("../src/api/routes/mcp-admin.ts");
const { planModules } = await import("../src/api/lib/mcp-switch-plan.ts");
const { ensureMcpTables } = await import("../src/api/lib/mcp-store.ts");
const { moduleSwitchKey } = await import("../src/api/lib/mcp-change.ts");
const { planMany } = await import("../src/lib/ai-switch-many.ts");
const pick = await import("../src/lib/ai-approval-select.ts");
const read = (p) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");

const onPg = !!process.env.PG_TEST_URL;
const DDL = `
CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, displayName TEXT, role TEXT, isActive INTEGER, orgId TEXT, passwordHash TEXT, createdAt TEXT);
CREATE TABLE kv_config (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT);
CREATE TABLE audit_events (id TEXT PRIMARY KEY, actorUserId TEXT, actorUserName TEXT, actorRole TEXT, resource TEXT, resourceId TEXT, action TEXT, beforeJson TEXT, afterJson TEXT, source TEXT, ipAddress TEXT, userAgent TEXT);
CREATE TABLE notifications (id TEXT PRIMARY KEY, type TEXT, title TEXT, message TEXT, severity TEXT, is_read INTEGER, link TEXT, created_at TEXT, org_id TEXT, user_id TEXT);
CREATE TABLE mcp_access (user_id TEXT PRIMARY KEY, approved_by TEXT, approved_at TEXT NOT NULL);
CREATE TABLE mcp_access_requests (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, reason TEXT, status TEXT NOT NULL, created_at TEXT NOT NULL, decided_by TEXT, decided_at TEXT);
CREATE TABLE mcp_tokens (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, client_id TEXT NOT NULL, access_hash TEXT NOT NULL, access_expires_at TEXT NOT NULL, refresh_hash TEXT NOT NULL, refresh_expires_at TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT);
CREATE TABLE mcp_calls (id TEXT PRIMARY KEY, user_id TEXT, created_at TEXT, question_redacted TEXT);`;

let world = null;
let failOn = null;
/** One database for the file: the connector makes its tables once per process. A batch is a transaction, as live. */
async function open() {
  if (world) return world;
  const w = sqliteD1(DDL);
  await ensureMcpTables(w.DB);
  const raw = w.DB;
  const batch = onPg
    ? async (list) => { await failOn?.(); return raw.batch(list); }
    : async (list) => {
        const writes = list.some((s) => !/^\s*SELECT/i.test(s.sql));
        if (writes) await failOn?.();
        await raw.exec("BEGIN");
        try {
          const out = [];
          for (const s of list) {
            const [r] = await raw.batch([s]);
            if (/^\s*SELECT 1 \/ CASE/.test(s.sql) && Object.values(r.results[0])[0] === null) throw new Error("division by zero");
            out.push(r);
          }
          await raw.exec("COMMIT");
          return out;
        } catch (e) {
          await raw.exec("ROLLBACK");
          throw e;
        }
      };
  world = { DB: Object.assign(Object.create(raw), { batch }), raw };
  return world;
}
const rows = async (sql, ...a) => ((await world.raw.prepare(sql).bind(...a).all()).results ?? []);
const run = (sql, ...a) => world.raw.prepare(sql).bind(...a).run();

const USERS = ["boss", "ann", "ben", "cat"];
beforeEach(async () => {
  if (needsSqlite.skip && !onPg) return;
  await open();
  failOn = null;
  for (const table of ["mcp_access", "mcp_access_requests", "mcp_tokens", "notifications", "audit_events", "kv_config"]) await run(`DELETE FROM ${table}`);
  if ((await rows("SELECT id FROM users WHERE id = 'ann'")).length === 0) {
    for (const u of USERS) await run("INSERT INTO users (id, email, displayName, role, isActive, passwordHash, createdAt) VALUES (?, ?, ?, ?, 1, 'x', '2026-12-01')", u, `${u}@example.test`, `Test ${u}`, u === "boss" ? "SUPER_ADMIN" : "STAFF");
  }
});

const call = async (path, body, who = "boss", role = "SUPER_ADMIN") => {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", world.DB);
    if (who) c.set("userId", who);
    if (role) c.set("userRole", role);
    await next();
  });
  app.route("/", mcpAdmin);
  const res = await app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, {});
  return { status: res.status, body: await res.json() };
};
const ask = (id, user, status = "PENDING") => run("INSERT INTO mcp_access_requests (id, user_id, status, created_at) VALUES (?, ?, ?, '2026-12-01T00:00:00Z')", id, user, status);
const allow = (user) => run("INSERT INTO mcp_access (user_id, approved_by, approved_at) VALUES (?, 'boss', '2026-12-01T00:00:00Z')", user);
const app = (id, user, revoked = null) =>
  run("INSERT INTO mcp_tokens (id, user_id, client_id, access_hash, access_expires_at, refresh_hash, refresh_expires_at, created_at, revoked_at) VALUES (?, ?, 'c1', 'a', '2099-01-01', 'r', '2099-01-01', '2026-12-01', ?)", id, user, revoked);
const live = async () => (await rows("SELECT id FROM mcp_tokens WHERE revoked_at IS NULL ORDER BY id")).map((r) => r.id);
const audits = async () => (await rows("SELECT * FROM audit_events")).map((r) => `${r.action} ${r.resourceId ?? r.resource_id}`).sort();
const unchanged = async (what) => assert.deepEqual(await audits(), [], `${what}: nothing logged`);
const sw = (module, normal, high = false) => ({ module, normal, high });

// ── modules ─────────────────────────────────────────────────────────────────

test("modules: several in one call, one log entry per switch that changed", needsSqlite, async () => {
  const r = await call("/admin/switches", { switches: [sw("sales-orders", true, true), sw("customers", true), sw("invoices", false)] });
  assert.equal(r.status, 200);
  const level = Object.fromEntries(r.body.data.plan.rows.map((x) => [x.module, x.level]));
  assert.deepEqual([level["sales-orders"], level.customers, level.invoices], ["high", "normal", "off"]);
  assert.deepEqual(await audits(), [moduleSwitchKey("customers", false), moduleSwitchKey("sales-orders", false), moduleSwitchKey("sales-orders", true)].map((k) => `update switch:${k}`).sort());
});

test("modules: no right, an unknown one, an empty list, one without high-risk, more than 200: nothing is saved", needsSqlite, async () => {
  const good = sw("sales-orders", true, true);
  const noHigh = planModules().find((m) => !m.high).module;
  for (const [what, body, role, status] of [
    ["not signed in", { switches: [good] }, "", 401],
    ["admin", { switches: [good] }, "ADMIN", 403],
    ["staff", { switches: [good] }, "STAFF", 403],
    ["unknown module", { switches: [good, sw("no-such-module", true)] }, "SUPER_ADMIN", 400],
    ["mixed: one may not be high-risk", { switches: [good, sw(noHigh, true, true)] }, "SUPER_ADMIN", 400],
    ["empty", { switches: [] }, "SUPER_ADMIN", 400],
    ["too many", { switches: Array.from({ length: 201 }, () => good) }, "SUPER_ADMIN", 400],
  ]) {
    const r = await call("/admin/switches", body, "boss", role);
    assert.equal(r.status, status, what);
    if (what === "too many") assert.match(r.body.error, /At most 200/);
    assert.equal((await rows("SELECT key FROM kv_config")).length, 0, what);
    await unchanged(what);
  }
  assert.ok(planModules().length <= 200, "every module of the page fits in one call");
});

test("modules: what is on now is read inside a transaction, so On and then Off a moment later is saved", () => {
  const src = read("api/routes/mcp-admin.ts");
  const route = src.slice(src.indexOf('app.post("/admin/switches"'), src.indexOf("// ── leak check"));
  assert.match(route, /const db = freshReads\(c\.var\.DB\);[\s\S]*applySwitchList\(db, list/);
});

test("modules: the question names how many and what changes; only those are sent", () => {
  const list = [
    { module: "a", label: "Alpha", hasHigh: true, level: "off" },
    { module: "b", label: "Beta", hasHigh: false, level: "off" },
    { module: "c", label: "Gamma", hasHigh: true, level: "high" },
  ];
  const high = planMany(list, "high");
  assert.equal(high.title, "Set 2 modules to + High-risk?");
  assert.deepEqual(high.list, [sw("a", true, true), sw("b", true)]);
  assert.deepEqual(high.lines, ["Alpha: Off → + High-risk", "Beta: Off → Normal"]);
  assert.deepEqual(high.notes, ["1 of them has no high-risk changes and gets Normal.", "1 ticked module already has this and stays as it is.", "Each high-risk change still needs the person's own Approve."]);
  assert.deepEqual(planMany(list, "off").lines, ["Gamma: + High-risk → Off"]);
  assert.equal(planMany(list.slice(0, 2), "off").list.length, 0);
});

// ── access requests ─────────────────────────────────────────────────────────

test("requests: approve several gives each access, tells each, logs each", needsSqlite, async () => {
  await ask("q1", "ann"); await ask("q2", "ben"); await ask("q3", "cat"); await allow("ben");
  const r = await call("/admin/requests/decide", { ids: ["q1", "q2"], decision: "approve" });
  assert.equal(r.status, 200);
  assert.deepEqual((await rows("SELECT user_id FROM mcp_access ORDER BY user_id")).map((x) => x.user_id ?? x.userId), ["ann", "ben"]);
  assert.deepEqual((await rows("SELECT id, status FROM mcp_access_requests ORDER BY id")).map((x) => x.status), ["APPROVED", "APPROVED", "PENDING"]);
  assert.deepEqual((await rows("SELECT user_id, title FROM notifications ORDER BY user_id")).map((x) => `${x.user_id ?? x.userId}: ${x.title}`), ["ann: AI Connector approved", "ben: AI Connector approved"]);
  assert.deepEqual(await audits(), ["update ann", "update ben"]);
});

test("requests: reject several gives nobody access", needsSqlite, async () => {
  await ask("q1", "ann"); await ask("q2", "ben");
  assert.equal((await call("/admin/requests/decide", { ids: ["q1", "q2"], decision: "reject" })).status, 200);
  assert.equal((await rows("SELECT user_id FROM mcp_access")).length, 0);
  assert.deepEqual((await rows("SELECT title FROM notifications")).map((x) => x.title), ["AI Connector request declined", "AI Connector request declined"]);
});

test("requests: one already decided, unknown, empty, too many or no right: none is decided", needsSqlite, async () => {
  await ask("q1", "ann"); await ask("q2", "ben", "REJECTED");
  for (const [what, body, role, status] of [
    ["decided", { ids: ["q1", "q2"], decision: "approve" }, "SUPER_ADMIN", 409],
    ["unknown", { ids: ["q1", "nope"], decision: "approve" }, "SUPER_ADMIN", 409],
    ["empty", { ids: [], decision: "approve" }, "SUPER_ADMIN", 400],
    ["no list", { decision: "approve" }, "SUPER_ADMIN", 400],
    ["no decision", { ids: ["q1"] }, "SUPER_ADMIN", 400],
    ["too many", { ids: Array.from({ length: 201 }, (_, i) => `q${i}`), decision: "approve" }, "SUPER_ADMIN", 400],
    ["admin", { ids: ["q1"], decision: "approve" }, "ADMIN", 403],
  ]) {
    assert.equal((await call("/admin/requests/decide", body, "boss", role)).status, status, what);
    assert.deepEqual((await rows("SELECT status FROM mcp_access_requests ORDER BY id")).map((x) => x.status), ["PENDING", "REJECTED"], what);
    assert.equal((await rows("SELECT user_id FROM mcp_access")).length, 0, what);
    await unchanged(what);
  }
});

test("requests: one decided by somebody else in between undoes the whole call", needsSqlite, async () => {
  await ask("q1", "ann"); await ask("q2", "ben");
  let armed = 0;
  // After the check and before the save. On Postgres the check itself is a batch too, so it is the second one.
  failOn = async () => {
    armed += 1;
    if (armed === (onPg ? 2 : 1)) await run("UPDATE mcp_access_requests SET status = 'REJECTED', decided_by = 'other' WHERE id = 'q2'");
  };
  const r = await call("/admin/requests/decide", { ids: ["q1", "q2"], decision: "approve" });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /Nothing was changed/);
  assert.deepEqual((await rows("SELECT status FROM mcp_access_requests ORDER BY id")).map((x) => x.status), ["PENDING", "REJECTED"]);
  assert.equal((await rows("SELECT user_id FROM mcp_access")).length, 0);
  assert.equal((await rows("SELECT id FROM notifications")).length, 0);
  await unchanged("race");
});

// ── allowed people and connected apps ───────────────────────────────────────

test("people: remove several takes access and signs their apps out, nobody else's", needsSqlite, async () => {
  for (const u of ["ann", "ben", "cat"]) { await allow(u); await app(`t-${u}`, u); }
  assert.equal((await call("/admin/access/remove", { userIds: ["ann", "ben"] })).status, 200);
  assert.deepEqual((await rows("SELECT user_id FROM mcp_access")).map((x) => x.user_id ?? x.userId), ["cat"]);
  assert.deepEqual(await live(), ["t-cat"]);
  assert.deepEqual(await audits(), ["delete ann", "delete ben"]);
});

test("people: an unknown one, an empty list, too many or no right: nobody loses access", needsSqlite, async () => {
  await allow("ann"); await app("t-ann", "ann");
  for (const [what, userIds, role, status] of [
    ["unknown", ["ann", "nobody"], "SUPER_ADMIN", 404],
    ["empty", [], "SUPER_ADMIN", 400],
    ["too many", Array.from({ length: 201 }, (_, i) => `u${i}`), "SUPER_ADMIN", 400],
    ["admin", ["ann"], "ADMIN", 403],
  ]) {
    assert.equal((await call("/admin/access/remove", { userIds }, "boss", role)).status, status, what);
    assert.equal((await rows("SELECT user_id FROM mcp_access")).length, 1, what);
    assert.deepEqual(await live(), ["t-ann"], what);
    await unchanged(what);
  }
});

test("apps: disconnect several; one that signed out meanwhile does not stop the rest", needsSqlite, async () => {
  await app("t1", "ann"); await app("t2", "ben"); await app("t3", "cat"); await app("t4", "cat", "2026-12-02");
  const r = await call("/admin/revoke", { tokenIds: ["t1", "t2", "t4"] });
  assert.deepEqual([r.status, r.body.data.revoked], [200, 2]);
  assert.deepEqual(await live(), ["t3"]);
  assert.deepEqual(await audits(), ["delete t1", "delete t2"]);
  // The one-by-one form of an open older page still works.
  assert.equal((await call("/admin/revoke", { tokenId: "t3" })).body.data.revoked, 1);
});

test("apps: a person disconnects several of their own; with somebody else's among them, none", needsSqlite, async () => {
  await app("t1", "ann"); await app("t2", "ann"); await app("t3", "ben");
  assert.equal((await call("/me/revoke", { tokenIds: ["t1", "t3"] }, "ann", "STAFF")).status, 404);
  assert.deepEqual(await live(), ["t1", "t2", "t3"]);
  await unchanged("mixed");
  assert.equal((await call("/admin/revoke", { tokenIds: ["t1"] }, "ann", "STAFF")).status, 403);
  assert.equal((await call("/me/revoke", { tokenIds: [] }, "ann", "STAFF")).status, 400);
  assert.equal((await call("/me/revoke", { tokenIds: ["t1", "t2"] }, "ann", "STAFF")).body.data.revoked, 2);
  assert.deepEqual(await live(), ["t3"]);
});

// ── the ticks ───────────────────────────────────────────────────────────────

test("what can be ticked: Retry where the server offers it, Stop only for other people's waiting changes", () => {
  assert.deepEqual(pick.retryableIds([{ id: "a", retryable: true }, { id: "b" }, { id: "c", retryable: true, forOwner: { id: "x" } }]), ["a"]);
  assert.deepEqual(pick.stoppableIds([{ id: "a", state: "waiting" }, { id: "b", state: "waiting", mine: true }, { id: "c", state: "expired" }]), ["a"]);
});

test("Select all of a search adds to the ticks made before it, and takes only its own away", () => {
  const both = pick.toggleShown(new Set(["x"]), ["a", "b"]);
  assert.deepEqual([...both].sort(), ["a", "b", "x"]);
  assert.deepEqual([...pick.toggleShown(both, ["a", "b"])], ["x"]);
});

test("the AI can reach none of the list forms", async () => {
  const { matchRoute } = await import("../src/api/lib/mcp-change.ts");
  for (const p of ["admin/requests/decide", "admin/access/remove", "admin/revoke", "me/revoke"]) assert.equal(matchRoute("POST", `/api/mcp-admin/${p}`)?.route.tier ?? "never", "never", p);
});

test("on a phone only the round bar is as wide as its words: Proceed PO on the MRP page stays full width", () => {
  const css = read("pages/m/card-tables.css");
  const wide = css.split("\n").filter((l) => l.includes("[data-bulk-bar") && l.includes("width: max-content"));
  assert.equal(wide.length, 1);
  assert.match(wide[0], /\[data-bulk-bar="round"\]/);
  assert.match(read("components/ui/bulk-action-bar.tsx"), /data-bulk-bar="round"/);
  assert.match(read("pages/planning/mrp-phone.tsx"), /<div data-bulk-bar className="fixed inset-x-3/);
});

test("every list of the page has ticks, and each action is asked first", () => {
  const page = read("pages/settings/AiConnector.tsx");
  for (const list of ["my-apps", "requests", "apps", "people"]) assert.ok(page.includes(`picksOf("${list}"`), list);
  assert.match(read("pages/settings/AiConnectorModules.tsx"), /planMany\(ticked, level\)/);
  const approvals = read("pages/settings/AiConnectorApprovals.tsx");
  for (const list of ["stop", "decide", "retry"]) assert.ok(approvals.includes(`picksOf("${list}"`), list);
  assert.match(read("pages/settings/AiPickParts.tsx"), /if \(!\(await confirm\([\s\S]*?\)\)\) return;\s*if \(await a\.run\(\)\) pick\.clear\(\);/);
  // On a phone the ticks come after "Select".
  assert.match(read("pages/m/screens/AiApprovalsScreen.tsx"), /usePicks\(true\)/);
  assert.match(read("pages/m/screens/AiApprovalsPast.tsx"), /usePicks\(true\)[\s\S]*await confirm\([\s\S]*ev\.stopMany\(/);
});
