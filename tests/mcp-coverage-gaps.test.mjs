// ---------------------------------------------------------------------------
// mcp-coverage-gaps.test.mjs — owner brief 2026-12-16 "close the MCP coverage
// gaps": the routes that were blocked (no body schema, no before-reader) or
// missing (no read path, no file export) now go through the same confirm-first
// framework. For each kind of new entry:
//
//   body        the body schema refuses a wrong key, a wrong type, a value
//               outside the list (a lifecycle "delete"), a status that deletes
//   permission  refused without the route's permission
//   company     a record the person cannot see in their list (another
//               company's) is refused at propose; the route's own refusal at
//               confirm is passed on, nothing else written
//   propose     writes nothing
//   confirm     exactly one write, through the app's own route
//   reads       the new readable modules, the blocked ones each with a reason
//   files       get_file for a meeting / outbox / IT ticket file: the record
//               is read first and the file must be on it
// ZZTEST data only.
// ---------------------------------------------------------------------------
import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { fakeDb } from "./_mcp-fake-db.mjs";

const ch = await import("../src/api/lib/mcp-change.ts");
const wa = await import("../src/api/lib/mcp-write-actions.ts");
const actions = await import("../src/api/lib/mcp-actions.ts");
const access = await import("../src/api/lib/mcp-access.ts");
const rf = await import("../src/api/lib/mcp-route-files.ts");
const schema = await import("../src/api/lib/mcp-body-schema.ts");

async function attempt(args, reads = {}, { can = async () => true, writeReply } = {}) {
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
    userId: "u1",
    userName: "ZZTEST User",
    role: "SUPER_ADMIN",
    now: () => Date.parse("2026-12-16T02:00:00Z"),
    can,
    read: async (p0, q) => {
      const p = q ? `${p0}?${new URLSearchParams(q)}` : p0;
      return reads[p] !== undefined ? { status: 200, body: { success: true, data: typeof reads[p] === "function" ? reads[p]() : reads[p] } } : { status: 404, body: {} };
    },
    write: async (_id, req) => {
      writes.push(req);
      return writeReply ?? { status: 200, body: { success: true } };
    },
    auditEntry: async () => {},
  };
  const p = await wa.proposeChange(deps, "propose_change", args);
  return { p, writes, deps, db };
}

/** confirm as the person; a high-tier change then runs on the in-app Approve. */
async function confirm(a) {
  const o = await wa.confirmPending(a.deps, a.p.confirmationId);
  if (o.status !== 202) return o;
  const { tokenId: _t, ...inApp } = a.deps;
  return wa.approveInApp(inApp, a.p.confirmationId);
}

const CATALOG = JSON.parse(readFileSync("src/api/lib/mcp-write-catalog.json", "utf8")).routes;
const OVERRIDES = JSON.parse(readFileSync("src/api/lib/mcp-write-overrides.json", "utf8")).routes;
const by = (m, p) => CATALOG.find((r) => r.method === m && r.path === p);

// ── the schema itself ───────────────────────────────────────────────────────

// Same rule as scripts/gen-mcp-write-catalog.mjs (#1781).
const BANK_KEY = /(^bank|bank(acc|account|name|details|no|code)|^iban$|^swift|accountno$|account_no$|accountnumber$|account_number$)/i;
const COMPANY_ACCOUNT_KEYS = { "POST /api/payments": "bankAccount", "POST /api/accounting/other-party-payments": "bankAccount", "POST /api/cash-flow": "bankAccountId" };

test("schema: every override body is copied into the catalog as the only keys, with its types", () => {
  let n = 0;
  for (const [k, o] of Object.entries(OVERRIDES)) {
    if (!o.body) continue;
    n++;
    const [m, p] = k.split(" ");
    const r = by(m, p);
    assert.ok(r, k);
    // #1781: a bank-account key never reaches the AI, except the company's own account on a payment (generator BANK_KEY filter).
    assert.deepEqual(r.bodyKeys, Object.keys(o.body).filter((x) => !(BANK_KEY.test(x) && !/Sen$/.test(x)) || COMPANY_ACCOUNT_KEYS[k] === x).sort(), k);
    assert.deepEqual(r.bodyTypes, Object.fromEntries(Object.entries(o.body).filter(([x]) => !(BANK_KEY.test(x) && !/Sen$/.test(x)) || COMPANY_ACCOUNT_KEYS[k] === x)), k);
  }
  assert.ok(n >= 70, `only ${n} routes carry a body schema`);
});

