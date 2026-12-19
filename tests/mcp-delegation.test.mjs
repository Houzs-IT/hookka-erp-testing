// ---------------------------------------------------------------------------
// mcp-delegation.test.mjs — AI Connector PR C: "Away? Let someone approve for
// you" (src/api/lib/mcp-delegation.ts). One test per server-side rule:
// AI tokens never, 30 days max, the delegate's own permission at approve time,
// never payroll / payment vouchers / salary, Stop is immediate, expiry is
// automatic, no chains, both names audited. ZZTEST data only, in memory.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const dl = await import("../src/api/lib/mcp-delegation.ts");
const actions = await import("../src/api/lib/mcp-actions.ts");
const wa = await import("../src/api/lib/mcp-write-actions.ts");
const ch = await import("../src/api/lib/mcp-change.ts");
import { fakeDb } from "./_mcp-fake-db.mjs";

const NOW = Date.parse("2026-12-17T02:00:00Z"); // 10:00 Malaysia
const HOUR = 3600_000;
const OWNER = "zztest-owner";
const DELEGATE = "zztest-delegate";
const OTHER = "zztest-other";

/** fakeDb + the two delegation tables and the single-row read of mcp_pending_actions. */
function db() {
  const base = fakeDb();
  const dels = new Map();
  const decisions = [];
  const live = (d, iso) => !d.stopped_at && d.starts_at <= iso && d.ends_at > iso;
  const prepare = base.prepare.bind(base);
  base.dels = dels;
  base.decisions = decisions;
  base.prepare = (sql) => {
    const q = sql.replace(/\s+/g, " ").trim();
    const mine = /mcp_approval_delegations|mcp_delegated_decisions|FROM mcp_pending_actions WHERE id = \?$|WHERE awaiting_since IS NOT NULL AND awaiting_since >= \? ORDER BY|result_note = \? WHERE id = \? AND user_id <> \?/.test(q);
    if (!mine) return prepare(sql);
    let args = [];
    const st = {
      bind(...a) {
        args = a;
        return st;
      },
      async run() {
        if (q.startsWith("CREATE")) return {};
        if (q.startsWith("INSERT INTO mcp_approval_delegations")) {
          const [id, owner_id, delegate_id, note, starts_at, ends_at, created_at] = args;
          dels.set(id, { id, owner_id, delegate_id, note, starts_at, ends_at, created_at, stopped_at: null, stopped_by: null });
          return {};
        }
        if (q.startsWith("INSERT INTO mcp_delegated_decisions")) {
          const [id, delegation_id, action_id, owner_id, delegate_id, decision, ok, status, title, note, at] = args;
          decisions.push({ id, delegation_id, action_id, owner_id, delegate_id, decision, ok, status, title, note, at });
          return {};
        }
        throw new Error(`unexpected run: ${q}`);
      },
      async first() {
        if (q.includes("FROM mcp_approval_delegations WHERE owner_id = ?")) {
          const [owner, iso] = args;
          return [...dels.values()].filter((d) => d.owner_id === owner && live(d, iso)).sort((a, b) => (a.created_at < b.created_at ? 1 : -1))[0] ?? null;
        }
        if (q.startsWith("UPDATE mcp_approval_delegations SET stopped_at")) {
          const [iso, by, id, owner] = args;
          const d = dels.get(id);
          if (!d || d.owner_id !== owner || d.stopped_at) return null;
          Object.assign(d, { stopped_at: iso, stopped_by: by });
          return { delegate_id: d.delegate_id };
        }
        if (q.startsWith("UPDATE mcp_pending_actions SET cancelled_at = ?, payload_json = '{}', result_note = ?")) {
          const [iso, note, id, notUser, now] = args;
          const r = base.rows.get(id);
          if (!r || r.user_id === notUser || !r.awaiting_since || r.used_at || r.cancelled_at || !(r.expires_at > now)) return null;
          Object.assign(r, { cancelled_at: iso, payload_json: "{}", result_note: note });
          return { user_id: r.user_id, summary: r.summary };
        }
        if (q.startsWith("SELECT user_id, kind, payload_json")) {
          const r = base.rows.get(args[0]);
          return r ? { ...r } : null;
        }
        throw new Error(`unexpected first: ${q}`);
      },
      async all() {
        if (q.includes("FROM mcp_approval_delegations WHERE delegate_id = ?")) {
          const [del, iso] = args;
          return { results: [...dels.values()].filter((d) => d.delegate_id === del && live(d, iso)) };
        }
        if (q.startsWith("SELECT id, user_id, summary, payload_json")) {
          const [since] = args;
          return { results: [...base.rows.values()].filter((r) => r.awaiting_since && r.awaiting_since >= since) };
        }
        if (q.startsWith("SELECT action_id, delegate_id, decision, ok FROM")) {
          const [since] = args;
          return { results: decisions.filter((x) => x.at >= since) };
        }
        if (q.startsWith("SELECT action_id, delegate_id, decision")) {
          const [owner, since] = args;
          return { results: decisions.filter((x) => x.owner_id === owner && x.at >= since) };
        }
        throw new Error(`unexpected all: ${q}`);
      },
    };
    return st;
  };
  return base;
}

