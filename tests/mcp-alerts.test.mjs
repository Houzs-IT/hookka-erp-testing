// PR D — proactive alerts to the person responsible (src/api/lib/mcp-alerts.ts,
// src/api/lib/mcp-alerts-store.ts, src/api/routes/mcp-alerts.ts).
// Routing, opt-out, permission scoping (module read, customer scope, money),
// dedupe + daily cap, the once-a-day claim, delivery as in-app notifications
// only, and the my_alerts tool wiring. ZZTEST data only; an in-memory DB.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const A = await import("../src/api/lib/mcp-alerts.ts");
const S = await import("../src/api/lib/mcp-alerts-store.ts");
const mcp = await import("../src/api/routes/mcp.ts");

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const person = (userId, role, active = true) => ({ userId, role, orgId: "hookka", name: `ZZTEST ${userId}`, active });
const PEOPLE = new Map(
  [
    person("zz-sales-a", "SALES"),
    person("zz-sales-b", "SALES"),
    person("zz-fin", "FINANCE"),
    person("zz-buyer", "PROCUREMENT"),
    person("zz-qa", "QA"),
    person("zz-gone", "SALES", false),
    { ...person("zz-other-fin", "FINANCE"), orgId: "zztest-org-b" },
    { ...person("zz-other-sales", "SALES"), orgId: "zztest-org-b" },
  ].map((p) => [p.userId, p]),
);

const item = (over) => ({
  type: "so_overdue",
  id: "zz-so-1",
  orgId: "hookka",
  ref: "ZZTEST-SO-1",
  status: "CONFIRMED",
  customerId: "zz-cust-a",
  customerOwnerId: "zz-sales-a",
  party: "ZZTEST Customer A",
  days: 5,
  amountSen: 123456,
  detail: "expected 2026-12-12",
  link: "/sales/zz-so-1",
  to: ["zz-sales-a"],
  ...over,
});

const ALL_ON = new Set(A.ALERT_TYPE_KEYS);
const can = (...perms) => (p) => perms.includes(p);

// ── types + switches ────────────────────────────────────────────────────────

test("five alert types, matching the approved design, all OFF by default", () => {
  assert.deepEqual(A.ALERT_TYPES.map((t) => [t.key, t.name, t.to]), [
    ["so_overdue", "Sales orders overdue", "the salesperson"],
    ["po_late", "Purchase orders late from supplier", "the purchaser"],
    ["stock_low", "Stock below minimum", "the purchaser"],
    ["ar_unpaid", "Invoices unpaid 30+ days", "the salesperson and finance"],
    ["svc_overdue", "Service case past its due time", "the case owner"],
  ]);
  assert.deepEqual(Object.values(A.parseSwitches(null)), [false, false, false, false, false]);
  assert.deepEqual(A.parseSwitches('{"so_overdue":true,"po_late":"yes","bogus":true}').so_overdue, true);
  assert.equal(A.parseSwitches('{"po_late":"yes"}').po_late, false, "only a real true switches on");
  assert.equal(A.parseSwitches("not json").ar_unpaid, false);
  assert.deepEqual(A.parseSwitchInput({ type: "stock_low", on: true }), { ok: true, type: "stock_low", on: true });
  assert.equal(A.parseSwitchInput({ type: "drop_table", on: true }).ok, false);
  assert.equal(A.parseSwitchInput({ type: "stock_low", on: "1" }).ok, false);
});

// ── routing ─────────────────────────────────────────────────────────────────