test("no route lists a bank key to the AI — bodyKeys or bodyTypes — except the company's own account on the 3 payment routes", () => {
  const seen = [];
  for (const r of CATALOG) {
    for (const k of [...(r.bodyKeys ?? []), ...Object.keys(r.bodyTypes ?? {})]) {
      if (BANK_KEY.test(k) && !/Sen$/.test(k)) seen.push(`${r.method} ${r.path} ${k}`);
    }
  }
  const allowed = new Set(Object.entries(COMPANY_ACCOUNT_KEYS).map(([route, k]) => `${route} ${k}`));
  assert.deepEqual(seen.filter((x) => !allowed.has(x)), []);
  assert.equal(by("POST", "/api/payments/:id/restate").bodyTypes.bankAccount, undefined);
  assert.equal(by("POST", "/api/payments/:id/restate").bodyKeys.includes("bankAccount"), false);
});

test("schema: types, dates, months and lists of values", () => {
  const t = { a: "string", n: "number", i: "integer", b: "boolean", d: "ymd", m: "ym", l: "string[]", o: "object", e: ["void", "unvoid"] };
  assert.equal(schema.bodyTypeError(t, { a: "x", n: 1.5, i: 2, b: true, d: "2026-12-16", m: "2026-12", l: ["x"], o: {}, e: "void" }), null);
  for (const bad of [{ a: 1 }, { n: "1" }, { i: 1.5 }, { b: "true" }, { d: "16/12/2026" }, { d: "2026-13-45" }, { m: "2026-12-16" }, { l: [1] }, { o: [] }, { e: "delete" }]) {
    assert.ok(schema.bodyTypeError(t, bad), JSON.stringify(bad));
  }
});

// ── body validation through propose_change ──────────────────────────────────

test("body: a wrong key, a wrong type and a bad date are refused before anything is stored", async () => {
  const path = "/api/payroll-hour-deductions";
  for (const [body, re] of [
    [{ workerId: "zz-w1", date: "2026-12-16", hours: "3" }, /must be a number/],
    [{ workerId: "zz-w1", date: "16-12-2026", hours: 3 }, /YYYY-MM-DD/],
    [{ workerId: "zz-w1", date: "2026-12-16", hours: 3, approvedBy: "zz" }, /"Approved by" is set by Hookka/],
  ]) {
    const a = await attempt({ method: "POST", path, body });
    assert.equal(a.p.ok, false, JSON.stringify(body));
    assert.match(a.p.text, re);
    assert.equal(a.writes.length, 0);
    assert.equal(a.db.pending?.size ?? 0, 0);
  }
});

test("body: a lifecycle call may void or unvoid, never delete (the same route would)", async () => {
  const reads = { "/api/accounting/payment-vouchers": [{ id: "zz-pv-1", pvNo: "PV-ZZ-1", lifecycleState: "ACTIVE" }] };
  for (const action of ["delete", "DELETE", "remove"]) {
    const a = await attempt({ method: "POST", path: "/api/accounting/payment-vouchers/zz-pv-1/lifecycle", body: { action } }, reads);
    assert.equal(a.p.ok, false, action);
    assert.equal(a.writes.length, 0);
  }
  const ok = await attempt({ method: "POST", path: "/api/accounting/payment-vouchers/zz-pv-1/lifecycle", body: { action: "void" } }, reads);
  assert.equal(ok.p.ok, true, ok.p.text);
  assert.equal(ok.p.tier, "high");
  assert.equal(ok.writes.length, 0, "propose writes nothing");
});