let n = 0;
/** A high-risk change of `user` that waits for an Approve in Hookka (what confirm_action leaves behind). */
function waitingChange(d, user, payload, now = NOW) {
  const id = "mcpa_" + String(++n).padStart(24, "0");
  d.rows.set(id, {
    id,
    token_id: "zztest-token",
    user_id: user,
    kind: "change",
    payload_json: JSON.stringify(payload),
    summary: payload.title,
    created_at: new Date(now - 60_000).toISOString(),
    expires_at: new Date(now + HOUR).toISOString(),
    used_at: null,
    cancelled_at: null,
    awaiting_since: new Date(now - 30_000).toISOString(),
  });
  return id;
}

const CASE_CANCEL = { name: "propose_case_update", module: "service-cases", tier: "high", title: "Cancel ZZTEST-SC-1", requests: [{ method: "PUT", path: "/api/service-cases/zztest-sc-1/status", body: { status: "CANCELLED" } }], docs: [] };
const PAYROLL = { name: "propose_change", module: "payroll", tier: "high", title: "ZZTEST payroll run", requests: [{ method: "PUT", path: "/api/payroll", body: { period: "2026-12", status: "APPROVED" } }], docs: [] };
const PV = { name: "approve", module: "accounting", tier: "high", title: "ZZTEST PV", requests: [{ method: "POST", path: "/api/accounting/payment-vouchers/zztest-pv/approval", body: { action: "approve" } }], docs: [] };
const SALARY = { name: "propose_change", module: "workers", tier: "high", title: "ZZTEST salary", requests: [{ method: "POST", path: "/api/workers/zztest-w/salary-history", body: { basicSalarySen: 1 } }], docs: [] };

const people = { [DELEGATE]: { id: DELEGATE, name: "ZZTEST Delegate", active: true }, [OTHER]: { id: OTHER, name: "ZZTEST Other", active: true }, "zztest-gone": { id: "zztest-gone", name: "ZZTEST Gone", active: false } };
function startDeps(d, audits = [], now = NOW) {
  return { db: d, audit: async (e) => audits.push(e), colleague: async (id) => people[id] ?? null, now: () => now };
}
const me = (userId, viaAiToken = false) => ({ userId, viaAiToken });
const lastDay = (offsetDays) => new Date(Date.parse(dl.myToday(NOW) + "T00:00:00Z") + offsetDays * 86_400_000).toISOString().slice(0, 10);

async function delegated(d, owner = OWNER, delegate = DELEGATE, days = 7) {
  const r = await dl.startDelegation(startDeps(d), me(owner), { delegateId: delegate, until: lastDay(days), note: "ZZTEST on leave" });
  assert.equal(r.ok, true, r.error);
  return r.delegation;
}

function decideDeps(d, { can = async () => true, approved = [], audits = [], now = NOW } = {}) {
  return {
    db: d,
    can,
    role: "STAFF",
    audit: async (e) => audits.push(e),
    approveAs: async (ownerId, id) => {
      approved.push({ ownerId, id });
      return { ok: true, status: 200, text: "Done." };
    },
    now: () => now,
  };
}

// ── AI tokens never ─────────────────────────────────────────────────────────

test("AI token: cannot start, stop, list or decide a delegation", async () => {
  const d = db();
  const r = await dl.startDelegation(startDeps(d), me(OWNER, true), { delegateId: DELEGATE, until: lastDay(3) });
  assert.equal(r.ok, false);
  assert.equal(r.status, 403);
  assert.equal(d.dels.size, 0);
  const del = await delegated(d);
  assert.equal((await dl.stopDelegation({ db: d, audit: async () => {}, now: () => NOW }, me(OWNER, true), del.id)).status, 403);
  const id = waitingChange(d, OWNER, CASE_CANCEL);
  assert.deepEqual(await dl.delegatedWaiting({ db: d, can: async () => true, role: "STAFF", nameOf: async () => "x", now: () => NOW }, me(DELEGATE, true)), []);
  const approved = [];
  const o = await dl.decideAsDelegate(decideDeps(d, { approved }), me(DELEGATE, true), id, "approve");
  assert.equal(o.status, 403);
  assert.equal(approved.length, 0);
  assert.equal(d.rows.get(id).used_at, null);
});