test("routing: each item goes to the people responsible for it, once", () => {
  const items = [
    item({}),
    item({ type: "ar_unpaid", id: "zz-inv-1", ref: "ZZTEST-INV-1", to: ["zz-sales-a", "zz-fin", "zz-fin"] }),
    item({ type: "stock_low", id: "zz-rm-1", ref: "ZZTEST-RM-1", customerId: "", customerOwnerId: "", amountSen: null, to: ["zz-buyer"] }),
  ];
  const c = A.routeAlerts(items, { enabled: ALL_ON, optOuts: new Map(), people: PEOPLE });
  assert.deepEqual(c.map((x) => `${x.userId}:${x.item.type}`), ["zz-sales-a:so_overdue", "zz-sales-a:ar_unpaid", "zz-fin:ar_unpaid", "zz-buyer:stock_low"]);
});

test("routing: a type the Super Admin switched off sends nothing", () => {
  const c = A.routeAlerts([item({}), item({ type: "po_late", id: "zz-po-1", to: ["zz-buyer"] })], { enabled: new Set(["po_late"]), optOuts: new Map(), people: PEOPLE });
  assert.deepEqual(c.map((x) => x.item.type), ["po_late"]);
});

test("opt-out: a person who turned a type off gets none of it; others still do", () => {
  const optOuts = new Map([["zz-fin", new Set(["ar_unpaid"])]]);
  const c = A.routeAlerts([item({ type: "ar_unpaid", id: "zz-inv-2", to: ["zz-sales-a", "zz-fin"] })], { enabled: ALL_ON, optOuts, people: PEOPLE });
  assert.deepEqual(c.map((x) => x.userId), ["zz-sales-a"]);
});

test("routing: inactive or unknown accounts get nothing", () => {
  const c = A.routeAlerts([item({ to: ["zz-gone", "zz-nobody", ""] })], { enabled: ALL_ON, optOuts: new Map(), people: PEOPLE });
  assert.equal(c.length, 0);
});

// ── permission scoping ──────────────────────────────────────────────────────

test("scope: no read on the module → the person is not shown the item at all", () => {
  assert.equal(A.scopeAlert(item({}), PEOPLE.get("zz-qa"), can("invoices:read")), null);
  assert.ok(A.scopeAlert(item({}), PEOPLE.get("zz-sales-a"), can("sales-orders:read")));
});

test("scope: a customer-scoped role never gets another salesperson's customer", () => {
  const foreign = item({ customerOwnerId: "zz-sales-b" });
  assert.equal(A.scopeAlert(foreign, PEOPLE.get("zz-sales-a"), can("sales-orders:read")), null);
  // Unassigned customers are public (owner 2026-08-04); unscoped roles see everything they may read.
  assert.ok(A.scopeAlert(item({ customerOwnerId: "" }), PEOPLE.get("zz-sales-a"), can("sales-orders:read")));
  assert.ok(A.scopeAlert(item({ type: "ar_unpaid", customerOwnerId: "zz-sales-b" }), PEOPLE.get("zz-fin"), can("invoices:read")));
  // A service case opened by a salesperson for a customer now owned by someone else: hidden from them.
  assert.equal(A.scopeAlert(item({ type: "svc_overdue", customerOwnerId: "zz-sales-b", amountSen: null }), PEOPLE.get("zz-sales-a"), can("service-cases:read")), null);
});

test("scope: money goes through the redactor — shown to a reader of a money module, hidden otherwise", () => {
  const inv = A.scopeAlert(item({ type: "ar_unpaid", amountSen: 50000 }), PEOPLE.get("zz-fin"), can("invoices:read"));
  assert.equal(inv.amountSen, 50000);
  assert.equal(inv.amountHidden, false);
  assert.match(A.alertText(inv).message, /RM 500\.00/);
  // A raw-material alert carrying a value: a storekeeper reads stock, not money.
  const rm = A.scopeAlert(item({ type: "stock_low", customerId: "", customerOwnerId: "", amountSen: 99900 }), PEOPLE.get("zz-buyer"), can("raw-materials:read"));
  assert.equal(rm.amountSen, null);
  assert.equal(rm.amountHidden, true);
  assert.match(A.alertText(rm).message, /RM hidden \(no access\)/);
  assert.doesNotMatch(A.alertText(rm).message, /999/);
  const rmAcc = A.scopeAlert(item({ type: "stock_low", customerId: "", customerOwnerId: "", amountSen: 99900 }), PEOPLE.get("zz-buyer"), can("raw-materials:read", "accounting:read"));
  assert.equal(rmAcc.amountSen, 99900);
  // The scoped alert never carries the other recipients.
  assert.deepEqual(inv.to, []);
});

