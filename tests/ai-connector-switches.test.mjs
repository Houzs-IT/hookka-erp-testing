// ---------------------------------------------------------------------------
// ai-connector-switches.test.mjs — AI permissions tab (owner 2026-12-16
// redesign): presets map to the right switch set, the bulk write is one
// transaction with one audit entry per change and Super Admin only, the named
// actions are folded into the module list, and "Meetings & email" is a new
// switch that is ON by default.
// ---------------------------------------------------------------------------
import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { fakeDb } from "./_mcp-fake-db.mjs";

const plan = await import("../src/api/lib/mcp-switch-plan.ts");
const actions = await import("../src/api/lib/mcp-actions.ts");
const ch = await import("../src/api/lib/mcp-change.ts");
const read = (p) => readFileSync(p, "utf8");

const MODS = [
  { module: "sales-orders", normal: 9, high: 4 },
  { module: "customers", normal: 2, high: 0 },
  { module: "accounting", normal: 0, high: 82 },
  { module: "@notes", normal: 1, high: 0 },
];

test("presets: Read-only = all off, Everyday = all Normal, Full = High where the module has it, else Normal", () => {
  assert.deepEqual(plan.presetSwitches("read", MODS), MODS.map((m) => ({ module: m.module, normal: false, high: false })));
  assert.deepEqual(plan.presetSwitches("everyday", MODS), MODS.map((m) => ({ module: m.module, normal: true, high: false })));
  assert.deepEqual(plan.presetSwitches("full", MODS), [
    { module: "sales-orders", normal: true, high: true },
    { module: "customers", normal: true, high: false },
    { module: "accounting", normal: true, high: true },
    { module: "@notes", normal: true, high: false },
  ]);
  // every real module and the three named-action rows are covered
  const all = plan.presetSwitches("full").map((x) => x.module);
  for (const m of ch.catalogModules()) assert.ok(all.includes(m.module), m.module);
  for (const k of ["@mail-reply", "@notes", "@meetings-email"]) assert.ok(all.includes(k), k);
});

test("current preset is detected, else custom", () => {
  const rows = (lv) => [
    { hasHigh: true, level: lv[0] },
    { hasHigh: false, level: lv[1] },
  ];
  assert.equal(plan.currentPreset(rows(["off", "off"])), "read");
  assert.equal(plan.currentPreset(rows(["normal", "normal"])), "everyday");
  assert.equal(plan.currentPreset(rows(["high", "normal"])), "full");
  assert.equal(plan.currentPreset(rows(["high", "off"])), "custom");
});

test("switch list: known rows only, High only where there is high-risk, High implies Normal", () => {
  assert.equal(plan.validateSwitchList([{ module: "nope", normal: true, high: false }]).ok, false);
  assert.equal(plan.validateSwitchList([{ module: "announcements", normal: true, high: true }]).ok, false);
  assert.equal(plan.validateSwitchList([]).ok, false);
  assert.equal(plan.validateSwitchList([{ module: "customers", normal: true, high: false }, { module: "customers", normal: false, high: false }]).ok, false);
  const v = plan.validateSwitchList([{ module: "sales-orders", normal: false, high: true }]);
  assert.deepEqual(v, { ok: true, list: [{ module: "sales-orders", normal: true, high: true }] });
});

test("apply: ONE batch (transaction), only real changes; PO approve follows Purchase Orders + High-risk; named rows map to their switches", async () => {
  const db = fakeDb();
  const changes = await plan.applySwitchList(
    db,
    [
      { module: "purchase-orders", normal: true, high: true },
      { module: "@mail-reply", normal: true, high: false },
      { module: "@notes", normal: true, high: false },
      { module: "@meetings-email", normal: true, high: false },
    ],
    "admin",
    true,
  );
  assert.equal(db.batches, 1);
  const keys = changes.map((c) => c.key).sort();
  assert.deepEqual(keys, [
    actions.ACTIONS_SWITCH_KEY,
    actions.writeSwitchKey("mail_reply"),
    actions.writeSwitchKey("note"),
    ch.moduleSwitchKey("purchase-orders", false),
    ch.moduleSwitchKey("purchase-orders", true),
  ].sort(), "Meetings & email is already on (default) so it is not rewritten");
  assert.equal(await actions.writeActionSwitch(db, "po_approval"), true);
  assert.equal(await actions.actionsEnabled(db), true);
  // nothing changes → no write at all
  const again = await plan.applySwitchList(db, [{ module: "purchase-orders", normal: true, high: true }], "admin");
  assert.equal(again.length, 0);
  assert.equal(db.batches, 1);
  // PO back to Normal → PO approve follows it off
  await plan.applySwitchList(db, [{ module: "purchase-orders", normal: true, high: false }], "admin");
  assert.equal(await actions.writeActionSwitch(db, "po_approval"), false);
  const p = await plan.readPlan(db);
  assert.equal(p.rows.find((r) => r.module === "purchase-orders").level, "normal");
  assert.ok(!("poApprovalMatches" in p), "no separate PO approve switch to keep in line");
});

test("apply: the audit rows go into the SAME batch as the switches", async () => {
  const db = fakeDb();
  const audited = [];
  const changes = await plan.applySwitchList(db, [{ module: "customers", normal: true, high: false }], "admin", undefined, async (ch) => ({ run: async () => audited.push(ch.key) }));
  assert.equal(changes.length, 1);
  assert.equal(db.batches, 1);
  assert.deepEqual(audited, [ch.moduleSwitchKey("customers", false)]);
});