test("routes: every delegation handler passes the AI-token flag, and /api/mcp-admin stays out of the catalog", () => {
  const src = readFileSync(new URL("../src/api/routes/mcp-admin.ts", import.meta.url), "utf8");
  const block = src.slice(src.indexOf('"Away? Let someone approve for you"'), src.indexOf("// ── Super Admin"));
  for (const path of ['"/me/delegation"', '"/me/delegation/colleagues"', '"/me/delegation/:id/stop"', '"/me/delegated/:id/:decision{approve|reject}"']) assert.ok(block.includes(path), path);
  assert.equal((block.match(/viaAiToken\(c\)/g) ?? []).length, 7, "GET x2 refuse; everyone / stop-others / start / stop / decide pass the flag to the lib");
  for (const [m, p] of [["POST", "/api/mcp-admin/me/delegation"], ["POST", "/api/mcp-admin/me/delegation/mcpd_1/stop"], ["POST", "/api/mcp-admin/me/delegated/mcpa_1/approve"]]) {
    const hit = ch.matchRoute(m, p);
    assert.ok(!hit || hit.route.tier === "never", `${m} ${p} must never be callable by the AI`);
  }
});

// ── start: who and until ────────────────────────────────────────────────────

test("start: not yourself, an active colleague, today..30 days, one at a time", async () => {
  const d = db();
  const go = (args, who = OWNER) => dl.startDelegation(startDeps(d), me(who), args);
  assert.equal((await go({ delegateId: OWNER, until: lastDay(2) })).status, 400);
  assert.equal((await go({ delegateId: "zztest-gone", until: lastDay(2) })).status, 400);
  assert.equal((await go({ delegateId: "zztest-nobody", until: lastDay(2) })).status, 400);
  assert.match((await go({ delegateId: DELEGATE, until: lastDay(-1) })).error, /past/);
  assert.match((await go({ delegateId: DELEGATE, until: lastDay(31) })).error, /30 days/);
  assert.equal((await go({ delegateId: DELEGATE, until: "next week" })).status, 400);
  const ok = await go({ delegateId: DELEGATE, until: lastDay(30), note: "x".repeat(500) });
  assert.equal(ok.ok, true);
  assert.equal(ok.delegation.note.length, dl.NOTE_MAX);
  // ends at the END of the chosen day, Malaysia time
  assert.equal(ok.delegation.endsAt, new Date(Date.parse(`${lastDay(30)}T00:00:00+08:00`) + 86_400_000).toISOString());
  assert.equal((await go({ delegateId: OTHER, until: lastDay(3) })).status, 409, "stop the current one first");
});

test("start: audited with owner and delegate", async () => {
  const d = db();
  const audits = [];
  const r = await dl.startDelegation(startDeps(d, audits), me(OWNER), { delegateId: DELEGATE, until: lastDay(1) });
  assert.equal(r.ok, true);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].after.ownerId, OWNER);
  assert.equal(audits[0].after.delegateId, DELEGATE);
  assert.equal(audits[0].action, "create");
});

// ── never delegated ─────────────────────────────────────────────────────────

test("never delegated: payroll runs, payment vouchers, salary; a normal ERP change can be", () => {
  assert.match(dl.notDelegableReason(PAYROLL), /payroll/);
  assert.match(dl.notDelegableReason(PV), /payment vouchers/);
  assert.match(dl.notDelegableReason(SALARY), /salary/);
  assert.match(dl.notDelegableReason({ ...CASE_CANCEL, requests: [{ method: "POST", path: "/api/payslips", body: {} }] }), /payroll/);
  assert.match(dl.notDelegableReason({ ...CASE_CANCEL, requests: [{ method: "POST", path: "/api/no-such-route", body: {} }] }), /not a change/, "fails closed");
  assert.match(dl.notDelegableReason({}), /nothing/);
  assert.equal(dl.notDelegableReason(CASE_CANCEL), "");
  // every payroll / payslip / salary route of the catalog is covered
  for (const r of ch.CATALOG.filter((x) => x.tier !== "never" && /payroll|payslip|salary|payment-vouchers/.test(x.path))) {
    assert.notEqual(dl.notDelegableReason({ module: r.module, requests: [{ method: r.method, path: r.path.replace(/:(\w+)(\{[^}]+\})?/g, "zztest1"), body: {} }] }), "", `${r.method} ${r.path}`);
  }
});