test("tenancy: two orgs — an item reaches only people of its own org, even when named or by role", () => {
  const items = [
    item({ type: "ar_unpaid", id: "zz-inv-a", to: ["zz-fin", "zz-other-fin"] }),
    item({ type: "ar_unpaid", id: "zz-inv-b", orgId: "zztest-org-b", customerOwnerId: "zz-other-sales", to: ["zz-other-sales", "zz-other-fin", "zz-fin"] }),
  ];
  const c = A.routeAlerts(items, { enabled: ALL_ON, optOuts: new Map(), people: PEOPLE });
  assert.deepEqual(c.map((x) => `${x.userId}:${x.item.id}`).sort(), ["zz-fin:zz-inv-a", "zz-other-fin:zz-inv-b", "zz-other-sales:zz-inv-b"]);
  // scopeAlert is a second wall: another org's item is never shown, whatever the permissions.
  const all = (p) => p.endsWith(":read") || p === "accounting:read";
  assert.equal(A.scopeAlert(items[1], PEOPLE.get("zz-fin"), all), null);
  assert.equal(A.scopeAlert(items[0], PEOPLE.get("zz-other-fin"), all), null);
  assert.ok(A.scopeAlert(items[1], PEOPLE.get("zz-other-fin"), all));
  // No org on the account = the default org.
  assert.ok(A.scopeAlert(items[0], { userId: "zz-fin", role: "FINANCE", orgId: null }, all));
});

test("tenancy: the loaders read org_id, narrow my_alerts by org in SQL, and the role fallback stays in the item's org", () => {
  const store = src("src/api/lib/mcp-alerts-store.ts");
  for (const t of ["sales_orders", "purchase_orders", "raw_materials", "invoices"]) assert.match(store, new RegExp(`SELECT id, org_id,[\\s\\S]{0,200}FROM ${t}[\\s\\S]{0,400}\\$\\{orgSql\\(org\\)\\}`), t);
  assert.match(store, /SELECT id, org_id, created_by, customer_id FROM service_cases/);
  assert.equal((store.match(/idsWithRole\(people, (PURCHASER|FINANCE)_ROLES, o\)/g) ?? []).length, 3);
  assert.match(src("src/api/routes/mcp-alerts.ts"), /loadAlertItems\(db\(c\), enabled, day, now\.getTime\(\), people, orgOf\(person\)\)/);
});

// ── dedupe + cap ────────────────────────────────────────────────────────────

test("dedupe: the same item with the same status is not alerted again; a changed status is", () => {
  const a = A.scopeAlert(item({}), PEOPLE.get("zz-sales-a"), can("sales-orders:read"));
  const last = new Map([[A.sentKey("zz-sales-a", a), A.fingerprint(a)]]);
  assert.deepEqual(A.pickToSend("zz-sales-a", [a], last, 0), { send: [], deferred: 0, duplicate: 1 });
  const moved = { ...a, status: "READY_TO_SHIP" };
  assert.equal(A.pickToSend("zz-sales-a", [moved], last, 0).send.length, 1);
  // Another person's ledger row does not stop this person's alert.
  assert.equal(A.pickToSend("zz-fin", [a], last, 0).send.length, 1);
});

