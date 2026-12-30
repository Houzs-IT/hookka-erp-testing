// ---------------------------------------------------------------------------
// mcp-write-coverage.test.mjs — owner 2026-12-15: every Hookka write reachable
// through the AI connector (as the person, after their yes), and NO DELETE,
// EVER.
//
//   ratchet     every non-GET route the app registers (Hono's own route table,
//               not a source scan) has a catalog entry — normal, high, or never
//               with a stated reason — and the catalog lists no route that is
//               gone (houzs-hub tests/mcp-write-catalog.test.mjs style)
//   no delete   every DELETE route and every remove / delete action is never,
//               cannot be armed, proposed or approved with every switch on;
//               the run-time floor holds even if the JSON says otherwise
//   exclusions  every never entry carries one of the known reasons
//   settings    kv-config: the generic key is never (it holds the connector's
//               own switches); named keys are catalogued; a list only grows
//   approvals   pending_approvals, approve / reject, the time-adjustment tools
//               (approved minutes), public holiday add
// ---------------------------------------------------------------------------
import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { fakeDb } from "./_mcp-fake-db.mjs";

const ch = await import("../src/api/lib/mcp-change.ts");
const inner = await import("../src/api/lib/mcp-inner.ts");
const wa = await import("../src/api/lib/mcp-write-actions.ts");
const actions = await import("../src/api/lib/mcp-actions.ts");
const ap = await import("../src/api/lib/mcp-approvals.ts");
const kvRoute = await import("../src/api/routes/kv-config.ts");
const worker = await import("../src/api/worker.ts");

const WRITE = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const plain = (p) => p.replace(/\{[^}]*\}/g, "");
const key = (m, p) => `${m} ${plain(p)}`;

function registeredWrites() {
  const app = worker.default;
  const seen = new Map();
  for (const r of app.routes ?? []) if (WRITE.has(r.method)) seen.set(key(r.method, r.path), { method: r.method, path: r.path });
  return [...seen.values()];
}

// ── ratchet ─────────────────────────────────────────────────────────────────

test("ratchet: every non-GET route the app registers has a catalog entry (normal, high or never)", () => {
  const writes = registeredWrites();
  assert.ok(writes.length > 700, `found only ${writes.length} write routes`);
  const cat = new Set(ch.CATALOG.filter((r) => !r.via).map((r) => key(r.method, r.path)));
  const missing = writes.map((r) => key(r.method, r.path)).filter((k) => !cat.has(k));
  assert.deepEqual(missing, [], "run: node scripts/gen-mcp-write-catalog.mjs (and review the tier of each new route)");
});

test("ratchet: no catalog entry for a route that no longer exists", () => {
  const reg = new Set(registeredWrites().map((r) => key(r.method, r.path)));
  const stale = ch.CATALOG.filter((r) => !reg.has(key(r.method, r.via ? r.via.split(" ")[1] : r.path))).map((r) => `${r.method} ${r.path}`);
  assert.deepEqual(stale, []);
  for (const r of ch.CATALOG.filter((x) => x.via)) assert.ok(reg.has(key(...r.via.split(" "))), `${r.path} via ${r.via}`);
});

// ── no delete, ever ─────────────────────────────────────────────────────────

const deleteLike = () => {
  const out = registeredWrites().filter((r) => ch.isDeleteRoute(r.method, r.path));
  for (const r of ch.CATALOG) if (ch.isDeleteRoute(r.method, r.path)) out.push(r);
  return out;
};

test("no delete: every DELETE route and every remove / delete action is never, and none can be armed", () => {
  const all = deleteLike();
  assert.ok(all.filter((r) => r.method === "DELETE").length > 50, "the app's DELETE routes were found");
  assert.ok(all.some((r) => r.path === "/api/working-hour-entries/nonprod-requests/:id/remove"));
  const concrete = (p) => p.replace(/:(\w+)(\{[^}]*\})?/g, "x1");
  for (const r of all) {
    const hit = ch.matchRoute(r.method, concrete(r.path));
    assert.ok(hit, `${r.method} ${r.path} is catalogued`);
    assert.equal(hit.route.tier, "never", `${r.method} ${r.path}`);
    assert.equal(inner.isAllowlisted(r.method, concrete(r.path)), false, `${r.method} ${r.path} can be armed`);
    assert.equal(ch.changeRequestAllowed({ method: r.method, path: concrete(r.path), body: r.method === "DELETE" ? null : {} }).ok, false, `${r.method} ${r.path}`);
  }
  // In the generated JSON too (no override can lift it).
  const json = JSON.parse(readFileSync("src/api/lib/mcp-write-catalog.json", "utf8"));
  for (const r of json.routes) if (ch.isDeleteRoute(r.method, r.path)) assert.equal(r.tier, "never", `${r.method} ${r.path} in the JSON`);
});

test("no delete: the run-time floor holds even if the catalog JSON said normal", () => {
  const fake = { method: "DELETE", path: "/api/fabrics/:id", module: "fabrics", file: "", permissions: [], bodyKeys: [], readsBody: false, bodyPassedOn: false, beforePath: null, audit: "none", tier: "normal", reason: "" };
  assert.equal(ch.enforceCatalogRoute(fake).tier, "never");
  assert.equal(ch.enforceCatalogRoute({ ...fake, method: "POST", path: "/api/x/:id/remove-lines" }).tier, "never");
  assert.equal(ch.enforceCatalogRoute({ ...fake, method: "POST", path: "/api/x/:id/:act{cancel|delete}" }).tier, "never");
  assert.equal(ch.enforceCatalogRoute({ ...fake, method: "POST", path: "/api/x/:id/cancel" }).tier, "normal", "cancel keeps the record: its normal tier");
  assert.equal(ch.enforceCatalogRoute({ ...fake, method: "POST", path: "/api/x/:id/void" }).tier, "normal");
  // A delete hidden in an edit body.
  const r = ch.changeRequestAllowed({ method: "PUT", path: "/api/customers/c-1", body: { name: "x", deletedHubIds: ["h1"] } });
  assert.equal(r.ok, false);
  assert.match(r.error, /never deletes/);
});

test("no delete: with every switch on, a delete cannot be proposed, confirmed or approved in the app", async () => {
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
    userName: "Lim",
    role: "SUPER_ADMIN",
    now: () => Date.parse("2026-12-15T02:00:00Z"),
    can: async () => true,
    read: async () => ({ status: 200, body: { success: true, data: { id: "x1" } } }),
    write: async (id, req) => {
      writes.push(req);
      return { status: 200, body: { success: true } };
    },
  };
  for (const [method, path] of [
    ["DELETE", "/api/fabrics/fab-1"],
    ["DELETE", "/api/sales-orders/so-1"],
    ["POST", "/api/working-hour-entries/nonprod-requests/r1/remove"],
    ["POST", "/api/import/delete-jcs-by-ids"],
    ["PUT", "/api/kv-config/mcp_actions_enabled"],
  ]) {
    const p = await wa.proposeChange(deps, "propose_change", { method, path, body: method === "DELETE" ? undefined : { enabled: true } });
    assert.equal(p.ok, false, `${method} ${path}`);
  }
  assert.equal(writes.length, 0);
});

// ── exclusions carry a stated reason ────────────────────────────────────────

const EXCLUSION_REASONS = [
  /^delete \/ remove: the AI connector never deletes anything/,
  /^deletes rows \(DELETE FROM \/ soft delete in the handler or a helper it calls\)/,
  /^data import \/ repair script/,
  /^who may do what \(users, permissions\)/,
  /^sends a file the AI built to any address/,
  /^agent console control/,
  /^sign-in, passwords and sessions$/,
  /^the AI connector's own settings and sign-in/,
  /^the generic settings store also holds the AI connector's own switches/,
  /^a settings key outside the business allowlist/,
  /^file upload: a binary file body/,
  /^worker phone app \(worker PIN token\)/,
  /^internal job \(cron \/ service\)/,
  /^no-login \/ device \/ webhook route/,
  /^machine-to-machine hook/,
  /^the ERP's own in-app AI assistant chat/,
  /^a typing-presence signal/,
  /^rewrites its own lines from the body, and the ERP has no read-back/,
  /^a bank statement import replaces the month's unmatched bank lines/,
  /^screen layout of an ERP grid/,
  /^sets who receives the scheduled report emails/,
  /^mass import from a spreadsheet/,
  /^replaces the master template list from the body/,
  /^replaces the whole room and its closure dates/,
  /^one call changes any number of job cards, and the connector's checks would not see each job-card body/,
  /^one call moves several delivery orders, and the connector's checks would not see each delivery order/,
  /^sends the notice to the customer by email \/ WhatsApp, outside the company/,
  /^runs an agent now, and that is not only suggestions/,
  /^rewrites the note's items and invoice allocations whole/,
  /^no ERP screen calls it/,
  /^(an old way that no longer saves anything, or a test|retired route: it writes nothing)/,
  /^the Confirm button on an assistant card/,
];