test("body: a status that deletes or hides the record is refused on any route", async () => {
  const reads = { "/api/consignment-notes": [{ id: "zz-cn-1", status: "SENT" }] };
  for (const status of ["DELETED", "archived", "hidden"]) {
    const a = await attempt({ method: "PUT", path: "/api/consignment-notes/zz-cn-1", body: { status } }, reads);
    assert.equal(a.p.ok, false, status);
    assert.match(a.p.text, /never deletes/);
  }
  const ok = await attempt({ method: "PUT", path: "/api/consignment-notes/zz-cn-1", body: { status: "DISPATCHED", notes: "ZZTEST" } }, reads);
  assert.equal(ok.p.ok, true, ok.p.text);
  // No line list and no timestamp-clearing flag on this route.
  const lines = await attempt({ method: "PUT", path: "/api/consignment-notes/zz-cn-1", body: { items: [] } }, reads);
  assert.equal(lines.p.ok, false);
});

test("body: a subject key (KPI rating's userId) is allowed on that route only; actor keys stay refused", async () => {
  // the rating is read first (its score before the change)
  const ok = await attempt({ method: "PUT", path: "/api/kpi/rating/zz-kpi", body: { userId: "zz-u9", score: 4, period: "2026-12" } }, { "/api/kpi/rating/zz-kpi?userId=zz-u9&period=2026-12": { userId: "zz-u9", period: "2026-12", score: 3, note: null } });
  assert.equal(ok.p.ok, true, ok.p.text);
  const actor = await attempt({ method: "PUT", path: "/api/kpi/rating/zz-kpi", body: { userId: "zz-u9", score: 4, createdBy: "zz-u1" } });
  assert.equal(actor.p.ok, false);
  const elsewhere = await attempt({ method: "POST", path: "/api/forecasts", body: { productName: "ZZTEST", userId: "zz-u9" } });
  assert.equal(elsewhere.p.ok, false);
});

// ── permission ──────────────────────────────────────────────────────────────

test("permission: refused without the route's permission, nothing written", async () => {
  for (const [method, path, body] of [
    ["POST", "/api/forecasts", { productName: "ZZTEST", period: "2026-12", forecastQty: 1 }],
    ["POST", "/api/payroll-hour-deductions", { workerId: "zz-w1", date: "2026-12-16", hours: 1 }],
    ["POST", "/api/employee-advances", { workerId: "zz-w1", date: "2026-12-16", amountSen: 1000 }],
  ]) {
    const a = await attempt({ method, path, body }, {}, { can: async () => false });
    assert.equal(a.p.ok, false, path);
    assert.match(a.p.text, /permission/i, path);
    assert.equal(a.writes.length, 0);
  }
});

// ── company scope ───────────────────────────────────────────────────────────

test("company: a record that is not on the person's own list (another company's) is refused at propose", async () => {
  const mine = { "/api/accounting/fund-transfers": [{ no: "FT-ZZ-1", lifecycleState: "ACTIVE" }] };
  const other = await attempt({ method: "POST", path: "/api/accounting/fund-transfers/FT-OTHER-9/lifecycle", body: { action: "void" } }, mine);
  assert.equal(other.p.ok, false);
  assert.match(other.p.text, /This record was not found, or you may not open it/);
  assert.equal(other.writes.length, 0);
  const desc = await attempt({ method: "PUT", path: "/api/accounting/fund-transfers/FT-OTHER-9/description", body: { reference: "ZZTEST" } }, mine);
  assert.equal(desc.p.ok, false);
});

test("company: the route's own refusal at confirm is passed on (the ERP checks the company again)", async () => {
  const a = await attempt({ method: "POST", path: "/api/forecasts", body: { productName: "ZZTEST", period: "2026-12", forecastQty: 1 } }, {}, { writeReply: { status: 404, body: { success: false, error: "Not found" } } });
  assert.equal(a.p.ok, true, a.p.text);
  const o = await confirm(a);
  assert.equal(o.ok, false);
  assert.match(o.text, /Not done/);
  assert.equal(a.writes.length, 1, "one call, refused by the route itself");
});

// ── propose / confirm ───────────────────────────────────────────────────────