test("cap: at most maxPerPersonPerDay a day, most late first, counting what was already sent today", () => {
  const cap = A.ALERTS_CONFIG.maxPerPersonPerDay;
  const many = Array.from({ length: cap + 4 }, (_, i) => ({ ...A.scopeAlert(item({ id: `zz-so-${i}`, ref: `ZZTEST-SO-${i}`, days: i }), PEOPLE.get("zz-sales-a"), can("sales-orders:read")) }));
  const r = A.pickToSend("zz-sales-a", many, new Map(), 0);
  assert.equal(r.send.length, cap);
  assert.equal(r.deferred, 4);
  assert.equal(r.send[0].days, cap + 3, "most late first");
  const r2 = A.pickToSend("zz-sales-a", many, new Map(), cap - 2);
  assert.equal(r2.send.length, 2);
  assert.equal(A.pickToSend("zz-sales-a", many, new Map(), cap + 5).send.length, 0);
});

test("text: English title, link into the ERP, severity by age", () => {
  const t = A.alertText(A.scopeAlert(item({ days: 1 }), PEOPLE.get("zz-sales-a"), can("sales-orders:read")));
  assert.equal(t.title, "Sales order ZZTEST-SO-1 is 1 day overdue");
  assert.equal(t.link, "/sales/zz-so-1");
  assert.equal(t.type, "ORDER");
  assert.equal(t.severity, "WARNING");
  assert.equal(A.alertText(A.scopeAlert(item({ type: "ar_unpaid", days: 45 }), PEOPLE.get("zz-fin"), can("invoices:read"))).severity, "CRITICAL");
  for (const def of A.ALERT_TYPES) assert.ok(["ORDER", "PRODUCTION", "INVENTORY", "DELIVERY", "QUALITY", "FINANCE", "SYSTEM"].includes(def.notificationType), "notifications.type CHECK");
});

test("time: Malaysia day and hour; whole days between dates", () => {
  assert.deepEqual(A.mytDay(new Date("2026-12-16T23:30:00Z")), { day: "2026-12-17", hour: 7 });
  assert.equal(A.daysBetween("2026-12-10", "2026-12-17"), 7);
  assert.equal(A.daysBetween("garbage", "2026-12-17"), 0);
  assert.equal(A.addDaysIso("2026-12-17", -30), "2026-11-17");
});

// ── store: claim, ledger, delivery (in-memory DB) ──────────────────────────

function fakeDb() {
  const sent = new Map();
  const notes = [];
  const runs = new Map();
  const kv = new Map();
  const prefs = new Map();
  const db = {
    sent, notes, runs, kv, prefs,
    prepare(sql) {
      const q = sql.replace(/\s+/g, " ").trim();
      let args = [];
      const stmt = {
        bind(...a) {
          args = a;
          return stmt;
        },
        async run() {
          if (/^(CREATE|ALTER)/.test(q)) return {};
          if (q.startsWith("INSERT INTO notifications")) {
            const [id, ...rest] = args;
            notes.push({ id, args: rest, sql: q });
            return {};
          }
          if (q.startsWith("INSERT INTO mcp_alert_sent")) {
            const [user_id, alert_type, item_id, fingerprint, day, notification_id] = args;
            sent.set(`${user_id}|${alert_type}|${item_id}`, { user_id, alert_type, item_id, fingerprint, day, notification_id });
            return {};
          }
          if (q.startsWith("INSERT INTO mcp_alert_prefs")) {
            const [u, t, off] = args;
            prefs.set(`${u}|${t}`, { user_id: u, alert_type: t, off });
            return {};
          }
          if (q.startsWith("INSERT INTO kv_config")) {
            kv.set(args[0], args[1]);
            return {};
          }
          if (q.startsWith("UPDATE mcp_alert_runs")) {
            const r = runs.get(args[4]);
            if (r) Object.assign(r, { finished_at: args[0], people: args[1], sent: args[2], note: args[3] });
            return {};
          }
          if (/^DELETE/i.test(q)) throw new Error("the alerts code must never delete");
          throw new Error(`unexpected run: ${q}`);
        },
        async all() {
          if (q.startsWith("SELECT user_id, alert_type, item_id, fingerprint, day FROM mcp_alert_sent")) return { results: [...sent.values()] };
          if (q.startsWith("SELECT alert_type FROM mcp_alert_prefs")) return { results: [...prefs.values()].filter((p) => p.user_id === args[0] && p.off === 1) };
          if (q.startsWith("SELECT user_id, alert_type FROM mcp_alert_prefs")) return { results: [...prefs.values()].filter((p) => p.off === 1) };
          return { results: [] };
        },
        async first() {
          if (q.startsWith("INSERT INTO mcp_alert_runs")) {
            if (runs.has(args[0])) return null;
            runs.set(args[0], { day: args[0], started_at: args[1] });
            return { day: args[0] };
          }
          if (q.startsWith("SELECT value FROM kv_config")) return kv.has(args[0]) ? { value: kv.get(args[0]) } : null;
          return null;
        },
      };
      return stmt;
    },
    async batch(stmts) {
      for (const s of stmts) await s.run();
      return [];
    },
  };
  return db;
}