test("never delegated: the delegate does not see them and cannot decide them", async () => {
  const d = db();
  await delegated(d);
  const pay = waitingChange(d, OWNER, PAYROLL);
  const pv = waitingChange(d, OWNER, PV);
  const ok = waitingChange(d, OWNER, CASE_CANCEL);
  const seen = await dl.delegatedWaiting({ db: d, can: async () => true, role: "STAFF", nameOf: async () => "ZZTEST Owner", now: () => NOW }, me(DELEGATE));
  assert.deepEqual(seen.map((x) => x.row.id), [ok]);
  assert.equal(seen[0].owner.name, "ZZTEST Owner");
  for (const id of [pay, pv]) {
    for (const what of ["approve", "reject"]) {
      const o = await dl.decideAsDelegate(decideDeps(d), me(DELEGATE), id, what);
      assert.equal(o.status, 403, `${id} ${what}`);
    }
    assert.equal(d.rows.get(id).used_at, null);
    assert.equal(d.rows.get(id).cancelled_at, null);
  }
  assert.equal(await dl.delegatedWaitingCount(d, DELEGATE, NOW), 1);
});

// ── the delegate's own permission, at approve time ──────────────────────────

test("permission: re-checked at approve time; lacking it leaves the change waiting for the owner", async () => {
  const d = db();
  await delegated(d);
  const id = waitingChange(d, OWNER, CASE_CANCEL);
  const approved = [];
  const can = async (r, a) => !(r === "service-cases" && a === "update");
  const seen = await dl.delegatedWaiting({ db: d, can, role: "STAFF", nameOf: async () => "o", now: () => NOW }, me(DELEGATE));
  assert.match(seen[0].blocked, /service-cases:update/);
  const o = await dl.decideAsDelegate(decideDeps(d, { can, approved }), me(DELEGATE), id, "approve");
  assert.equal(o.status, 403);
  assert.match(o.text, /service-cases:update/);
  assert.equal(approved.length, 0, "never claimed");
  assert.equal(d.rows.get(id).used_at, null);
  // the permission granted later (before approve): now it runs
  const o2 = await dl.decideAsDelegate(decideDeps(d, { approved }), me(DELEGATE), id, "approve");
  assert.equal(o2.ok, true);
  assert.deepEqual(approved, [{ ownerId: OWNER, id }]);
});

test("approve end to end: the real in-app Approve claims the owner's row and runs with the DELEGATE's permission check", async () => {
  const d = db();
  await actions.setActionsEnabled(d, true, "zztest-admin");
  for (const k of [ch.moduleSwitchKey("service-cases", false), ch.moduleSwitchKey("service-cases", true)]) d.kv.set(k, JSON.stringify({ enabled: true }));
  // approveInApp runs on the real clock: the delegation starts now
  const real0 = Date.now();
  assert.equal((await dl.startDelegation(startDeps(d, [], real0), me(OWNER), { delegateId: DELEGATE, until: dl.myToday(real0 + 86_400_000) })).ok, true);
  const id = waitingChange(d, OWNER, CASE_CANCEL, Date.now());
  const writes = [];
  const audits = [];
  const real = (delegateCan) => ({
    ...decideDeps(d, { audits, now: Date.now() }),
    can: delegateCan,
    now: () => Date.now(),
    approveAs: (ownerId, aid) =>
      wa.approveInApp(
        { db: d, userId: ownerId, userName: "ZZTEST Delegate", read: async () => ({ status: 200, body: {} }), write: async (_c, req) => (writes.push(req), { status: 200, body: { success: true } }), can: delegateCan, role: "STAFF", auditEntry: async () => {} },
        aid,
      ),
  });
  // valid delegation but the delegate lacks service-cases:update → refused before the claim
  const no = await dl.decideAsDelegate(real(async () => false), me(DELEGATE), id, "approve");
  assert.equal(no.status, 403);
  assert.equal(writes.length, 0);
  assert.equal(d.rows.get(id).used_at, null);
  const yes = await dl.decideAsDelegate(real(async () => true), me(DELEGATE), id, "approve");
  assert.equal(yes.ok, true, yes.text);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].path, "/api/service-cases/zztest-sc-1/status");
  assert.ok(d.rows.get(id).used_at, "the owner's row is used once");
  assert.equal((await dl.decideAsDelegate(real(async () => true), me(DELEGATE), id, "approve")).status, 404, "single use");
  // both names recorded
  assert.equal(d.decisions.length, 1);
  assert.equal(d.decisions[0].owner_id, OWNER);
  assert.equal(d.decisions[0].delegate_id, DELEGATE);
  assert.equal(audits.at(-1).after.decidedFor, OWNER);
  assert.equal(audits.at(-1).after.decidedBy, DELEGATE);
});