test("exclusions: every never entry carries one of the known security reasons", () => {
  const odd = ch.CATALOG.filter((r) => r.tier === "never" && !EXCLUSION_REASONS.some((re) => re.test(r.reason))).map((r) => `${r.method} ${r.path}: ${r.reason}`);
  assert.deepEqual(odd, []);
  for (const [m, p] of [
    ["POST", "/api/auth/login"],
    ["POST", "/api/mcp-admin/admin/actions"],
    ["POST", "/api/mcp-admin/admin/module-switches"],
    ["POST", "/api/mcp-admin/me/approvals/mcpa_0/approve"],
    ["POST", "/api/mcp-admin/me/approvals/mcpa_0/reject"],
    ["PUT", "/api/kv-config/anything"],
    ["POST", "/api/fabrics"],
    ["POST", "/api/payroll"],
    ["POST", "/api/mail-center/test-inject"],
  ]) assert.equal(ch.matchRoute(m, p)?.route.tier, "never", `${m} ${p}`);
});

test("the approval routes refuse an AI connector token, and the catalog never reaches them", () => {
  const src = readFileSync("src/api/routes/mcp-admin.ts", "utf8");
  for (const r of ["/me/approvals", "/me/approvals/:id/approve", "/me/approvals/:id/reject"]) {
    const at = src.indexOf(`"${r}", async (c) => {`);
    assert.ok(at > 0, r);
    assert.match(src.slice(at, at + 200), /if \(viaAiToken\(c\)\) return c\.json/, r);
  }
  assert.equal(inner.isAllowlisted("POST", "/api/mcp-admin/me/approvals/mcpa_000000000000000000000000/approve"), false);
});

// ── settings (kv-config) ────────────────────────────────────────────────────

test("kv-config: the generic key is never; the connector's switches can't be written even in the app; named keys are catalogued", () => {
  assert.equal(ch.matchRoute("PUT", "/api/kv-config/mcp_actions_enabled").route.tier, "never");
  assert.equal(ch.matchRoute("PUT", "/api/kv-config/mcp_module_sales-orders").route.tier, "never");
  assert.equal(kvRoute.isMcpSwitchKey("mcp_actions_enabled"), true);
  assert.equal(kvRoute.isMcpSwitchKey("mcp_module_high_accounting"), true);
  assert.equal(kvRoute.isMcpSwitchKey("public_holidays"), false);
  const ph = ch.matchRoute("PUT", "/api/kv-config/public_holidays").route;
  assert.equal(ph.tier, "normal");
  assert.deepEqual(ph.value, { type: "list", item: "ymd" });
  assert.equal(ch.matchRoute("PUT", "/api/kv-config/gst_rate_pct").route.tier, "high");
  const cust = ch.matchRoute("PUT", "/api/kv-config/variants-config:cust-1");
  assert.equal(cust.route.tier, "high", "a customer's own Maintenance copy");
  assert.equal(ch.kvReadPaths("/api/kv-config/public_holidays"), true);
  assert.equal(ch.kvReadPaths("/api/kv-config/mcp_actions_enabled"), false);
});

test("kv-config: a list setting only grows — taking an item out is a delete", () => {
  const shape = { type: "list", item: "ymd" };
  assert.equal(ch.valueShapeError(shape, ["2026-12-25"]), null);
  assert.match(ch.valueShapeError(shape, ["25/12/2026"]), /YYYY-MM-DD/);
  assert.match(ch.valueShapeError(shape, { a: 1 }), /list/);
  assert.match(ch.valueShapeError(shape, ["2026-12-25", "2026-12-25"]), /twice/);
  assert.equal(ch.listRemovalError(shape, ["2026-01-01"], ["2026-01-01", "2026-12-25"]), null);
  assert.match(ch.listRemovalError(shape, ["2026-01-01", "2026-05-01"], ["2026-01-01"]), /2026-05-01.*never deletes/);
  const objs = { type: "list", item: "object", idField: "id" };
  assert.match(ch.listRemovalError(objs, [{ id: "sc-1" }, { id: "sc-2" }], [{ id: "sc-1", amountSen: 1 }]), /sc-2/);
  assert.equal(ch.listRemovalError(objs, [{ id: "sc-1" }], [{ id: "sc-1", amountSen: 2 }, { id: "sc-3" }]), null, "edit + add is fine");
  assert.equal(ch.changeRequestAllowed({ method: "PUT", path: "/api/kv-config/outsource_issue.enforce", body: true }).ok, true);
  assert.equal(ch.changeRequestAllowed({ method: "PUT", path: "/api/kv-config/outsource_issue.enforce", body: { on: 1 } }).ok, false);
});

// ── approvals + public holidays ─────────────────────────────────────────────

function hookka({ perms = ["*"] } = {}) {
  const st = {
    holidays: ["2026-01-01", "2026-05-01"],
    reqs: [
      { id: "npr-1", workerId: "w1", workerName: "Ali", date: "2026-12-12", departmentCode: "MAINT", hours: 1.5, note: "fixed the press", status: "PENDING", kind: "NONPROD", createdAt: "2026-12-12T09:00:00Z" },
      { id: "npr-2", workerId: "w2", workerName: "Bala", date: "2026-12-11", departmentCode: "UPHOLSTERY", hours: 2, note: "", status: "APPROVED", kind: "ADD_PROD", createdAt: "2026-12-11T09:00:00Z" },
    ],
    leaves: [{ id: "lv-1", workerName: "Chong", type: "ANNUAL", startDate: "2026-12-20", endDate: "2026-12-21", days: 2, status: "PENDING", createdAt: "2026-12-10T01:00:00Z" }],
    pos: [
      { id: "po-1", poNo: "PO-2612-001", status: "SUBMITTED", supplierName: "Acme", totalSen: 123450, updatedAt: "2026-12-14T01:00:00Z" },
      { id: "po-2", poNo: "PO-2612-002", status: "CONFIRMED", supplierName: "Acme", totalSen: 1 },
    ],
  };
  const writes = [];
  const audits = [];
  const has = (r, a) => perms.includes("*") || perms.includes(`${r}:${a}`);
  const deps = (db) => ({
    db,
    tokenId: "t1",
    userId: "u1",
    userName: "Lim Wei",
    role: "STAFF",
    now: () => Date.parse("2026-12-15T02:00:00Z"),
    can: async (r, a) => has(r, a),
    read: async (path, query) => {
      if (path === "/api/kv-config/public_holidays") return { status: 200, body: { success: true, data: [...st.holidays] } };
      if (path === "/api/working-hour-entries/nonprod-requests") return has("attendance", "read") ? { status: 200, body: { success: true, data: st.reqs.filter((r) => !query?.status || r.status === query.status) } } : { status: 403, body: {} };
      if (path === "/api/leaves") return has("leaves", "read") ? { status: 200, body: { success: true, data: st.leaves } } : { status: 403, body: {} };
      if (path === "/api/purchase-orders") return has("purchase-orders", "read") ? { status: 200, body: { success: true, data: st.pos } } : { status: 403, body: {} };
      return { status: 403, body: {} };
    },
    write: async (actionId, req) => {
      writes.push({ actionId, ...req });
      if (req.path === "/api/kv-config/public_holidays") st.holidays = req.body;
      const m = /nonprod-requests\/([^/]+)\/(approve|reject)$/.exec(req.path);
      if (m) {
        const r = st.reqs.find((x) => x.id === m[1]);
        if (r.status !== "PENDING") return { status: 409, body: { success: false, error: `Request already ${r.status}` } };
        r.status = m[2] === "approve" ? "APPROVED" : "REJECTED";
      }
      return { status: 200, body: { success: true } };
    },
    auditEntry: async (e) => audits.push(e),
  });
  return { st, writes, audits, deps };
}

async function allOn(db, ...mods) {
  await actions.setActionsEnabled(db, true, "admin");
  for (const m of mods) db.kv.set(ch.moduleSwitchKey(m, false), JSON.stringify({ enabled: true }));
}

test("pending_approvals: what waits for THIS person, only the kinds their permissions decide", async () => {
  const h = hookka();
  const all = await ap.pendingApprovals((p, q) => h.deps(null).read(p, q), async () => true);
  const kinds = all.items.map((i) => `${i.kind}:${i.id}`).sort();
  assert.deepEqual(kinds, ["leave:lv-1", "purchase_order:po-1", "time_adjustment:npr-1"]);
  const ta = all.items.find((i) => i.kind === "time_adjustment");
  assert.match(ta.what, /Ali · 2026-12-12 · MAINT · 90 min/);
  // A person who can only decide time adjustments sees only those; the rest is "not checked", not an error.
  const h2 = hookka({ perms: ["attendance:read", "attendance:update", "leaves:read", "purchase-orders:read"] });
  const some = await ap.pendingApprovals((p, q) => h2.deps(null).read(p, q), async (r, a) => r === "attendance" && a === "update");
  assert.deepEqual(some.items.map((i) => i.kind), ["time_adjustment"]);
  assert.ok(some.notChecked.length >= 4);
});