test("store: the day is claimed once — a second heartbeat the same day does nothing", async () => {
  S._resetAlertStoreForTests();
  const db = fakeDb();
  assert.equal(await S.claimRun(db, "2026-12-17"), true);
  assert.equal(await S.claimRun(db, "2026-12-17"), false);
  assert.equal(await S.claimRun(db, "2026-12-18"), true);
});

test("store: delivery = in-app notifications to that person only, plus the dedupe ledger; then the ledger stops a repeat", async () => {
  S._resetAlertStoreForTests();
  const db = fakeDb();
  const p = PEOPLE.get("zz-sales-a");
  const a = A.scopeAlert(item({}), p, can("sales-orders:read"));
  const n = await S.deliverAlerts(db, p, [a], 2, "2026-12-17");
  assert.equal(n, 1);
  assert.equal(db.notes.length, 2, "one alert + one overflow line");
  for (const x of db.notes) assert.equal(x.args.at(-1), "zz-sales-a", "addressed to the person, never a broadcast");
  assert.match(db.notes[1].args[0], /2 more alerts for tomorrow/);
  const ledger = await S.sentLedger(db, "2026-12-17");
  assert.equal(ledger.today.get("zz-sales-a"), 1);
  assert.equal(A.pickToSend("zz-sales-a", [a], ledger.last, ledger.today.get("zz-sales-a")).duplicate, 1);
});

test("store: switches default OFF; a person's opt-out is an upsert of their own row (nothing deleted)", async () => {
  S._resetAlertStoreForTests();
  const db = fakeDb();
  assert.equal((await S.alertSwitches(db)).so_overdue, false);
  await S.setAlertSwitch(db, "so_overdue", true);
  assert.equal((await S.alertSwitches(db)).so_overdue, true);
  assert.equal((await S.alertSwitches(db)).po_late, false);
  await S.setMyAlert(db, "zz-fin", "ar_unpaid", false);
  assert.deepEqual([...(await S.optOutsFor(db, "zz-fin"))], ["ar_unpaid"]);
  await S.setMyAlert(db, "zz-fin", "ar_unpaid", true);
  assert.deepEqual([...(await S.optOutsFor(db, "zz-fin"))], []);
  assert.equal((await S.allOptOuts(db)).size, 0);
});

// ── wiring (source checks) ──────────────────────────────────────────────────

test("my_alerts is a read-only MCP tool", () => {
  const t = mcp.TOOLS.find((x) => x.name === "my_alerts");
  assert.ok(t, "my_alerts is listed");
  assert.equal(t.annotations.readOnlyHint, true);
  assert.match(src("src/api/routes/mcp.ts"), /name === MY_ALERTS_TOOL\.name[\s\S]{0,200}myAlertsAnswer\(c, originOf\(c\)\)/);
});