test("reject: the delegate rejects the owner's change; both names kept; the owner sees it", async () => {
  const d = db();
  await delegated(d);
  const id = waitingChange(d, OWNER, CASE_CANCEL);
  const audits = [];
  const o = await dl.decideAsDelegate(decideDeps(d, { audits }), me(DELEGATE), id, "reject");
  assert.equal(o.ok, true);
  assert.ok(d.rows.get(id).cancelled_at);
  const mine = await dl.decisionsForOwner(d, OWNER, NOW);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].delegateId, DELEGATE);
  assert.equal(mine[0].decision, "reject");
  assert.equal(audits[0].action, "reject");
  assert.equal(audits[0].after.decidedFor, OWNER);
});

test("not delegated to you / your own change / unknown id", async () => {
  const d = db();
  await delegated(d);
  const id = waitingChange(d, OWNER, CASE_CANCEL);
  assert.equal((await dl.decideAsDelegate(decideDeps(d), me(OTHER), id, "approve")).status, 403);
  assert.equal((await dl.decideAsDelegate(decideDeps(d), me(OWNER), id, "approve")).status, 400);
  assert.equal((await dl.decideAsDelegate(decideDeps(d), me(DELEGATE), "mcpa_" + "f".repeat(24), "approve")).status, 404);
  assert.equal((await dl.decideAsDelegate(decideDeps(d), me(DELEGATE), "../x", "approve")).status, 400);
});

// ── Stop and expiry ─────────────────────────────────────────────────────────

test("stop: only the owner; takes effect at once", async () => {
  const d = db();
  const del = await delegated(d);
  const id = waitingChange(d, OWNER, CASE_CANCEL);
  const audits = [];
  const sd = { db: d, audit: async (e) => audits.push(e), now: () => NOW };
  assert.equal((await dl.stopDelegation(sd, me(DELEGATE), del.id)).status, 404, "the delegate cannot stop (or extend) it");
  assert.equal((await dl.stopDelegation(sd, me(OWNER), del.id)).ok, true);
  assert.equal(audits[0].after.delegation, "stopped");
  assert.equal((await dl.stopDelegation(sd, me(OWNER), del.id)).status, 404);
  assert.deepEqual(await dl.delegatedWaiting({ db: d, can: async () => true, role: "STAFF", nameOf: async () => "", now: () => NOW }, me(DELEGATE)), []);
  const approved = [];
  assert.equal((await dl.decideAsDelegate(decideDeps(d, { approved }), me(DELEGATE), id, "approve")).status, 403);
  assert.equal(approved.length, 0);
  assert.equal(d.dels.get(del.id).stopped_by, OWNER, "kept as history, never deleted");
  // a new one can start after a stop
  assert.equal((await dl.startDelegation(startDeps(d), me(OWNER), { delegateId: OTHER, until: lastDay(1) })).ok, true);
});

test("expiry: ends by itself after the last day", async () => {
  const d = db();
  const del = await delegated(d, OWNER, DELEGATE, 0); // today only
  const later = Date.parse(del.endsAt) + 1;
  const id = waitingChange(d, OWNER, CASE_CANCEL, later);
  assert.equal(await dl.activeDelegationOf(d, OWNER, later), null);
  assert.deepEqual(await dl.delegatedWaiting({ db: d, can: async () => true, role: "STAFF", nameOf: async () => "", now: () => later }, me(DELEGATE)), []);
  assert.equal((await dl.decideAsDelegate(decideDeps(d, { now: later }), me(DELEGATE), id, "approve")).status, 403);
  assert.equal(await dl.delegatedWaitingCount(d, DELEGATE, later), 0);
});

// ── no chains ───────────────────────────────────────────────────────────────