test("apply is all-or-nothing: a failing statement leaves every switch as it was", async () => {
  const db = fakeDb();
  const real = db.prepare.bind(db);
  let n = 0;
  db.prepare = (sql) => {
    const st = real(sql);
    if (sql.startsWith("INSERT INTO kv_config") && ++n === 2) {
      const bind = st.bind;
      st.bind = (...a) => {
        bind(...a);
        st.run = async () => {
          throw new Error("boom");
        };
        return st;
      };
    }
    return st;
  };
  await assert.rejects(plan.applySwitchList(db, [{ module: "sales-orders", normal: true, high: true }], "admin"));
  assert.equal(db.kv.size, 0);
});

test("Meetings & email: ON by default, gates meeting and email proposals together with the main switch", async () => {
  const db = fakeDb();
  assert.equal(await actions.meetingsEmailEnabled(db), true, "no row = on");
  await actions.setActionsEnabled(db, true, "admin");
  assert.equal(await actions.kindAllowed(db, "meeting"), null);
  assert.equal(await actions.kindAllowed(db, "email"), null);
  await actions.setMeetingsEmailEnabled(db, false, "admin");
  assert.equal(await actions.meetingsEmailEnabled(db), false);
  assert.match(await actions.kindAllowed(db, "meeting"), /Meetings & email/);
  assert.match(await actions.kindAllowed(db, "email"), /Meetings & email/);
  assert.equal(await actions.kindAllowed(db, "change"), null, "other kinds are not touched");
  await actions.setActionsEnabled(db, false, "admin");
  await actions.setMeetingsEmailEnabled(db, true, "admin");
  assert.equal(await actions.kindAllowed(db, "meeting"), actions.ACTIONS_OFF_MESSAGE, "the main switch still decides first");
  // the MCP side uses it: propose_* and tools/list
  const mcp = read("src/api/routes/mcp.ts");
  assert.match(mcp, /const off = await kindAllowed\(c\.var\.DB, kind\);/);
  assert.match(mcp, /if \(name === "propose_meeting"\) return main && meetOn;/);
  assert.match(mcp, /if \(name === "propose_email"\) return main && meetOn &&/);
  // confirm_action checks only the main switch up front; the row's own kind is checked on the peek
  assert.match(read("src/api/lib/mcp-write-actions.ts"), /const mainOff = await kindAllowed\(deps\.db, "change"\);/);
});

test("bulk switches route: Super Admin only, preset or list, one audit per changed switch", () => {
  const admin = read("src/api/routes/mcp-admin.ts");
  const route = admin.slice(admin.indexOf('app.post("/admin/switches"'), admin.indexOf("// ── leak check"));
  assert.match(route, /const denied = requireSuperAdmin\(c\);\s*if \(denied\) return denied;/);
  assert.match(route, /presetSwitches\(body\.preset as Preset\)/);
  assert.match(route, /main = body\.preset === "read" \? undefined : true;/, "Everyday / Full turn the main switch on; Read-only leaves it");
  assert.match(route, /validateSwitchList\(body\.switches\)/);
  assert.match(route, /applySwitchList\(c\.var\.DB, list, uid\(c\), main, \(ch\) =>\s*buildAuditStatement\(c, \{ resource: "ai-connector", resourceId: `switch:\$\{ch\.key\}`/);
  // the AI can never reach the connector's own settings
  assert.equal(ch.matchRoute("POST", "/api/mcp-admin/admin/switches")?.route.tier ?? "never", "never");
});

test("wrong answers: staff see their own, Super Admin everyone's, never an AI token", () => {
  const admin = read("src/api/routes/mcp-admin.ts");
  const route = admin.slice(admin.indexOf('app.get("/me/wrong-answers"'), admin.indexOf('app.post("/me/approvals/bulk"'));
  assert.match(route, /viaAiToken\(c\)/);
  assert.match(route, /listWrongAnswers\(c\.var\.DB, all \? null : uid\(c\)\)/);
  assert.match(route, /const all = role\(c\) === "SUPER_ADMIN";/);
  assert.match(read("src/api/lib/mcp-store.ts"), /WHERE f\.staff_id = \?/);
});

test("waitingApprovalCount is one COUNT(*) with the waiting filters", () => {
  const src = read("src/api/lib/mcp-actions.ts");
  const fn = src.slice(src.indexOf("export async function waitingApprovalCount"), src.indexOf("/** The person's Approve in Hookka: single use"));
  assert.match(fn, /SELECT COUNT\(\*\) AS n FROM mcp_pending_actions\s+WHERE user_id = \? AND awaiting_since IS NOT NULL AND used_at IS NULL AND cancelled_at IS NULL AND expires_at > \?/);
  assert.ok(!/approvalsFor/.test(fn));
});

test("approval link uses APP_URL, else the request origin", () => {
  const mcp = read("src/api/routes/mcp.ts");
  assert.match(mcp, /export function appOriginOf\(c: Context<Env>\): string \{[\s\S]{0,200}APP_URL/);
  assert.match(mcp, /appOrigin: appOriginOf\(c\),/);
  assert.match(read("src/api/lib/mcp-write-actions.ts"), /awaitingApprovalText\(cp\.title, deps\.appOrigin \?\? deps\.origin\)/);
});
