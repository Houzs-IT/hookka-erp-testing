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
    ["POST", "/api/production-folders/f1/remove-jcs"],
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
  /^sign-in, passwords and sessions$/,
  /^the AI connector's own settings and sign-in/,
  /^the generic settings store also holds the AI connector's own switches/,
  /^file upload: a binary file body/,
  /^worker phone app \(worker PIN token\)/,
  /^internal job \(cron \/ service\)/,
  /^no-login \/ device \/ webhook route/,
  /^machine-to-machine hook/,
  /^the ERP's own in-app AI assistant chat/,
  /^a typing-presence signal/,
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
  assert.match(p.summary, /approved minutes: 90 -> 60/);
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
  const lv = await wa.proposeChange(h.deps(db), "approve", { kind: "leave", id: "lv-1" });
  assert.equal(lv.ok, true, lv.text);
  await wa.confirmPending(h.deps(db), lv.confirmationId);
  assert.deepEqual(h.writes[0].body, { status: "APPROVED", approvedBy: "Lim Wei" });
  // The AI cannot set approvedBy itself through propose_change.
  const forged = await wa.proposeChange(h.deps(db), "propose_change", { method: "PUT", path: "/api/leaves/lv-1", body: { status: "APPROVED", approvedBy: "Boss" } });
  assert.equal(forged.ok, false);
  const po = await wa.proposeChange(h.deps(db), "approve", { kind: "purchase_order", id: "PO-2612-001" });
  assert.equal(po.ok, true, po.text);
  await wa.confirmPending(h.deps(db), po.confirmationId);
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
  assert.match(p.summary, /Add public holiday 2026-12-25 \(Christmas\)/);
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