test("no chains: someone away cannot be picked; a delegate's own delegate never sees the first owner's changes", async () => {
  const d = db();
  // OTHER is away and hands over to DELEGATE: OWNER cannot pick OTHER
  await delegated(d, OTHER, DELEGATE);
  const r = await dl.startDelegation(startDeps(d), me(OWNER), { delegateId: OTHER, until: lastDay(2) });
  assert.equal(r.status, 409);
  assert.match(r.error, /away too/);
  // OWNER → DELEGATE, then DELEGATE goes away → OTHER is refused (OTHER is away); use a fresh third person
  const d2 = db();
  await delegated(d2, OWNER, DELEGATE);
  people["zztest-third"] = { id: "zztest-third", name: "ZZTEST Third", active: true };
  await delegated(d2, DELEGATE, "zztest-third");
  const id = waitingChange(d2, OWNER, CASE_CANCEL);
  assert.deepEqual(await dl.delegatedWaiting({ db: d2, can: async () => true, role: "STAFF", nameOf: async () => "", now: () => NOW }, me("zztest-third")), []);
  assert.equal((await dl.decideAsDelegate(decideDeps(d2), me("zztest-third"), id, "approve")).status, 403);
  // DELEGATE still approves for OWNER
  assert.equal((await dl.decideAsDelegate(decideDeps(d2), me(DELEGATE), id, "approve")).ok, true);
});

// ── pure ────────────────────────────────────────────────────────────────────

test("endOfDayMy: Malaysia day; today allowed; 31 days not", () => {
  const today = dl.myToday(NOW);
  const e = dl.endOfDayMy(today, NOW);
  assert.equal(e.ok, true);
  assert.equal(e.endsAt, new Date(Date.parse(`${today}T00:00:00+08:00`) + 86_400_000).toISOString());
  assert.equal(dl.endOfDayMy(lastDay(31), NOW).ok, false);
  assert.equal(dl.endOfDayMy("2026-02-30x", NOW).ok, false);
});