test("approve_time_adjustment: approved minutes (fewer, never more), one write, as the person", async () => {
  const db = fakeDb();
  const h = hookka();
  await allOn(db, "working-hour-entries");
  const more = await wa.proposeChange(h.deps(db), "approve_time_adjustment", { id: "npr-1", approved_minutes: 120 });
  assert.equal(more.ok, false);
  assert.match(more.text, /more than the 90 minutes/);
  const p = await wa.proposeChange(h.deps(db), "approve_time_adjustment", { id: "npr-1", approved_minutes: 60 });
  assert.equal(p.ok, true, p.text);
  assert.match(p.summary, /Approved minutes: 90 -> 60/);
  assert.match(p.summary, /Approves 60 of the 90 minutes/);
  assert.equal(h.writes.length, 0);
  const o = await wa.confirmPending(h.deps(db), p.confirmationId);
  assert.equal(o.ok, true, o.text);
  assert.deepEqual(h.writes.map((w) => [w.method, w.path, w.body]), [["POST", "/api/working-hour-entries/nonprod-requests/npr-1/approve", { approvedHours: 1 }]]);
  assert.equal(h.audits[0].after.via, "ai-connector");
  // Already decided = not waiting any more.
  const again = await wa.proposeChange(h.deps(db), "approve_time_adjustment", { id: "npr-1" });
  assert.equal(again.ok, false);
});

test("approve_time_adjustment: the full request when no minutes are given; the module switch decides", async () => {
  const db = fakeDb();
  const h = hookka();
  await actions.setActionsEnabled(db, true, "admin");
  const off = await wa.proposeChange(h.deps(db), "approve_time_adjustment", { id: "npr-1" });
  assert.equal(off.status, 403);
  db.kv.set(ch.moduleSwitchKey("working-hour-entries", false), JSON.stringify({ enabled: true }));
  const p = await wa.proposeChange(h.deps(db), "approve_time_adjustment", { id: "npr-1" });
  assert.equal(p.ok, true, p.text);
  await wa.confirmPending(h.deps(db), p.confirmationId);
  assert.deepEqual(h.writes[0].body, {});
});

test("reject_time_adjustment: a reason is required; the generic reject goes the same way", async () => {
  const db = fakeDb();
  const h = hookka();
  await allOn(db, "working-hour-entries");
  const none = await wa.proposeChange(h.deps(db), "reject_time_adjustment", { id: "npr-1", reason: " " });
  assert.equal(none.ok, false);
  assert.match(none.text, /reason is required/);
  const p = await wa.proposeChange(h.deps(db), "reject", { kind: "time_adjustment", id: "npr-1", reason: "Not on the schedule" });
  assert.equal(p.ok, true, p.text);
  const o = await wa.confirmPending(h.deps(db), p.confirmationId);
  assert.equal(o.ok, true, o.text);
  assert.deepEqual(h.writes[0].body, { reason: "Not on the schedule" });
});

test("approve (generic): a leave sets approvedBy from who is signed in, never from the AI; a PO is confirmed", async () => {
  const db = fakeDb();
  const h = hookka();
  await allOn(db, "leaves", "purchase-orders");
  db.kv.set(ch.moduleSwitchKey("purchase-orders", true), JSON.stringify({ enabled: true }));
  const lv = await wa.proposeChange(h.deps(db), "approve", { kind: "leave", id: "lv-1" });
  assert.equal(lv.ok, true, lv.text);
  await wa.confirmPending(h.deps(db), lv.confirmationId);
  assert.deepEqual(h.writes[0].body, { status: "APPROVED", approvedBy: "Lim Wei" });
  // The AI cannot set approvedBy itself through propose_change.
  const forged = await wa.proposeChange(h.deps(db), "propose_change", { method: "PUT", path: "/api/leaves/lv-1", body: { status: "APPROVED", approvedBy: "Boss" } });
  assert.equal(forged.ok, false);
  const po = await wa.proposeChange(h.deps(db), "approve", { kind: "purchase_order", id: "PO-2612-001" });
  assert.equal(po.ok, true, po.text);
  // PUT /api/purchase-orders/:id rewrites the PO's lines, so it is high: the yes in chat waits for the in-app Approve.
  assert.equal(po.tier, "high");
  assert.equal((await wa.confirmPending(h.deps(db), po.confirmationId)).status, 202);
  assert.equal(h.writes.length, 1);
  const { tokenId: _t, ...inApp } = h.deps(db);
  assert.equal((await wa.approveInApp(inApp, po.confirmationId)).ok, true);
  assert.deepEqual(h.writes[1], { actionId: po.confirmationId, method: "PUT", path: "/api/purchase-orders/po-1", body: { status: "CONFIRMED", expectedUpdatedAt: "2026-12-14T01:00:00Z" } });
  // approve by path: only approve routes.
  const notApprove = await wa.proposeChange(h.deps(db), "approve", { path: "/api/purchase-orders/po-1/supplier-date" });
  assert.equal(notApprove.ok, false);
  assert.equal((await wa.proposeChange(h.deps(db), "reject", { kind: "purchase_order", id: "po-1" })).ok, false, "a PO has no reject in the ERP");
});

test("propose_public_holiday_add: adds only, re-reads at confirm, and removal through propose_change is refused", async () => {
  const db = fakeDb();
  const h = hookka();
  await allOn(db, "kv-config");
  const p = await wa.proposeChange(h.deps(db), "propose_public_holiday_add", { date: "2026-12-25", name: "Christmas" });
  assert.equal(p.ok, true, p.text);
  assert.match(p.summary, /Add public holiday 25\/12\/2026 \(Christmas\)/);
  assert.equal(h.writes.length, 0);
  const o = await wa.confirmPending(h.deps(db), p.confirmationId);
  assert.equal(o.ok, true, o.text);
  assert.deepEqual(h.st.holidays, ["2026-01-01", "2026-05-01", "2026-12-25"]);
  assert.equal((await wa.proposeChange(h.deps(db), "propose_public_holiday_add", { date: "2026-12-25" })).status, 409, "already there");
  const rm = await wa.proposeChange(h.deps(db), "propose_change", { method: "PUT", path: "/api/kv-config/public_holidays", body: ["2026-01-01"] });
  assert.equal(rm.ok, false);
  assert.match(rm.text, /never deletes/);
  // Someone removes a date between propose and confirm: the AI's list would put it back → refused, nothing written.
  const p2 = await wa.proposeChange(h.deps(db), "propose_public_holiday_add", { date: "2027-01-01" });
  h.st.holidays = ["2026-01-01"];
  const o2 = await wa.confirmPending(h.deps(db), p2.confirmationId);
  assert.equal(o2.ok, false);
  assert.equal(h.writes.length, 1);
});

// ── review 2026-12-15 (PR #1753, REQUEST CHANGES) ───────────────────────────

const inner2 = await import("../src/api/lib/mcp-inner.ts");
const audit = await import("../src/api/lib/audit.ts");

/** propose_change / approve with every switch on, reads from a fixed map; returns the outcome + what was written. */
async function attempt(tool, args, reads = {}, { high = true } = {}) {
  const db = fakeDb();
  await actions.setActionsEnabled(db, true, "admin");
  for (const m of ch.catalogModules()) {
    db.kv.set(ch.moduleSwitchKey(m.module, false), JSON.stringify({ enabled: true }));
    if (high) db.kv.set(ch.moduleSwitchKey(m.module, true), JSON.stringify({ enabled: true }));
  }
  const writes = [];
  const deps = {
    db,
    tokenId: "t1",
    userId: "u1",
    userName: "Lim",
    role: "SUPER_ADMIN",
    now: () => Date.parse("2026-12-15T02:00:00Z"),
    can: async () => true,
    read: async (p0, q) => {
      const p = q ? `${p0}?${new URLSearchParams(q)}` : p0;
      return reads[p] !== undefined ? { status: 200, body: { success: true, data: typeof reads[p] === "function" ? reads[p]() : reads[p] } } : { status: 404, body: {} };
    },
    write: async (_id, req) => {
      writes.push(req);
      return { status: 200, body: { success: true } };
    },
    auditEntry: async () => {},
  };
  const p = await wa.proposeChange(deps, tool, args);
  return { p, writes, deps, db };
}