test("route: CRON_SECRET run, Super Admin switch, audited changes, no outbound email", () => {
  const r = src("src/api/routes/mcp-alerts.ts");
  assert.match(r, /internal\.post\("\/run"[\s\S]{0,300}constantTimeEqual\(c\.req\.header\("x-cron-secret"\)/);
  assert.match(r, /settings\.put\("\/admin"[\s\S]{0,120}requireSuperAdmin\(c\)/);
  assert.equal((r.match(/emitAudit\(/g) ?? []).length, 2, "both settings writes are audited");
  const store = src("src/api/lib/mcp-alerts-store.ts");
  for (const f of [r, store, src("src/api/lib/mcp-alerts.ts")]) {
    assert.doesNotMatch(f, /enqueueEmail|sendPush|\bfetch\(|wa\.me|graph\.facebook|whatsapp-|\/whatsapp/, "alerts never leave the company");
    assert.doesNotMatch(f, /\bDELETE\s+FROM\b/i, "nothing is deleted");
  }
  // Loaders only read business tables.
  assert.doesNotMatch(store, /(UPDATE|INSERT INTO)\s+(sales_orders|purchase_orders|raw_materials|invoices|service_cases|customers|users)\b/i);
  assert.match(src("src/api/routes/agent-heartbeat.ts"), /\/api\/internal\/mcp-alerts\/run/);
  assert.match(src("src/api/worker.ts"), /app\.route\("\/api\/mcp-admin\/alerts", mcpAlertsSettings\);\s*app\.route\("\/api\/mcp-admin", mcpAdmin\)/);
});

// ── nobody named → the desk ─────────────────────────────────────────────────

const DESK_PEOPLE = new Map(
  [
    ...PEOPLE.values(),
    person("zz-office", "OFFICE"),
    person("zz-admin", "SUPER_ADMIN"),
    person("zz-qa-gone", "QA", false),
    { ...person("zz-other-qa", "QA"), orgId: "zztest-org-b" },
  ].map((p) => [p.userId, p]),
);

/** Answers each loader query from the table it reads. */
const tableDb = (tables) => ({
  prepare(sql) {
    const table = /FROM (\w+)/.exec(sql)[1];
    const results = tables[table] ?? [];
    const stmt = { bind: () => stmt, all: async () => ({ results }) };
    return stmt;
  },
});

test("an overdue order tells its salesperson; with none the sales team, with one switched off the office", async () => {
  const order = (id, customer) => ({ id, org_id: "hookka", customer_id: customer, hookka_expected_dd: "2026-12-01" });
  const db = tableDb({
    sales_orders: [order("o1", "c-named"), order("o2", "c-nobody"), order("o3", "c-left")],
    customers: [{ id: "c-named", salesperson_user_id: "zz-sales-a" }, { id: "c-left", salesperson_user_id: "zz-gone" }],
  });
  const items = await S.loadSoOverdue(db, "2026-12-23", DESK_PEOPLE);
  assert.deepEqual(items.map((i) => i.to), [["zz-sales-a"], ["zz-sales-a", "zz-sales-b"], ["zz-office"]]);
});

test("an overdue case tells whoever opened it, else QA of the same company", async () => {
  const cases = ["k1", "k2", "k3"].map((id) => ({ id, status: "OPEN", createdAt: "2026-01-01T00:00:00Z" }));
  const owners = { k1: "zz-sales-b", k2: "", k3: "zz-gone" };
  // service_cases is read twice (the board, then the owners); one row carries both shapes.
  const db = tableDb({ service_cases: cases.map((c) => ({ ...c, org_id: "hookka", created_by: owners[c.id] })) });
  const items = await S.loadServiceOverdue(db, Date.parse("2026-12-23T00:00:00Z"), DESK_PEOPLE);
  assert.deepEqual(Object.fromEntries(items.map((i) => [i.id, i.to])), { k1: ["zz-sales-b"], k2: ["zz-qa"], k3: ["zz-qa"] });
});