test("UI: Approvals tab has the delegation panel; bulk covers only own rows; a colleague's row is tagged and goes to the delegated route", () => {
  const panel = readFileSync(new URL("../src/pages/settings/AiDelegationPanel.tsx", import.meta.url), "utf8");
  assert.match(panel, /Away\? Let someone approve for you/);
  assert.match(panel, /Approvals go to/);
  assert.match(panel, /Payroll runs and payment vouchers can't be handed over/);
  assert.match(panel, />\s*Stop\s*</);
  const tab = readFileSync(new URL("../src/pages/settings/AiConnectorApprovals.tsx", import.meta.url), "utf8");
  assert.match(tab, /<AiDelegationPanel \/>/);
  assert.match(tab, /ownWaiting: waiting/);
  assert.match(tab, /forOwnerTag\(r\.forOwner\.name\)/);
  const hook = readFileSync(new URL("../src/pages/settings/useAiApprovals.ts", import.meta.url), "utf8");
  assert.match(hook, /\/api\/mcp-admin\/me\/delegated/);
});

// ── what the delegate SEES (review 2026-12-17) ──────────────────────────────

const PO_PRICE_VIEW = {
  id: "mcpa_x",
  module: "purchase-orders",
  title: "Change unit price on PO-ZZTEST-0044 · RM 1,234.50",
  pairs: [
    { doc: "PO-ZZTEST-0044", field: "unit price", before: "RM 10.00", after: "RM 12.00" },
    { doc: "PO-ZZTEST-0044", field: "status", before: "DRAFT", after: "DRAFT" },
  ],
  requests: [{ method: "PUT", path: "/api/purchase-orders/zztest-po", body: { unitPriceSen: 1200, remark: "ZZTEST" } }],
  lines: ["unit price: RM 10.00 → RM 12.00"],
  notes: ["RM 1,234.50 in total"],
  calls: ["PUT /api/purchase-orders/zztest-po"],
};

test("delegate view: without the module, or blocked, no values at all", async () => {
  const noModule = await dl.viewForDelegate(structuredClone(PO_PRICE_VIEW), "", async () => false);
  assert.deepEqual([noModule.pairs, noModule.requests, noModule.lines, noModule.notes], [[], [], [], []]);
  assert.equal(noModule.valuesHidden, true);
  assert.ok(!JSON.stringify(noModule).includes("1,234.50"));
  assert.ok(!JSON.stringify(noModule).includes("1200"));
  const blocked = await dl.viewForDelegate(structuredClone(PO_PRICE_VIEW), "the purchase-orders:update permission", async () => true);
  assert.deepEqual(blocked.pairs, []);
  assert.deepEqual(blocked.requests, []);
  assert.match(blocked.blocked, /purchase-orders:update/);
});

test("delegate view: without price access, prices show as hidden (no access); other values stay", async () => {
  // a purchase-orders reader without price rights: a non-price module key test (module = service-cases) shows the rule
  const can = async (r, a) => (r === "service-cases" && a === "read") || (r === "purchase-orders" && a === "read");
  const SC = { ...structuredClone(PO_PRICE_VIEW), module: "service-cases" };
  const v = await dl.viewForDelegate(SC, "", can);
  assert.equal(v.pairs[0].before, dl.HIDDEN_VALUE);
  assert.equal(v.pairs[0].after, dl.HIDDEN_VALUE);
  assert.equal(v.pairs[1].after, "DRAFT");
  assert.equal(v.requests[0].body.unitPriceSen, dl.HIDDEN_VALUE);
  assert.equal(v.requests[0].body.remark, "ZZTEST");
  assert.deepEqual(v.lines, []);
  assert.deepEqual(v.notes, []);
  assert.ok(!v.title.includes("1,234.50"));
  // with price access the values stay
  const full = await dl.viewForDelegate({ ...structuredClone(PO_PRICE_VIEW), module: "service-cases" }, "", async () => true);
  assert.equal(full.pairs[0].after, "RM 12.00");
  assert.equal(full.requests[0].body.unitPriceSen, 1200);
});

test("route: delegated rows go through viewForDelegate with the delegate's own permission check", () => {
  const src = readFileSync(new URL("../src/api/routes/mcp-admin.ts", import.meta.url), "utf8");
  assert.match(src, /viewForDelegate\(approvalView\(d\.row, now\), d\.blocked, \(r, a\) => hasPermission\(c, r, a\)\)/);
});

// ── Super Admin "Everyone" view ─────────────────────────────────────────────

const ov = await import("../src/api/lib/mcp-approval-oversight.ts");
const SA = { userId: "zztest-sa", role: "SUPER_ADMIN", viaAiToken: false };

test("everyone: Super Admin only; AI token refused; shows person, state and who decided (incl. stand-in)", async () => {
  const d = db();
  await delegated(d);
  const a = waitingChange(d, OWNER, CASE_CANCEL);
  const b = waitingChange(d, OTHER, { ...CASE_CANCEL, title: "Cancel ZZTEST-SC-2" });
  await dl.decideAsDelegate(decideDeps(d), me(DELEGATE), a, "reject");
  const deps = { db: d, nameOf: async (id) => `name:${id}`, now: () => NOW };
  assert.equal((await ov.everyoneApprovals(deps, { userId: OWNER, role: "STAFF", viaAiToken: false })).status, 403);
  assert.equal((await ov.everyoneApprovals(deps, { ...SA, viaAiToken: true })).status, 403);
  const r = await ov.everyoneApprovals(deps, SA);
  assert.equal(r.ok, true);
  const byId = Object.fromEntries(r.rows.map((x) => [x.id, x]));
  assert.equal(byId[a].state, "rejected");
  assert.equal(byId[a].decidedBy, `name:${DELEGATE}`);
  assert.equal(byId[a].decidedAs, "stand-in");
  assert.equal(byId[b].state, "waiting");
  assert.equal(byId[b].ownerName, `name:${OTHER}`);
});

test("stop: Super Admin stops someone else's waiting change — audited with both, owner notified; not their own; AI token / staff refused", async () => {
  const d = db();
  const id = waitingChange(d, OWNER, CASE_CANCEL);
  const audits = [];
  const notes = [];
  const deps = { db: d, audit: async (e) => audits.push(e), notify: async (...x) => notes.push(x), now: () => NOW };
  assert.equal((await ov.stopOthers(deps, { userId: OTHER, role: "STAFF", viaAiToken: false }, id)).status, 403);
  assert.equal((await ov.stopOthers(deps, { ...SA, viaAiToken: true }, id)).status, 403);
  assert.equal(d.rows.get(id).cancelled_at, null);
  const ok = await ov.stopOthers(deps, SA, id);
  assert.equal(ok.ok, true);
  assert.ok(d.rows.get(id).cancelled_at);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].after.ownerId, OWNER);
  assert.equal(audits[0].after.stoppedBy, SA.userId);
  assert.equal(notes.length, 1);
  assert.equal(notes[0][0], OWNER);
  assert.equal((await ov.stopOthers(deps, SA, id)).status, 404, "only while waiting");
  const own = waitingChange(d, SA.userId, CASE_CANCEL);
  assert.equal((await ov.stopOthers(deps, SA, own)).status, 404, "own changes are rejected in Mine");
  const r = await ov.everyoneApprovals({ db: d, nameOf: async (x) => x, now: () => NOW }, SA);
  const row = r.rows.find((x) => x.id === id);
  assert.equal(row.decidedAs, "super-admin");
});