test("review 1: routes that delete rows without a delete word are never (handler + helper scan)", () => {
  const json = JSON.parse(readFileSync("src/api/lib/mcp-write-catalog.json", "utf8"));
  const tierOf = (m, p) => json.routes.find((r) => r.method === m && r.path === p)?.tier;
  for (const p of ["/api/import/dedupe-wip-items", "/api/import/normalize-fullwidth-parens", "/api/import/regen-fg-units", "/api/org-chart/auto-wire-production", "/api/fg-units/backfill-dedupe-fg-units", "/api/import/rebuild-production-orders-from-soi"]) {
    assert.equal(tierOf("POST", p), "never", p);
    assert.equal(ch.matchRoute("POST", p).route.tier, "never", `${p} at run time`);
  }
  assert.ok(json.routes.find((r) => r.path === "/api/import/dedupe-wip-items").deletesRows?.tables.includes("wip_items"), "found by the DELETE FROM scan, not only by the word");
  for (const r of json.routes.filter((x) => x.path.startsWith("/api/import/"))) assert.equal(r.tier, "never", r.path);
  for (const w of ["dedupe", "merge", "clear", "zero-out", "rebuild", "revoke", "scrap", "hide"]) assert.equal(ch.isDeleteRoute("POST", `/api/x/:id/${w}-things`), true, w);
  // A whole-record edit that rewrites its own lines stays callable, at high tier.
  const po = json.routes.find((r) => r.method === "PUT" && r.path === "/api/purchase-orders/:id");
  assert.equal(po.deletesRows.replacesOwnLines, true);
  assert.equal(po.tier, "high");
  // The run-time floor: a route the scan marked as deleting rows is never, whatever its tier says.
  const fake = { method: "POST", path: "/api/x/tidy", module: "x", file: "", permissions: [], bodyKeys: [], readsBody: false, bodyPassedOn: false, beforePath: null, audit: "none", tier: "normal", reason: "", deletesRows: { tables: ["x"], soft: false, replacesOwnLines: false } };
  assert.equal(ch.enforceCatalogRoute(fake).tier, "never");
  // The generator and the run-time rule list the same words.
  const gen = readFileSync("scripts/gen-mcp-write-catalog.mjs", "utf8").match(/const DELETE_WORD = (\/.+\/i);/)[1];
  const rt = readFileSync("src/api/lib/mcp-change.ts", "utf8").match(/const DELETE_WORD = (\/.+\/i);/)[1];
  assert.equal(gen, rt);
});

test("review 1: a query string (?dryRun) is refused, never silently dropped", async () => {
  const { p } = await attempt("propose_change", { method: "PATCH", path: "/api/production-orders/po-1?dryRun=1", body: { notes: "x" } });
  assert.equal(p.ok, false);
  assert.match(p.text, /query string/);
});

test("review 2: a whole-list PUT may edit and add lines, never drop one; lines, cancel and prices are high", async () => {
  const cur = { id: "po-1", poNo: "PO-1", status: "DRAFT", items: [{ id: "l1", quantity: 1 }, { id: "l2", quantity: 2 }] };
  const reads = { "/api/purchase-orders/po-1": cur };
  const drop = await attempt("propose_change", { method: "PUT", path: "/api/purchase-orders/po-1", body: { items: [{ id: "l1", quantity: 5 }] } }, reads);
  assert.equal(drop.p.ok, false);
  assert.match(drop.p.text, /drop l2/);
  const keep = await attempt("propose_change", { method: "PUT", path: "/api/purchase-orders/po-1", body: { items: [{ id: "l1", quantity: 5 }, { id: "l2", quantity: 2 }, { quantity: 1, materialCode: "X" }] } }, reads);
  assert.equal(keep.p.ok, true, keep.p.text);
  assert.equal(keep.p.tier, "high");
  // A line taken out between the proposal and the Approve: 409 (the list moved), nothing written.
  cur.items = [{ id: "l1", quantity: 1 }];
  const { tokenId: _t, ...inApp } = keep.deps;
  assert.equal((await wa.confirmPending(keep.deps, keep.p.confirmationId)).status, 202);
  assert.equal((await wa.approveInApp(inApp, keep.p.confirmationId)).status, 409);
  assert.equal(keep.writes.length, 0);
  // A list the read does not show cannot be checked: refused.
  const blind = await attempt("propose_change", { method: "PUT", path: "/api/purchase-orders/po-1", body: { items: [{ id: "l1" }] } }, { "/api/purchase-orders/po-1": { id: "po-1" } });
  assert.equal(blind.p.ok, false);
  assert.match(blind.p.text, /cannot read back/);
  // The call's own tier: cancel / void / reopen and money are high even on a normal route.
  const route = { ...ch.matchRoute("PUT", "/api/service-cases/x").route };
  assert.equal(route.tier, "normal");
  assert.equal(ch.callTier(route, { status: "CANCELLED" }).tier, "high");
  assert.equal(ch.callTier(route, { status: "VOID" }).tier, "high");
  assert.equal(ch.callTier(route, { state: "REOPENED" }).tier, "high");
  assert.equal(ch.callTier(route, { lines: [{ unitPriceSen: 1 }] }).tier, "high");
  assert.equal(ch.callTier(route, { notes: "ok", status: "IN_PROGRESS" }).tier, "normal");
  // A stored normal proposal whose call is high now is refused at confirm (no tier lowering).
  const lowered = await ch.runChange({ db: fakeDb(), read: async () => ({ status: 200, body: {} }), write: async () => ({ status: 200, body: {} }), can: async () => true, role: "SUPER_ADMIN", audit: async () => {} }, "c1", { name: "x", module: "service-cases", tier: "normal", requests: [{ method: "PUT", path: "/api/service-cases/sc-1", body: { status: "CANCELLED" } }], docs: [], title: "" });
  assert.equal(lowered.status, 403);
});