test("confirm: one write through the app's own route, exactly the body proposed (normal and high tier)", async () => {
  const cases = [
    { method: "POST", path: "/api/forecasts", body: { productName: "ZZTEST", period: "2026-12", forecastQty: 1 } },
    { method: "POST", path: "/api/payroll-hour-deductions", body: { workerId: "zz-w1", date: "2026-12-16", hours: 1.5, note: "ZZTEST" } },
    { method: "POST", path: "/api/accounting/payment-vouchers/zz-pv-1/lifecycle", body: { action: "void" }, reads: { "/api/accounting/payment-vouchers": [{ id: "zz-pv-1" }] } },
    { method: "POST", path: "/api/organisations", body: { code: "ZZ", name: "ZZTEST Sdn Bhd", isDefault: false } },
  ];
  for (const c of cases) {
    const a = await attempt({ method: c.method, path: c.path, body: c.body }, c.reads ?? {});
    assert.equal(a.p.ok, true, `${c.path}: ${a.p.text}`);
    assert.equal(a.writes.length, 0, `${c.path}: propose writes nothing`);
    const o = await confirm(a);
    assert.equal(o.ok, true, `${c.path}: ${o.text}`);
    assert.deepEqual(a.writes, [{ method: c.method, path: c.path, body: c.body }], c.path);
  }
});