test("Super Admin can never approve another person's change", async () => {
  const d = db();
  await actions.setActionsEnabled(d, true, "zztest-admin");
  const id = waitingChange(d, OWNER, CASE_CANCEL, Date.now());
  const writes = [];
  // the in-app Approve claims only the caller's own rows
  const o = await wa.approveInApp({ db: d, userId: SA.userId, userName: "SA", read: async () => ({ status: 200, body: {} }), write: async (_c, q) => (writes.push(q), { status: 200, body: {} }), can: async () => true, role: "SUPER_ADMIN" }, id);
  assert.equal(o.ok, false);
  assert.equal(o.status, 404);
  // and the delegated route needs an active delegation
  const o2 = await dl.decideAsDelegate({ ...decideDeps(d, { now: Date.now() }), role: "SUPER_ADMIN" }, me(SA.userId), id, "approve");
  assert.equal(o2.status, 403);
  assert.equal(writes.length, 0);
  assert.equal(d.rows.get(id).used_at, null);
});

test("UI: Everyone toggle for Super Admin, banner, Stop, and no bulk buttons there", () => {
  const tab = readFileSync(new URL("../src/pages/settings/AiConnectorApprovals.tsx", import.meta.url), "utf8");
  assert.match(tab, /Super Admin view: every person&apos;s AI changes/);
  assert.match(tab, /\["all", "Everyone", /);
  assert.match(tab, /\{admin && \(/);
  assert.match(tab, /!everyone && modWaiting\.length > 1/);
  const src = readFileSync(new URL("../src/api/routes/mcp-admin.ts", import.meta.url), "utf8");
  assert.match(src, /"\/me\/approvals\/everyone"/);
  assert.match(src, /"\/me\/approvals\/:id\/stop"/);
});

test("never shown: bank account, IC and passport numbers never reach the delegate or the Everyone view", async () => {
  const view = {
    module: "workers",
    title: "Update ZZTEST worker",
    pairs: [
      { doc: "ZZTEST-W1", field: "bank account no", before: "ZZTEST-1111", after: "ZZTEST-2222" },
      { doc: "ZZTEST-W1", field: "icNumber", before: "ZZTEST-IC-1", after: "ZZTEST-IC-2" },
      { doc: "ZZTEST-W1", field: "passport", before: "ZZTEST-P1", after: "ZZTEST-P2" },
      { doc: "ZZTEST-W1", field: "department", before: "SEW", after: "CUT" },
    ],
    requests: [{ method: "PUT", path: "/api/workers/zztest-w1", body: { bankAccountNo: "ZZTEST-2222", icNumber: "ZZTEST-IC-2", nested: { passportNo: "ZZTEST-P2" }, department: "CUT" } }],
  };
  const v = await dl.viewForDelegate(structuredClone(view), "", async () => true);
  const out = JSON.stringify(v);
  for (const secret of ["ZZTEST-1111", "ZZTEST-2222", "ZZTEST-IC", "ZZTEST-P1", "ZZTEST-P2"]) assert.ok(!out.includes(secret), secret);
  assert.deepEqual(v.pairs.map((p) => p.field), ["department"]);
  assert.equal(v.requests[0].body.department, "CUT");

  // Everyone view: the same rule over the stored before-read
  const d = db();
  const payload = {
    ...CASE_CANCEL,
    docs: [
      {
        resource: "workers",
        id: "zztest-w1",
        number: "ZZTEST-W1",
        readPath: "",
        fields: [
          { label: "bankAccountNo", get: "bankAccountNo", intended: "ZZTEST-2222", before: "ZZTEST-1111" },
          { label: "department", get: "department", intended: "CUT", before: "SEW" },
        ],
      },
    ],
  };
  waitingChange(d, OWNER, payload);
  const r = await ov.everyoneApprovals({ db: d, nameOf: async (x) => x, now: () => NOW }, SA);
  const all = JSON.stringify(r.rows);
  assert.ok(!all.includes("ZZTEST-1111") && !all.includes("ZZTEST-2222"));
  assert.ok(r.rows[0].pairs.some((p) => p.field === "department"));
});