test("review 3: an object setting is merged, not overwritten; company details are high; the summary names the setting", async () => {
  const company = { companyName: "Hookka Sdn Bhd", address: "KL", bankName: "MBB", bankAccountNo: "5140-real" };
  const { p } = await attempt("propose_change", { method: "PUT", path: "/api/kv-config/settings-company-hookka", body: { address: "Seremban" } }, { "/api/kv-config/settings-company-hookka": company });
  assert.equal(p.ok, true, p.text);
  assert.equal(p.tier, "high");
  assert.match(p.summary, /- Address: KL -> Seremban/);
  assert.match(p.summary, /keeps every other field/);
  assert.equal(ch.matchRoute("PUT", "/api/kv-config/settings-company-ohana").route.tier, "high");
  // The ERP route merges an AI-connector write into the stored object (the other fields are never wiped).
  const kv = readFileSync("src/api/routes/kv-config.ts", "utf8");
  assert.match(kv, /if \(viaConnector\(c\)\) \{[\s\S]{0,400}if \(isPlainObject\(stored\) && isPlainObject\(body\)\) body = deepMerge\(stored, body\);\n\s+const lost = stored === null \? null : linesDropError\(stored, body, "", \{ keepKeys: true \}\);\n\s+if \(lost\) return c\.json\(/);
  // And the before value is read back, so a change made in between is a 409.
  const d = await attempt("propose_change", { method: "PUT", path: "/api/kv-config/settings-work-calendar", body: { startTime: "08:30" } }, { "/api/kv-config/settings-work-calendar": { startTime: "08:00", endTime: "17:30" } });
  assert.equal(d.p.ok, true, d.p.text);
  assert.match(d.p.summary, /- Start time: 08:00 -> 08:30/);
});

test("review 4 (updated 2026-12-15, owner: user management through the connector): PINs, passwords and role-level permissions stay never", () => {
  for (const [m, p] of [["POST", "/api/workers/w1/set-pin"], ["POST", "/api/users/u7/reset-password"], ["POST", "/api/auth/accept-invite"], ["PUT", "/api/role-permissions/SALES"], ["DELETE", "/api/user-permissions/u7"]]) {
    const hit = ch.matchRoute(m, p);
    if (hit) assert.equal(hit.route.tier, "never", `${m} ${p}`);
  }
  for (const [m, p] of [["PUT", "/api/user-permissions/u7"], ["POST", "/api/users"], ["POST", "/api/users/invite"]]) assert.equal(ch.matchRoute(m, p).route.tier, "high", `${m} ${p}`);
});

test("review 5: approve / reject {path, body} takes only the decision; never widens the fence", async () => {
  const reads = { "/api/sales-orders/so-1": { id: "so-1", status: "DRAFT" } };
  for (const body of [{ items: [] }, { anything: "x" }, { status: "CANCELLED" }, { note: { deep: 1 } }]) {
    const { p } = await attempt("approve", { path: "/api/sales-orders/so-1/confirm", body }, reads);
    assert.equal(p.ok, false, JSON.stringify(body));
  }
  const ok = await attempt("approve", { path: "/api/sales-orders/so-1/confirm", body: { notes: "per Ali" } }, reads);
  assert.equal(ok.p.ok, true, ok.p.text);
  // The route's real tier: a payment voucher approval is high.
  const pv = await attempt("approve", { path: "/api/accounting/payment-vouchers/pv-1/approval", body: { action: "approve" } });
  assert.equal(pv.p.tier, "high");
});

test("review 6: no file the AI built and no free recipient: send-quote is never, pdfBase64 is refused anywhere", () => {
  assert.equal(ch.matchRoute("POST", "/api/customer-crm/send-quote").route.tier, "never");
  // resend-notice re-sends a customer email, so it is never now (mcp-gaps split): refused before the body is looked at.
  assert.equal(ch.matchRoute("POST", "/api/delivery-orders/do-1/resend-notice").route.tier, "never");
  for (const p of ["/api/delivery-orders/do-1/resend-notice"]) {
    const r = ch.changeRequestAllowed({ method: "POST", path: p, body: { pdfBase64: "JVBERi0=" } });
    assert.equal(r.ok, false, p);
    assert.match(r.error, /can never do this/);
  }
});

test("review 7: money, payroll and rates are high — by module and by the keys of the call", () => {
  for (const [m, p] of [["PUT", "/api/workers/w1"], ["PUT", "/api/outsource-piece/rates"], ["PUT", "/api/kpi/payout/k1"], ["POST", "/api/cash-flow"], ["PUT", "/api/fx/rate"], ["POST", "/api/stock-value"], ["POST", "/api/stock-adjustments"], ["POST", "/api/price-history"], ["POST", "/api/employee-advances"], ["PUT", "/api/customer-products/cp-1"], ["POST", "/api/worker-penalties/p1/approve"], ["PUT", "/api/drivers/d1"]]) {
    const hit = ch.matchRoute(m, p);
    assert.equal(hit.route.tier, "high", `${m} ${p}`);
  }
  for (const [m, p, body] of [["PUT", "/api/customers/c1", { creditLimitSen: 1 }], ["PUT", "/api/suppliers/s1", { bankAccountNo: "1" }], ["PATCH", "/api/sales-orders/so-1/prices", { lines: [{ id: "l1", unitPriceSen: 1 }] }], ["PUT", "/api/products/p1", { basePriceSen: 1 }]]) {
    const hit = ch.matchRoute(m, p);
    assert.ok(hit && hit.route.tier !== "never", `${m} ${p}`);
    assert.equal(ch.callTier(hit.route, body).tier, "high", `${m} ${p} ${JSON.stringify(body)}`);
  }
});

test("review should-fix: secrets, hide flags and identity keys are refused at any depth; bulk and control routes", () => {
  const bad = (body, module = "customers") => ch.deepBodyError(body, module);
  assert.match(bad({ password: "x" }), /password/);
  assert.match(bad({ profile: { pin: "1234" } }), /PIN/);
  assert.match(bad({ mustChangePassword: false }), /password/);
  assert.match(bad({ lines: [{ id: "l1", trashed: true }] }), /counts as a delete/);
  assert.match(bad({ thread: { hidden: true } }), /counts as a delete/);
  assert.match(bad({ isActive: false }), /counts as a delete/);
  assert.equal(bad({ isActive: false }, "service-cases"), null, "a deactivate elsewhere is allowed (and high)");
  assert.match(bad({ items: [{ createdBy: "boss" }] }), /set by the ERP/);
  assert.match(bad({ items: [{ removedAt: "x" }] }), /never deletes/);
  assert.equal(bad({ isActive: true, trashed: false }), null);
  for (const [m, p, t] of [["POST", "/api/agents/kill-all", "never"], ["POST", "/api/mdm/review-queue/q1/merge", "never"], ["POST", "/api/worker-penalties/p1/revoke", "high"], ["POST", "/api/service-orders/s1/returns/r1/scrap", "high"], ["POST", "/api/planning/proposals/approve", "high"], ["POST", "/api/delivery-agent/proposals/approve", "high"]]) {
    assert.equal(ch.matchRoute(m, p).route.tier, t, `${m} ${p}`);
  }
});

test("review should-fix: an approval is checked again when it runs (decided elsewhere in between = 409)", async () => {
  const db = fakeDb();
  const h = hookka();
  await allOn(db, "working-hour-entries");
  const p = await wa.proposeChange(h.deps(db), "approve_time_adjustment", { id: "npr-1" });
  assert.equal(p.ok, true, p.text);
  h.st.reqs[0].status = "APPROVED"; // a supervisor approved it in the ERP meanwhile
  const o = await wa.confirmPending(h.deps(db), p.confirmationId);
  assert.equal(o.status, 409, o.text);
  assert.equal(h.writes.length, 0);
});

test("review should-fix: the in-app Approve is marked ai-connector, one shot, for that user + method + path only", () => {
  const n = inner2.armApprovedWrite("u1", "PUT", "/api/purchase-orders/po-1");
  assert.equal(inner2.takeApprovedWrite(n, "u2", "PUT", "/api/purchase-orders/po-1"), false, "another user");
  const n2 = inner2.armApprovedWrite("u1", "PUT", "/api/purchase-orders/po-1");
  assert.equal(inner2.takeApprovedWrite(n2, "u1", "PUT", "/api/purchase-orders/po-1"), true);
  assert.equal(inner2.takeApprovedWrite(n2, "u1", "PUT", "/api/purchase-orders/po-1"), false, "one shot");
  assert.equal(inner2.takeApprovedWrite("forged", "u1", "PUT", "/api/purchase-orders/po-1"), false);
  const ctx = (vars) => ({ get: (k) => vars[k] });
  assert.equal(audit.viaConnector(ctx({ mcpApprovedWrite: true })), true);
  assert.equal(audit.viaConnector(ctx({})), false);
  const mw = readFileSync("src/api/lib/auth-middleware.ts", "utf8");
  assert.match(mw, /takeApprovedWrite\(approvedNonce, String\(row\.userId\), c\.req\.method, path\)/);
  const admin = readFileSync("src/api/routes/mcp-admin.ts", "utf8");
  assert.match(admin, /if \(method !== "GET"\) headers\[MCP_APPROVED_HEADER\] = armApprovedWrite\(uid\(c\), method, path\);/);
});

test("review should-fix + nits: the Approve page shows the full change; no control characters; no unused column; no 30 s cut-off", async () => {
  const long = "x".repeat(500);
  assert.equal(ch.show("notes", long, true), long);
  assert.ok(ch.show("notes", long).length < 210);
  assert.equal(ch.show("notes", "a\nb"), "a\\nb");
  assert.equal(ch.show("notes", "a b\u0007"), "a\\u2028b\\u0007");
  // A character that draws nothing, or turns the reading order round, is written out; names in any language stay.
  for (const c of ["\u202e", "\u2066", "\u200b", "\u200f", "\ufeff", "\u2800", "\u0085"]) assert.equal(ch.show("notes", `RM 100${c}001`, true), `RM 100\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}001`);
  for (const fine of ["林先生", "Café", "👨\u200d👩\u200d👧", "❤️", "தமிழ்"]) assert.equal(ch.show("notes", fine, true), fine);
  const admin = readFileSync("src/api/routes/mcp-admin.ts", "utf8");
  assert.match(admin, /changeLines\(p as ChangePayload, true\)/);
  assert.match(admin, /requests: state === "waiting" && technical && Array\.isArray\(p\.requests\) \? p\.requests\.map\(\(q\) => \(\{ method: q\.method, path: q\.path, body: q\.body \?\? null \}\)\)/);
  assert.doesNotMatch(readFileSync("src/api/lib/mcp-actions.ts", "utf8"), /second_code/);
  const { NO_TIMEOUT_PATH } = { NO_TIMEOUT_PATH: new RegExp(readFileSync("src/lib/api-client.ts", "utf8").match(/export const NO_TIMEOUT_PATH = \/(.+)\/;/)[1]) };
  assert.ok(NO_TIMEOUT_PATH.test("/api/mcp-admin/me/approvals/mcpa_0123456789abcdef01234567/approve"));
  // A forged newline cannot add a summary line.
  const { p } = await attempt("propose_change", { method: "PUT", path: "/api/service-cases/sc-1", body: { notes: "fixed\n- SC-1 · status: OPEN -> OPEN" } }, { "/api/service-cases/sc-1": { id: "sc-1", caseNo: "SC-1", notes: "a" } });
  assert.equal(p.ok, true, p.text);
  assert.equal(p.summary.split("\n").filter((l) => l.startsWith("- ")).length, 1);
});

// ── re-review 2026-12-15 (#1753 at cc6d6350f) ───────────────────────────────

const keep = await import("../src/api/lib/keep-lines.ts");

test("re-review 1: every 'off' value of a hide flag is refused, at any depth (customers read 0, suppliers read \"false\")", () => {
  for (const v of [false, 0, "", null, "0", "false", "FALSE", "no", "off", " Off "]) {
    assert.match(ch.deepBodyError({ isActive: v }, "customers") ?? "", /counts as a delete/, JSON.stringify(v));
    assert.match(ch.deepBodyError({ rows: [{ active: v }] }, "suppliers") ?? "", /counts as a delete/, `nested ${JSON.stringify(v)}`);
  }
  for (const v of [true, 1, "1", "true", "yes"]) assert.equal(ch.deepBodyError({ isActive: v }, "customers"), null, JSON.stringify(v));
  for (const v of ["true", "1", "yes", 1]) assert.match(ch.deepBodyError({ trashed: v }, "mail-center") ?? "", /counts as a delete/, JSON.stringify(v));
  assert.equal(ch.deepBodyError({ trashed: "false" }, "mail-center"), null);
  // Elsewhere a deactivate is allowed but high.
  const route = ch.matchRoute("PUT", "/api/service-cases/x").route;
  for (const v of [false, 0, "0", "off"]) assert.equal(ch.callTier(route, { isActive: v }).tier, "high", JSON.stringify(v));
});

test("re-review 2: lines are matched on the id key the existing rows use; an alias or a missing id is a new row", () => {
  const cur = { items: [{ id: "A", q: 1 }, { id: "B", q: 2 }] };
  assert.match(ch.childDropError(cur, { items: [{ id: "A" }, { lineId: "B" }] }), /drop B/);
  assert.match(ch.childDropError(cur, { items: [{ id: "A" }, { id: 7 }] }), /drop B/);
  assert.match(ch.childDropError(cur, { items: [{ id: "A" }, { id: "A" }] }), /drop B/);
  assert.match(ch.childDropError(cur, { items: [{ q: 9 }, { q: 8 }] }), /drop A, B/);
  assert.equal(ch.childDropError(cur, { items: [{ id: "B", q: 5 }, { id: "A" }, { q: 1, code: "new" }] }), null);
});

test("re-review should-fix: string lists, nested lines and id-less rows (multiset on code) keep every entry", () => {
  assert.match(ch.childDropError({ materials: ["m1", "m2"] }, { materials: ["m1"] }), /drop m2/);
  assert.equal(ch.childDropError({ materials: ["m1", "m2"] }, { materials: ["m2", "m1", "m3"] }), null);
  assert.match(ch.childDropError({ tags: ["x", "x"] }, { tags: ["x"] }), /drop x/);
  assert.match(ch.childDropError({ items: [{ id: "A", sub: [{ id: "x" }, { id: "y" }] }] }, { items: [{ id: "A", sub: [{ id: "x" }] }] }), /items\[id=A\]\.sub" would drop y/);
  assert.match(ch.childDropError({ items: [{ id: "A", sub: [{ id: "x" }] }] }, { items: [{ id: "A" }] }), /left out/);
  assert.match(ch.childDropError({ bomComponents: [{ code: "X", q: 1 }, { code: "X", q: 2 }] }, { bomComponents: [{ code: "X", q: 1 }] }), /code X/);
  assert.equal(ch.childDropError({ bomComponents: [{ code: "X", q: 1 }, { code: "X", q: 2 }] }, { bomComponents: [{ code: "X", q: 3 }, { code: "X", q: 4 }, { code: "Y" }] }), null);
  assert.match(ch.childDropError({ items: [{ q: 1 }, { q: 2 }] }, { items: [{ q: 3 }, { q: 4 }] }), /nothing to tell them apart/);
  // Round 3: a list of plain values the read does not show is not refused for that alone; lines (objects) are.
  assert.equal(ch.childDropError({ id: "x" }, { materials: ["m1"] }), null);
  assert.match(ch.childDropError({ id: "x" }, { materials: [{ code: "m1" }] }), /cannot read back/);
});

test("re-review should-fix: an AI write to a settings object is deep-merged and may never lose a field or an entry", () => {
  const stored = { rmDefault: "1300", rm: { FAB: "1310", FOAM: "1320" }, wip: "1400" };
  const merged = keep.deepMerge(stored, { rm: { FAB: "1311" } });
  assert.deepEqual(merged, { rmDefault: "1300", rm: { FAB: "1311", FOAM: "1320" }, wip: "1400" });
  assert.equal(keep.linesDropError(stored, merged, "", { keepKeys: true }), null);
  // A nested list sent short is refused (variants-config option lists).
  const variants = { fabrics: [{ code: "PC1" }, { code: "PC2" }], legs: ["L1", "L2"] };
  assert.match(keep.linesDropError(variants, keep.deepMerge(variants, { fabrics: [{ code: "PC1" }] }), "", { keepKeys: true }), /PC2/);
  assert.match(keep.linesDropError(variants, keep.deepMerge(variants, { legs: ["L1"] }), "", { keepKeys: true }), /L2/);
  // Replacing a group with a plain value is refused too.
  assert.match(keep.linesDropError(stored, keep.deepMerge(stored, { rm: "x" }), "", { keepKeys: true }), /replace/);
  assert.equal(keep.linesDropError(variants, keep.deepMerge(variants, { fabrics: [{ code: "PC2" }, { code: "PC1" }, { code: "PC3" }] }), "", { keepKeys: true }), null);
});

test("re-review should-fix: valuation can't be emptied and is high; duty / tax / fee / valuation are money", () => {
  const r = ch.matchRoute("PUT", "/api/dashboard/finance/valuation").route;
  assert.equal(r.tier, "high");
  for (const v of [null, 0, "", "0"]) assert.match(ch.changeRequestAllowed({ method: "PUT", path: "/api/dashboard/finance/valuation", body: { valuationRm: v } }).error ?? "", /must be sent with a value/, JSON.stringify(v));
  assert.equal(ch.changeRequestAllowed({ method: "PUT", path: "/api/dashboard/finance/valuation", body: { valuationRm: 12345 } }).ok, true);
  const route = ch.matchRoute("PUT", "/api/service-cases/x").route;
  for (const k of ["customsDuty", "importDuty", "taxRate", "handlingFee", "valuation"]) assert.equal(ch.callTier(route, { [k]: 1 }).tier, "high", k);
});

test("re-review: the bookkeeping allowance is per route + table (overrides name them); anything else still makes the route never", () => {
  const json = JSON.parse(readFileSync("src/api/lib/mcp-write-catalog.json", "utf8"));
  const by = (m, p) => json.routes.find((r) => r.method === m && r.path === p);
  // No blanket allowance for kv_config / announcement_acks / goods_in_transit / rack_items / worker_tokens.
  const gen = readFileSync("scripts/gen-mcp-write-catalog.mjs", "utf8").match(/const DERIVED_TABLE = (\/.+\/);/)[1];
  for (const t of ["kv_config", "announcement_acks", "goods_in_transit", "rack_items", "worker_tokens", "push_subscriptions"]) assert.doesNotMatch(t, new RegExp(gen.slice(1, -1)), t);
  assert.equal(by("POST", "/api/announcements/:id/remind").tier, "never");
  assert.deepEqual(by("POST", "/api/grn").deletesRows.allowed, ["goods_in_transit"]);
  assert.notEqual(by("POST", "/api/grn").tier, "never");
  // An override can only clear the tables it names: a new table makes the route never, at run time too.
  const so = { ...by("PUT", "/api/sales-orders/:id") };
  assert.equal(so.tier, "high");
  assert.deepEqual(so.deletesRows.allowed, ["fg_units", "job_cards", "production_orders"]);
  assert.equal(ch.enforceCatalogRoute(so).tier, "high");
  assert.equal(ch.enforceCatalogRoute({ ...so, deletesRows: { ...so.deletesRows, tables: [...so.deletesRows.tables, "invoices"], unallowed: [...so.deletesRows.unallowed, "invoices"], replacesOwnLines: false } }).tier, "never");
  const ov = JSON.parse(readFileSync("src/api/lib/mcp-write-overrides.json", "utf8")).routes;
  for (const [k, o] of Object.entries(ov)) if (o.allowDelete) assert.match(o.allowDelete.why, /^(own lines|internal recompute|rollback of its own create|the ERP clears|lines of the new record it creates|upsert)/, k);
});

test("re-review reopen: every feature except delete — high (or normal) with the keep-lines rule; the real deletes stay never", () => {
  const high = [
    ["PUT", "/api/sales-orders/:id"], ["PUT", "/api/consignment-orders/:id"], ["PUT", "/api/delivery-orders/:id"], ["POST", "/api/workers"], ["POST", "/api/worker-penalties"],
    ["POST", "/api/accounting/payment-vouchers/:id/restate"], ["POST", "/api/accounting/other-party-payments/:paymentNo/restate"],
    ["POST", "/api/supplier-payments/:paymentNo/void"], ["POST", "/api/supplier-payments/:paymentNo/lifecycle"], ["POST", "/api/accounting/purchase-credit-notes/:id/void"], ["POST", "/api/accounting/payment-vouchers/:id/confirm-bank"],
    ["POST", "/api/grn/:id/cancel"], ["POST", "/api/credit-notes"], ["POST", "/api/accounting/coa/rename"], ["POST", "/api/working-hour-entries/bulk"],
    ["POST", "/api/workers/:id/salary-history"], ["POST", "/api/payroll-hour-deductions"], ["POST", "/api/payroll-hour-deductions/auto-from-punch"], ["POST", "/api/payroll-hour-deductions/settle-period"], ["POST", "/api/payslips"],
    ["POST", "/api/delivery-orders/packing-list-first"], ["POST", "/api/consignment-notes/:id/return"], ["PUT", "/api/workers/:id"],
  ];
  const json = JSON.parse(readFileSync("src/api/lib/mcp-write-catalog.json", "utf8"));
  const by = (m, p) => json.routes.find((r) => r.method === m && r.path === p);
  for (const [m, p] of high) assert.equal(by(m, p)?.tier, "high", `${m} ${p}`);
  for (const [m, p] of [["POST", "/api/planning/proposals/generate"], ["PATCH", "/api/mail-center/threads/:id"]]) assert.equal(by(m, p)?.tier, "normal", `${m} ${p}`);
  assert.equal(by("POST", "/api/agents/run-now")?.tier, "never", "run-now emails, calls an outside AI and deletes proposals: never (review of #1772)");
  for (const [m, p] of [["POST", "/api/accounting/fixed-assets/depreciation-undo"], ["POST", "/api/supplier-payments/un-knock"], ["POST", "/api/accounting/bank-reco/unmatch"], ["POST", "/api/admin/archive/run"], ["POST", "/api/admin/rebuild-all-pos"], ["POST", "/api/org-chart/auto-wire-production"]]) {
    assert.equal(by(m, p)?.tier, "never", `${m} ${p}`);
  }
  assert.doesNotMatch(by("PUT", "/api/workers/:id").reason, /rewrites its own lines \(outsource/);
  // The keep-lines rule on a reopened whole-record edit.
  assert.match(ch.childDropError({ items: [{ id: "soi-1" }, { id: "soi-2" }] }, { items: [{ id: "soi-1" }] }), /drop ID ending soi2/);
});

test("re-review nit: the delete scan ignores comments", () => {
  const gen = readFileSync("scripts/gen-mcp-write-catalog.mjs", "utf8");
  assert.match(gen, /const t = stripComments\(t0\);/);
  const strip = new Function(`return ${gen.match(/const stripComments = (\(t\) => [^\n]+);/)[1]}`)();
  assert.doesNotMatch(strip("// DELETE FROM wip_items\n/* DELETE FROM x */ const a = 1;"), /DELETE FROM/);
  assert.match(strip('db.prepare("DELETE FROM x WHERE y = ?") // tidy'), /DELETE FROM x/);
  assert.match(strip('fetch("https://example.test/a"); db.prepare("DELETE FROM z")'), /DELETE FROM z/);
});

// ── Round 3 of the #1753 review ─────────────────────────────────────────────
test("round 3 must-fix 1: a noClear field must be sent, with a value — {} or no body cannot clear the valuation", async () => {
  const at = (body) => ch.changeRequestAllowed({ method: "PUT", path: "/api/dashboard/finance/valuation", body });
  for (const body of [{}, undefined, null, { other: 1 }, [], "x"]) assert.equal(at(body).ok, false, JSON.stringify(body));
  for (const v of [null, undefined, 0, "", "0", " 0 ", "0.00", "null", false]) assert.match(at({ valuationRm: v }).error ?? "", /must be sent with a value/, JSON.stringify(v));
  assert.equal(at({ valuationRm: 12345 }).ok, true);
  // Through the tool too, and at run time (a stored proposal goes through the fence again).
  for (const body of [{}, undefined]) {
    const a = await attempt("propose_change", { method: "PUT", path: "/api/dashboard/finance/valuation", ...(body ? { body } : {}) });
    assert.equal(a.p.ok, false, JSON.stringify(body));
  }
  const run = await ch.runChange({ db: fakeDb(), read: async () => ({ status: 200, body: {} }), write: async () => ({ status: 200, body: {} }), can: async () => true, role: "SUPER_ADMIN", audit: async () => {} }, "c1", { name: "x", module: "dashboard", tier: "high", requests: [{ method: "PUT", path: "/api/dashboard/finance/valuation", body: {} }], docs: [], title: "" });
  assert.equal(run.ok, false);
});

test("round 3 must-fix 2: the bank statement import is never; an 'own lines' route always checks its lines against a read, :param or not", async () => {
  const json = JSON.parse(readFileSync("src/api/lib/mcp-write-catalog.json", "utf8"));
  const by = (m, p) => json.routes.find((r) => r.method === m && r.path === p);
  assert.equal(by("POST", "/api/accounting/bank-reco/import-session").tier, "never");
  const bank = await attempt("propose_change", { method: "POST", path: "/api/accounting/bank-reco/import-session", body: { accountCode: "1000", month: "2026-11", lines: [] } });
  assert.equal(bank.p.ok, false);
  // Every own-lines route has a read-back spec, or it is never (generator) and refused at run time (mcp-change.ts) even if the JSON said high.
  for (const r of json.routes.filter((x) => /^own lines/i.test(x.allowDelete?.why ?? ""))) {
    if (!r.allowDelete.ownLines) assert.equal(r.tier, "never", `${r.method} ${r.path}`);
    else assert.ok(r.allowDelete.ownLines.read && r.allowDelete.ownLines.body && r.allowDelete.ownLines.key.length, `${r.method} ${r.path}`);
  }
  assert.equal(by("POST", "/api/supplier-payments/:paymentNo/restate").tier, "high", "reads its lines back from the payments list (owner 2026-12-22)");
  // An official receipt now reads its lines back from the receipts list (mcp-gaps 2026-12-16), like a payment voucher.
  assert.equal(by("POST", "/api/accounting/official-receipts/:id/restate").tier, "high");
  assert.equal(by("POST", "/api/accounting/official-receipts/:id/restate").allowDelete.ownLines.read, "/api/accounting/official-receipts");
  const noRead = { ...by("POST", "/api/working-hour-entries/bulk"), tier: "high", allowDelete: { tables: ["working_hour_entries"], why: "own lines" } };
  assert.match(await ch.ownLinesError({ read: async () => ({ status: 200, body: { data: [] } }) }, noRead, {}, { entries: [] }), /cannot check the lines of this record/);
  // A POST with no :param (the working-hours bulk) is checked like any other.
  const day = "/api/working-hour-entries?workerId=w1&from=2026-12-10&to=2026-12-10";
  const reads = { [day]: [{ id: "e1", departmentCode: "SEW", category: "A", hours: 3 }, { id: "e2", departmentCode: "CUT", category: "", hours: 2 }] };
  const bulk = (entries, extra = {}) => attempt("propose_change", { method: "POST", path: "/api/working-hour-entries/bulk", body: { workerId: "w1", date: "2026-12-10", entries, ...extra } }, reads);
  for (const entries of [[], [{ departmentCode: "SEW", category: "A", hours: 4 }]]) assert.match((await bulk(entries)).p.text, /would drop/);
  assert.match((await bulk([], { attendanceId: "a1" })).p.text, /does not take "Attendance"/);
  const ok = await bulk([{ departmentCode: "SEW", category: "A", hours: 4 }, { departmentCode: "CUT", category: "", hours: 2 }, { departmentCode: "PACK", category: "", hours: 1 }]);
  assert.equal(ok.p.ok, true, ok.p.text);
  assert.equal(ok.p.tier, "high");
  // A line added in the ERP between the proposal and the Approve: checked again just before the write, nothing written.
  reads[day] = [...reads[day], { id: "e3", departmentCode: "UPH", category: "B", hours: 1 }];
  const { tokenId: _t, ...inApp } = ok.deps;
  await wa.confirmPending(ok.deps, ok.p.confirmationId);
  const run = await wa.approveInApp(inApp, ok.p.confirmationId);
  assert.notEqual(run.status, 200);
  assert.equal(ok.writes.length, 0);
});

test("round 3 should-fix: the restates that were over-blocked now work against a read — and refuse a dropped or zeroed line", async () => {
  const opp = { "/api/accounting/other-party-payments": [{ paymentNo: "OP-1", lines: [{ billId: "b1", amountSen: 100 }, { billId: "b2", amountSen: 50 }] }] };
  const restate = (allocations) => attempt("propose_change", { method: "POST", path: "/api/accounting/other-party-payments/OP-1/restate", body: { date: "2026-12-01", ...(allocations ? { allocations } : {}) } }, opp);
  assert.match((await restate([{ billId: "b1", amountSen: 100 }])).p.text, /would drop b2/);
  assert.match((await restate([{ billId: "b1", amountSen: 100 }, { billId: "b2", amountSen: 0 }])).p.text, /would drop b2/);
  assert.match((await restate(undefined)).p.text, /would drop b1, b2/);
  assert.equal((await restate([{ billId: "b1", amountSen: 90 }, { billId: "b2", amountSen: 60 }])).p.ok, true);
  const pv = { "/api/accounting/payment-vouchers": [{ id: "pv1", lines: [{ accountCode: "6000", amountSen: 100 }] }] };
  const pvr = (lines) => attempt("propose_change", { method: "POST", path: "/api/accounting/payment-vouchers/pv1/restate", body: { date: "2026-12-01", lines } }, pv);
  assert.match((await pvr([])).p.text, /would drop 6000/);
  assert.equal((await pvr([{ accountCode: "6000", amountSen: 120, description: "x" }])).p.ok, true);
  // Not in the read-back (or the read fails): refused.
  assert.equal((await attempt("propose_change", { method: "POST", path: "/api/accounting/payment-vouchers/pv9/restate", body: { lines: [] } }, pv)).p.ok, false);
});

test("round 3 should-fix: rows matched by code keep their own sub-lists; a list of plain ids is not refused for that alone", () => {
  assert.match(keep.linesDropError([{ code: "X", sub: [{ id: "s1" }] }], [{ code: "X", sub: [] }], "items"), /items\[code=X\]\.sub.*drop s1/);
  assert.match(keep.linesDropError([{ code: "X", sub: [{ id: "s1" }] }], [{ code: "X" }], "items"), /left out/);
  assert.match(keep.linesDropError([{ code: "X", sub: [{ id: "a" }] }, { code: "X", sub: [{ id: "b" }] }], [{ code: "X", sub: [{ id: "a" }] }, { code: "X", sub: [] }], "items"), /drop b/);
  assert.equal(keep.linesDropError([{ code: "X", sub: [{ id: "s1" }] }], [{ code: "X", sub: [{ id: "s1" }, { id: "s2" }] }, { code: "Y" }], "items"), null);
  assert.equal(ch.hasObjArray(["a", "b"]), false);
  assert.equal(ch.hasObjArray({ x: [{ id: 1 }] }), true);
  assert.equal(ch.childDropError({}, { lineFgBatches: ["fb-1", "fb-2"] }), null);
  assert.match(ch.childDropError({ lineFgBatches: ["fb-1", "fb-2"] }, { lineFgBatches: ["fb-1"] }), /drop ID ending fb2/);
  assert.match(ch.childDropError({}, { items: [{ id: "l1" }] }), /cannot read back/);
});

test("round 3 should-fix: DELETE FROM ${table} is a delete unless the route's override names \"(dynamic)\"", () => {
  const gen = readFileSync("scripts/gen-mcp-write-catalog.mjs", "utf8");
  const dyn = new RegExp(gen.match(/const DEL_DYN = \/(.+)\/i;/)[1], "i");
  assert.match("db.prepare(`DELETE FROM ${table} WHERE org_id = ?`)", dyn);
  assert.doesNotMatch("db.prepare(`DELETE FROM wip_items WHERE id = ?`)", dyn);
  const json = JSON.parse(readFileSync("src/api/lib/mcp-write-catalog.json", "utf8"));
  const ov = JSON.parse(readFileSync("src/api/lib/mcp-write-overrides.json", "utf8")).routes;
  const dynRoutes = json.routes.filter((r) => r.deletesRows?.tables.includes("(dynamic)"));
  assert.ok(dynRoutes.length > 0);
  for (const r of dynRoutes) {
    const named = ov[`${r.method} ${r.path}`]?.allowDelete?.tables?.includes("(dynamic)");
    if (!named) assert.equal(r.tier, "never", `${r.method} ${r.path}`);
    else assert.ok(r.deletesRows.allowed.includes("(dynamic)"), `${r.method} ${r.path}`);
  }
  // The run-time floor: an unnamed dynamic delete makes the route never even if the JSON said normal.
  const so = { ...ch.matchRoute("PATCH", "/api/sales-orders/x/dates").route };
  assert.equal(ch.enforceCatalogRoute({ ...so, deletesRows: { ...so.deletesRows, unallowed: ["(dynamic)"], replacesOwnLines: false } }).tier, "never");
});

test("round 3 nit: deactivate statuses (RETIRED, BLOCKED, DISCONTINUED) are high on any route", async () => {
  const lorry = ch.matchRoute("PUT", "/api/lorries/l1").route;
  assert.equal(lorry.tier, "normal");
  for (const v of ["RETIRED", "BLOCKED", "DISCONTINUED", "SUSPENDED"]) assert.equal(ch.callTier(lorry, { status: v }).tier, "high", v);
  assert.equal(ch.callTier(lorry, { status: "ACTIVE" }).tier, "normal");
  const a = await attempt("propose_change", { method: "PUT", path: "/api/lorries/l1", body: { status: "RETIRED" } }, { "/api/lorries/l1": { id: "l1", status: "ACTIVE" } });
  assert.equal(a.p.ok, true, a.p.text);
  assert.equal(a.p.tier, "high");
});

test("round 4: the line check reads keys and amounts the way the route does — no trimming, amounts rounded", async () => {
  const O = ch.matchRoute("POST", "/api/accounting/other-party-payments/OP1/restate");
  const read = { read: async () => ({ status: 200, body: { success: true, data: [{ paymentNo: "OP1", lines: [{ billId: "B1", amountSen: 10 }, { billId: "B2", amountSen: 20 }] }] } }) };
  const opp = (allocations) => ch.ownLinesError(read, O.route, O.params, { allocations });
  // 0.4 rounds to 0 and the route skips the line (accounting.ts: Math.round, then amountSen > 0).
  for (const v of [0.4, "0.4", 0.49, -1, "x"]) assert.match(await opp([{ billId: "B1", amountSen: v }, { billId: "B2", amountSen: 20 }]), /would drop B1/, String(v));
  assert.equal(await opp([{ billId: "B1", amountSen: 0.5 }, { billId: "B2", amountSen: 20 }]), null);
  // " B1 " would be inserted as a new bill id and the real B1 deleted.
  for (const id of [" B1 ", "B1 ", "\tB1", "B1\n"]) assert.match(await opp([{ billId: id, amountSen: 10 }, { billId: "B2", amountSen: 20 }]), /spaces around it/, JSON.stringify(id));
  assert.match(await opp(["B1", { billId: "B2", amountSen: 20 }]), /list of lines/);
  assert.equal(await opp([{ billId: "B2", amountSen: 25 }, { billId: "B1", amountSen: 10 }]), null);
  // PV restate: the same rounding (validateDocLines) and no trimming of the account code.
  const P = ch.matchRoute("POST", "/api/accounting/payment-vouchers/pv1/restate");
  const pvRead = { read: async () => ({ status: 200, body: { success: true, data: [{ id: "pv1", lines: [{ accountCode: "6000", amountSen: 100 }] }] } }) };
  assert.match(await ch.ownLinesError(pvRead, P.route, P.params, { lines: [{ accountCode: "6000", amountSen: 0.4 }] }), /would drop 6000/);
  assert.match(await ch.ownLinesError(pvRead, P.route, P.params, { lines: [{ accountCode: " 6000", amountSen: 100 }] }), /spaces around it/);
  // Working hours: the route upper-cases the category (validateEntry), so "sofa" is the stored "SOFA" line.
  const W = ch.matchRoute("POST", "/api/working-hour-entries/bulk");
  const wRead = { read: async () => ({ status: 200, body: { success: true, data: [{ departmentCode: "SEW", category: "SOFA", hours: 2 }] } }) };
  assert.equal(await ch.ownLinesError(wRead, W.route, W.params, { workerId: "w1", date: "2026-12-10", entries: [{ departmentCode: "SEW", category: "sofa", hours: 3 }] }), null);
  assert.match(await ch.ownLinesError(wRead, W.route, W.params, { workerId: "w1", date: "2026-12-10", entries: [{ departmentCode: "SEW ", category: "SOFA", hours: 3 }] }), /spaces around it/);
  // keep-lines: never trimmed — a key with spaces around it is refused.
  assert.match(keep.linesDropError([{ id: "A" }], [{ id: " A" }], "items"), /spaces around it/);
  assert.match(keep.linesDropError([{ code: "X" }], [{ code: "X " }], "items"), /spaces around it/);
  assert.match(keep.linesDropError(["m1"], [" m1"], "materials"), /spaces around it/);
  assert.equal(keep.linesDropError([{ id: 7 }, { id: "B" }], [{ id: 7 }, { id: "B" }], "items"), null);
});

test("keep-lines id normalise: ids and codes compare with String() on both sides, like the handlers; spaces and rounding still refused", async () => {
  // A numeric id on file sent back as text (and the other way round) is the same line: grn.ts String(ex.id) === String(r.id).
  assert.equal(keep.linesDropError([{ id: 7 }, { id: 8 }], [{ id: "7" }, { id: "8" }], "items"), null);
  assert.equal(keep.linesDropError([{ id: "7" }], [{ id: 7, qty: 2 }], "items"), null);
  assert.equal(keep.linesDropError([{ code: 100 }, { code: 100 }], [{ code: "100" }, { code: 100 }], "items"), null);
  assert.equal(keep.linesDropError([1, 2], ["1", "2"], "ids"), null);
  assert.equal(ch.childDropError({ items: [{ id: 7, sub: [{ id: 1 }] }] }, { items: [{ id: "7", sub: [{ id: "1" }] }] }), null);
  // Still a drop when a line is left out.
  assert.match(keep.linesDropError([{ id: 7 }, { id: 8 }], [{ id: "7" }], "items"), /drop 8/);
  // Spaces around a key are still refused, at any level.
  assert.match(keep.linesDropError([{ id: 7 }], [{ id: " 7" }], "items"), /spaces around it/);
  assert.match(keep.linesDropError([{ id: "A", sub: [{ id: "x" }] }], [{ id: "A", sub: [{ id: "x\t" }] }], "items"), /spaces around it/);
  // A name with a trailing space is fine where name is not the key the rows are matched on.
  assert.equal(keep.linesDropError([{ id: "A", name: "Sofa" }], [{ id: "A", name: "Sofa " }], "items"), null);
  // ownLines (OPP restate): " B1 " and 0.4 are still refused; a numeric bill id sent as text passes.
  const O = ch.matchRoute("POST", "/api/accounting/other-party-payments/OP1/restate");
  const read = { read: async () => ({ status: 200, body: { success: true, data: [{ paymentNo: "OP1", lines: [{ billId: 41, amountSen: 10 }, { billId: "B1", amountSen: 20 }] }] } }) };
  const opp = (allocations) => ch.ownLinesError(read, O.route, O.params, { allocations });
  assert.equal(await opp([{ billId: "41", amountSen: 10 }, { billId: "B1", amountSen: 20 }]), null);
  assert.match(await opp([{ billId: "41", amountSen: 10 }, { billId: " B1 ", amountSen: 20 }]), /spaces around it/);
  assert.match(await opp([{ billId: "41", amountSen: 10 }, { billId: "B1", amountSen: 0.4 }]), /would drop B1/);
});