test("tiers: money, payroll, company details and outside sends are high; the excluded ones never with a reason", () => {
  for (const [m, p] of [
    ["POST", "/api/accounting/official-receipts/:id/restate"],
    ["POST", "/api/supplier-payments/:paymentNo/restate"],
    ["POST", "/api/organisations"],
    ["PATCH", "/api/organisations/:id"],
    ["POST", "/api/meetings/links"],
    ["POST", "/api/announcements"],
    ["POST", "/api/worker-penalties/:id/revoke"],
    ["POST", "/api/payslips"],
    ["POST", "/api/working-hour-entries"],
    ["PUT", "/api/product-costing/fabric-tiers"],
  ]) assert.equal(by(m, p).tier, "high", `${m} ${p}`);
  for (const [m, p, re] of [
    ["PUT", "/api/datagrid-layouts", /screen layout/],
    ["PUT", "/api/reports/settings", /report emails/],
    ["POST", "/api/products/bulk-import", /mass import/],
    ["PUT", "/api/bom-master-templates", /replaces the master template list/],
    ["PATCH", "/api/meetings/rooms/:id", /closure/],
    ["POST", "/api/presence", /typing-presence/],
    ["POST", "/api/agents/gate", /agent console control/],
    ["POST", "/api/admin/fix-ready-to-ship", /repair script/],
    ["POST", "/api/production-orders/bulk-patch", /connector's checks would not see each job-card body/],
    ["POST", "/api/delivery-orders/bulk-status", /connector's checks would not see each delivery order/],
    ["POST", "/api/delivery-orders/:id/notify-customer", /outside the company/],
    ["POST", "/api/delivery-orders/:id/resend-notice", /outside the company/],
    ["POST", "/api/consignment-notes/:id/notify-customer", /outside the company/],
    ["POST", "/api/agents/run-now", /outside AI service/],
    ["PUT", "/api/credit-notes/:id/edit", /no id or code/],
  ]) {
    assert.equal(by(m, p).tier, "never", `${m} ${p}`);
    assert.match(by(m, p).reason, re, `${m} ${p}`);
  }
});

test("revoke: un-approving a worker penalty keeps the record (high); every other revoke stays a delete", () => {
  assert.equal(ch.isDeleteRoute("POST", "/api/worker-penalties/:id/revoke"), false);
  assert.equal(ch.isDeleteRoute("POST", "/api/worker-penalties/zz-p1/revoke"), false);
  assert.equal(ch.isDeleteRoute("POST", "/api/worker-penalties/zz-p1/revoke-all"), true);
  assert.equal(ch.isDeleteRoute("POST", "/api/users/:id/revoke"), true);
  assert.equal(ch.isDeleteRoute("POST", "/api/x/:id/revoke"), true);
  const src = readFileSync("src/api/routes/worker-penalties.ts", "utf8");
  const at = src.indexOf('app.post("/:id/revoke"');
  const handler = src.slice(at, src.indexOf("\napp.", at + 10));
  assert.doesNotMatch(handler, /DELETE FROM/i, "the handler only updates");
  const gen = readFileSync("scripts/gen-mcp-write-catalog.mjs", "utf8");
  assert.match(gen, /worker-penalties/, "the generator holds the same exception");
});

test("official receipt restate: every line there now must still be sent", async () => {
  const reads = { "/api/accounting/official-receipts": [{ id: "zz-or-1", lines: [{ accountCode: "4000-00", amountSen: 1000 }, { accountCode: "4100-00", amountSen: 500 }] }] };
  const drop = await attempt({ method: "POST", path: "/api/accounting/official-receipts/zz-or-1/restate", body: { date: "2026-12-16", lines: [{ accountCode: "4000-00", amountSen: 1500 }] } }, reads);
  assert.equal(drop.p.ok, false);
  assert.match(drop.p.text, /drop/);
  const keep = await attempt({ method: "POST", path: "/api/accounting/official-receipts/zz-or-1/restate", body: { date: "2026-12-16", lines: [{ accountCode: "4000-00", amountSen: 1000 }, { accountCode: "4100-00", amountSen: 600 }] } }, reads);
  assert.equal(keep.p.ok, true, keep.p.text);
  assert.equal(keep.p.tier, "high");
});

test("payment restate: allocations must be sent, and every invoice allocated now must still be there", async () => {
  const pay = { id: "zz-pay-1", amountSen: 100000, allocations: [{ invoiceId: "zz-inv-1", amount: 60000 }, { invoiceId: "zz-inv-2", amount: 40000 }] };
  const reads = { "/api/payments": [pay], "/api/payments/zz-pay-1": pay };
  const path = "/api/payments/zz-pay-1/restate";
  const none = await attempt({ method: "POST", path, body: { amountSen: 100000 } }, reads);
  assert.equal(none.p.ok, false, "no allocations = every invoice allocation removed");
  assert.match(none.p.text, /"Allocations" must be sent/);
  assert.equal(none.writes.length, 0);
  const drop = await attempt({ method: "POST", path, body: { amountSen: 100000, allocations: [{ invoiceId: "zz-inv-1", amount: 100000 }] } }, reads);
  assert.equal(drop.p.ok, false);
  assert.match(drop.p.text, /drop ID ending zzinv2/);
  const zero = await attempt({ method: "POST", path, body: { amountSen: 60000, allocations: [{ invoiceId: "zz-inv-1", amount: 60000 }, { invoiceId: "zz-inv-2", amount: 0 }] } }, reads);
  assert.equal(zero.p.ok, false, "an allocation sent with 0 is skipped by the route = dropped");
  const other = await attempt({ method: "POST", path: "/api/payments/zz-pay-x/restate", body: { allocations: [] } }, reads);
  assert.equal(other.p.ok, false, "a receipt not on the person's own list (another company's) is refused");
  const body = { amountSen: 110000, allocations: [{ invoiceId: "zz-inv-1", amount: 70000 }, { invoiceId: "zz-inv-2", amount: 40000 }] };
  const keep = await attempt({ method: "POST", path, body }, reads);
  assert.equal(keep.p.ok, true, keep.p.text);
  assert.equal(keep.p.tier, "high");
  assert.equal(keep.writes.length, 0, "propose writes nothing");
  const o = await confirm(keep);
  assert.equal(o.ok, true, o.text);
  assert.deepEqual(keep.writes, [{ method: "POST", path, body }]);
});

test("meeting links: staff-only links may be proposed; a public link (\"anyone\" or no audience) is refused", async () => {
  const base = { name: "ZZTEST link", rooms: [1], length: 30, from: 9, to: 17 };
  for (const body of [{ ...base, audience: "anyone" }, base]) {
    const a = await attempt({ method: "POST", path: "/api/meetings/links", body });
    assert.equal(a.p.ok, false, JSON.stringify(body));
    assert.equal(a.writes.length, 0);
  }
  const ok = await attempt({ method: "POST", path: "/api/meetings/links", body: { ...base, audience: "staff" } });
  assert.equal(ok.p.ok, true, ok.p.text);
  assert.equal(ok.p.tier, "high");
});

test("meeting link on / off: a staff link may be changed; a public (\"anyone\") link is refused at propose and again at confirm", async () => {
  const page = (audience) => ({ links: [{ id: 7, name: "ZZTEST link", audience, active: false }], nextCursor: null });
  const reads = (audience) => ({ "/api/meetings/links?cursor=8": () => page(audience) });
  const raw = (map) => async (p0, q) => {
    const p = q ? `${p0}?${new URLSearchParams(q)}` : p0;
    return map[p] ? { status: 200, body: map[p]() } : { status: 404, body: {} };
  };
  const path = "/api/meetings/links/7";
  const pub = await attempt({ method: "PATCH", path, body: { active: true } });
  pub.deps.read = raw(reads("anyone"));
  const p1 = await wa.proposeChange(pub.deps, "propose_change", { method: "PATCH", path, body: { active: true } });
  assert.equal(p1.ok, false);
  assert.match(p1.text, /outside the company/);
  assert.equal(pub.writes.length, 0);
  // An allow-list: no audience on the row, another spelling or an unknown value is refused too.
  for (const row of [{ id: 7, name: "ZZTEST link", active: false }, { ...page("ANYONE").links[0] }, { ...page("Staff").links[0] }, { ...page("guests").links[0] }, { ...page(null).links[0] }]) {
    const odd = await attempt({ method: "PATCH", path, body: { active: true } });
    odd.deps.read = raw({ "/api/meetings/links?cursor=8": () => ({ links: [row], nextCursor: null }) });
    const r = await wa.proposeChange(odd.deps, "propose_change", { method: "PATCH", path, body: { active: true } });
    assert.equal(r.ok, false, JSON.stringify(row));
    assert.match(r.text, /not "staff"/, JSON.stringify(row));
    assert.equal(odd.writes.length, 0);
  }
  const missing = await attempt({ method: "PATCH", path: "/api/meetings/links/9", body: { active: true } });
  missing.deps.read = raw({ "/api/meetings/links?cursor=10": () => page("staff") });
  const p9 = await wa.proposeChange(missing.deps, "propose_change", { method: "PATCH", path: "/api/meetings/links/9", body: { active: true } });
  assert.equal(p9.ok, false, "a link not on the person's list is refused");
  assert.match(p9.text, /This record was not found, or you may not open it/);
  const staff = await attempt({ method: "PATCH", path, body: { active: true } });
  let audience = "staff";
  staff.deps.read = raw({ "/api/meetings/links?cursor=8": () => page(audience) });
  staff.p = await wa.proposeChange(staff.deps, "propose_change", { method: "PATCH", path, body: { active: true } });
  assert.equal(staff.p.ok, true, staff.p.text);
  assert.equal(staff.writes.length, 0, "propose writes nothing");
  audience = undefined;
  const late = await confirm(staff);
  assert.equal(late.ok, false, "made public after the proposal: refused at confirm");
  assert.match(late.text, /outside the company/);
  assert.equal(staff.writes.length, 0);
  const again = await attempt({ method: "PATCH", path, body: { active: true } });
  again.deps.read = raw(reads("staff"));
  again.p = await wa.proposeChange(again.deps, "propose_change", { method: "PATCH", path, body: { active: true } });
  const o = await confirm(again);
  assert.equal(o.ok, true, o.text);
  assert.deepEqual(again.writes, [{ method: "PATCH", path, body: { active: true } }]);
});

test("outside sends, run-now and the credit-note edit are refused at propose, nothing written", async () => {
  for (const [method, path] of [["POST", "/api/delivery-orders/zz-do-1/notify-customer"], ["POST", "/api/delivery-orders/zz-do-1/resend-notice"], ["POST", "/api/consignment-notes/zz-cn-1/notify-customer"], ["POST", "/api/agents/run-now"], ["PUT", "/api/credit-notes/zz-cn-1/edit"]]) {
    const a = await attempt({ method, path, body: {} });
    assert.equal(a.p.ok, false, path);
    assert.equal(a.writes.length, 0, path);
  }
});

// ── reads ───────────────────────────────────────────────────────────────────

test("reads: the new modules open behind a read permission; every blocked prefix has a reason", () => {
  for (const [p, r] of [
    ["/api/agents/status", "agent-console"],
    ["/api/cnc-cut-list/layouts", "production-orders"],
    ["/api/delivery-agent/proposals", "delivery-orders"],
    ["/api/mail-center/outbox", "mail-center"],
    ["/api/party-aliases/list", "customers"],
    ["/api/rd-team-members", "rd-projects"],
    ["/api/scan-queue/pending", "purchase-orders"],
    ["/api/maintenance-config/history", "products"],
    ["/api/it-support/tickets", "announcements"],
  ]) {
    const d = access.classifyPath(p);
    assert.equal(d.ok, true, p);
    assert.ok(d.resources.includes(r), p);
  }
  for (const p of ["/api/users", "/api/users/invites", "/api/user-permissions", "/api/kv-config/x", "/api/admin/health/errors", "/api/audit-events", "/api/files/x/stream", "/api/datagrid-layouts", "/api/worker/today", "/api/assistant/conversations"]) {
    assert.equal(access.classifyPath(p).ok, false, p);
  }
  for (const b of access.MCP_BLOCKED_PREFIXES) assert.ok(access.MCP_BLOCKED_REASONS[b]?.length > 10, b);
});

// ── files behind a module's own route ───────────────────────────────────────

test("files: the id names the record; a file not on that record's list is never served", () => {
  const meeting = { meeting: { id: 7 }, files: [{ id: 11, file_name: "zztest.pdf", size_bytes: 2048, mime_type: "application/pdf" }] };
  assert.deepEqual(rf.parseRouteFileId("meeting:7:r11"), { kind: "meeting", recordId: "7", key: "11" });
  assert.equal(rf.parseRouteFileId("meeting:../x:r11"), null);
  assert.equal(rf.parseRouteFileId("unknown:7:r11"), null);
  assert.equal(rf.findRouteFile("meeting", meeting, "11").name, "zztest.pdf");
  assert.equal(rf.findRouteFile("meeting", meeting, "12"), null, "another meeting's file");
  assert.equal(rf.ROUTE_FILES.meeting.download("7", "11"), "/api/meetings/meetings/7/files/11");
  assert.deepEqual(rf.routeFileKindFor("/api/meetings/meetings/7"), { kind: "meeting", recordId: "7" });
  assert.equal(rf.routeFileKindFor("/api/meetings/meetings/7/files/11"), null);
  const outbox = { success: true, data: { id: "zz-ob-1", attachmentNames: ["ZZTEST.pdf"] } };
  assert.equal(rf.findRouteFile("mail_outbox", outbox, "0").name, "ZZTEST.pdf");
  assert.equal(rf.findRouteFile("mail_outbox", outbox, "1"), null);
  const ticket = { ticket: { code: "ZZ-1" }, events: [{ id: 1, attachments: [{ id: 5, filename: "zz.png", mime: "image/png", size: 10 }] }] };
  assert.deepEqual(rf.routeFileList("it_ticket", "ZZ-1", ticket).map((f) => f.fileId), ["it_ticket:ZZ-1:r5"]);
  // Every record path is a readable module, so the record read runs the module gate first.
  for (const [k, s] of Object.entries(rf.ROUTE_FILES)) assert.equal(access.classifyPath(s.record(k === "meeting" ? "7" : "ZZ-1")).ok, true, k);
});

test("files: get_file reads the record before the download route (routes/mcp.ts)", () => {
  const src = readFileSync("src/api/routes/mcp.ts", "utf8");
  const at = src.indexOf("async function routeFileTool");
  const body = src.slice(at, src.indexOf("\n}\n", at));
  assert.ok(body.indexOf("readValue(") > 0 && body.indexOf("findRouteFile(") > body.indexOf("readValue("));
  assert.ok(body.indexOf("innerGet(") > body.indexOf("findRouteFile("), "the download runs only after the file was found on the record");
});
