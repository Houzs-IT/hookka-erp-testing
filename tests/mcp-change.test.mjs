// ---------------------------------------------------------------------------
// mcp-change.test.mjs — AI Connector round 5 (owner 2026-12-13): every write
// route through the catalog, module + high-risk switches, before -> after,
// high risk waits for the person's Approve in Hookka, audit row per document.
// One block per tier (normal / high / never) plus each named tool's own checks.
// ---------------------------------------------------------------------------
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";

const actions = await import("../src/api/lib/mcp-actions.ts");
const inner = await import("../src/api/lib/mcp-inner.ts");
const wa = await import("../src/api/lib/mcp-write-actions.ts");
const ch = await import("../src/api/lib/mcp-change.ts");
const wr = await import("../src/api/lib/mcp-change-wrappers.ts");
const rd = await import("../src/api/lib/mcp-round5-read.ts");

import { fakeDb } from "./_mcp-fake-db.mjs";

const on = (db, key) => db.kv.set(key, JSON.stringify({ enabled: true }));
async function switchOn(db, ...mods) {
  await actions.setActionsEnabled(db, true, "admin");
  for (const m of mods) {
    if (m.endsWith("!")) on(db, ch.moduleSwitchKey(m.slice(0, -1), true));
    else on(db, ch.moduleSwitchKey(m, false));
  }
}

const SO = () => ({
  id: "so-1",
  companySOId: "SO-2612-001",
  customerName: "Ikea",
  status: "CONFIRMED",
  customerDeliveryDate: "2026-12-20",
  hookkaExpectedDD: "2026-12-15",
  hubId: "hub-1",
  totalSen: 200000,
  items: [
    { id: "li-1", lineNo: 1, productCode: "BF-1", quantity: 1, basePriceSen: 100000, unitPriceSen: 100000, lineTotalSen: 100000 },
    { id: "li-2", lineNo: 2, productCode: "BF-2", quantity: 2, basePriceSen: 50000, unitPriceSen: 50000, lineTotalSen: 100000 },
  ],
});
const PROD = () => ({
  id: "pr-1",
  poNo: "SO-2612-001-01",
  status: "IN_PROGRESS",
  targetEndDate: "2026-12-10",
  salesOrderId: "so-1",
  companySOId: "SO-2612-001",
  customerName: "Ikea",
  productCode: "BF-1",
  jobCards: [
    { id: "jc-1", departmentCode: "FAB_CUT", status: "COMPLETED", completedDate: "2026-12-01", dueDate: "2026-12-02" },
    { id: "jc-2", departmentCode: "UPHOLSTERY", status: "WAITING", dueDate: "2026-12-06", distributedAt: null },
    { id: "jc-3", departmentCode: "PACKING", status: "WAITING", dueDate: "2026-12-08", distributedAt: "2026-12-03T01:00:00Z" },
  ],
});
const CASE = () => ({ id: "sc-1", caseNo: "SC-2612-004", status: "OPEN", customerName: "Ikea", issueDescription: "Torn", responsibleUnit: null, preventionStatus: "PENDING" });
const PURCH = () => ({ id: "po-9", poNo: "PO-2612-009", status: "SUBMITTED", supplierName: "Acme", supplierDate1: "2026-12-05", supplierDate2: null, supplierDate3: null, supplierDate4: null });

/** The ERP, faked: GETs as the person, writes with the route's own permission gate, state that changes. */
function fakeErp({ perms = ["*"], role = "STAFF" } = {}) {
  const st = { so: SO(), prod: PROD(), kase: CASE(), purch: PURCH(), cpPrice: 120000, deleted: false };
  const writes = [];
  const audits = [];
  const has = (r, a) => perms.includes("*") || perms.includes(`${r}:${a}`);
  const deps = (db) => ({
    db,
    tokenId: "t1",
    userId: "u1",
    userName: "Lim Wei",
    role,
    now: () => Date.parse("2026-12-13T02:00:00Z"),
    can: async (r, a) => has(r, a),
    read: async (path, query) => {
      if (path === "/api/sales-orders/so-1") return { status: 200, body: { success: true, data: st.so, datesLockReason: null, linkedPOs: [{ id: "pr-1", poNo: st.prod.poNo, status: st.prod.status, targetEndDate: st.prod.targetEndDate, itemCategory: "BEDFRAME" }] } };
      if (path === "/api/production-orders/pr-1") return { status: 200, body: { success: true, data: st.prod } };
      if (path === "/api/service-cases/sc-1") return { status: 200, body: { success: true, data: st.kase } };
      if (path === "/api/purchase-orders/po-9") return { status: 200, body: { success: true, data: st.purch } };
      if (path === "/api/fabrics/fab-1") return st.deleted ? { status: 404, body: {} } : { status: 200, body: { success: true, data: { id: "fab-1", code: "F1", name: "Linen" } } };
      if (path === "/api/customers") return { status: 200, body: { success: true, data: [{ id: "cust-1", code: "IKEA", name: "Ikea", deliveryHubs: [{ id: "hub-1", code: "KL", shortName: "KL", isDefault: true }] }] } };
      if (path === "/api/customer-products") return { status: 200, body: { success: true, data: [{ id: "cp-1", productCode: "BF-1", productName: "Bed", basePriceSen: st.cpPrice, price1Sen: null, category: "BEDFRAME" }] } };
      if (path === "/api/products") return { status: 200, body: { success: true, data: [{ id: "p-1", code: "BF-1", name: "Bed", category: "BEDFRAME" }] } };
      if (path.startsWith("/api/customer-products/price-for/")) return { status: 200, body: { success: true, data: { basePriceSen: 120000 } } };
      if (path === "/api/search") {
        const q = String(query?.q ?? "");
        const groups = [
          { kind: "sales_order", items: [{ id: "so-1", label: "SO-2612-001" }] },
          { kind: "production_order", items: [{ id: "pr-1", label: "SO-2612-001-01" }] },
          { kind: "service_case", items: [{ id: "sc-1", label: "SC-2612-004" }] },
          { kind: "purchase_order", items: [{ id: "po-9", label: "PO-2612-009" }] },
        ].map((g) => ({ ...g, items: g.items.filter((i) => i.label === q) }));
        return { status: 200, body: { data: { groups } } };
      }
      return { status: 404, body: { error: "not found" } };
    },
    write: async (actionId, req) => {
      writes.push({ actionId, ...req });
      const gate = { "/api/sales-orders/so-1/dates": ["sales-orders", "update"], "/api/production-orders/pr-1": ["production-orders", "update"], "/api/fabrics/fab-1": ["fabrics", "delete"] };
      const g = gate[req.path];
      if (g && !has(...g)) return { status: 403, body: { success: false, error: "Forbidden", missingPermission: g.join(":") } };
      if (req.path === "/api/sales-orders/so-1/dates") Object.assign(st.so, req.body);
      else if (req.path === "/api/production-orders/pr-1") {
        if (req.body.targetEndDate) st.prod.targetEndDate = req.body.targetEndDate;
        if (req.body.jobCardId) st.prod.jobCards.find((j) => j.id === req.body.jobCardId).dueDate = req.body.dueDate;
      } else if (req.path === "/api/service-cases/sc-1") Object.assign(st.kase, req.body);
      else if (req.path === "/api/service-cases/sc-1/status") st.kase.status = req.body.status;
      else if (req.path === "/api/purchase-orders/po-9/supplier-date") st.purch[`supplierDate${req.body.slot}`] = req.body.date;
      else if (req.path === "/api/customer-products/cp-1/prices") st.cpPrice = req.body.basePriceSen;
      else if (req.path === "/api/fabrics/fab-1" && req.method === "DELETE") st.deleted = true;
      else if (req.path === "/api/sales-orders" && req.method === "POST") return { status: 201, body: { success: true, data: { id: "so-new", companySOId: "SO-2612-050" } } };
      return { status: 200, body: { success: true } };
    },
    auditEntry: async (e) => audits.push(e),
  });
  return { st, writes, audits, deps };
}

async function propose(erp, db, tool, args) {
  return wa.proposeChange(erp.deps(db), tool, args);
}
const confirm = (erp, db, cid) => wa.confirmPending(erp.deps(db), cid);
/** The person's Approve in Hookka (routes/mcp-admin.ts): their session, no AI token. */
const approveInApp = (erp, db, id, userId = "u1") => {
  const { tokenId: _t, ...d } = erp.deps(db);
  return wa.approveInApp({ ...d, userId }, id);
};

test("a customer code Hookka refuses is told to the AI at once, not after the person's Approve", async () => {
  const customers = [{ id: "c-1", code: "300-H", name: "Example One" }, { id: "c-2", code: "OLD", name: "Example Two" }];
  let reads = 0;
  const ask = (method, path, body, params = {}, status = 200) =>
    ch.customerCodeError(async () => (reads++, { status, body: { success: true, data: customers } }), { method, path }, params, body);
  const add = (body) => ask("POST", "/api/customers", body);
  const wrong = await add({ name: "CUSTOMER", code: "CUSTOMER", customerStage: "POTENTIAL" });
  assert.match(wrong.error, /must look like "300-X".*Example: 300-CASH/);
  assert.deepEqual(wrong.ai.codesInUse, ["300-H", "OLD"]);
  assert.match((await add({ name: "x", code: "300-H" })).error, /^The code 300-H already belongs to Example One/);
  assert.match((await add({ name: "x" })).error, /required/);
  assert.equal(await add({ name: "x", customerStage: "Potential" }), null);
  assert.equal(await add({ name: "x", code: "300-CASH" }), null);
  // an edit
  const edit = (body, id = "c-2") => ask("PUT", "/api/customers/:id", body, { id });
  assert.equal(await edit({ code: "OLD", phone: "1" }), null);
  assert.match((await edit({ code: "NEW" })).error, /300-X/);
  reads = 0;
  assert.equal(await edit({ phone: "1" }), null);
  assert.equal(await ask("POST", "/api/suppliers", { code: "x" }), null);
  assert.equal(reads, 0, "nothing is read when no customer code is given");
  assert.match((await ask("POST", "/api/customers", { code: "CUSTOMER" }, {}, 503)).error, /300-X/, "the form is checked also when the list cannot be read");
});

test("propose_change stops at the wrong customer code", async () => {
  const r = await ch.buildGenericChange(
    { read: async () => ({ status: 200, body: { success: true, data: [] } }), can: async () => true, role: "SUPER_ADMIN" },
    { method: "POST", path: "/api/customers", body: { name: "CUSTOMER", code: "CUSTOMER" } },
  );
  assert.deepEqual([r.ok, r.status], [false, 400]);
  assert.match(r.error, /300-CASH/);
});

// ── the catalog ─────────────────────────────────────────────────────────────

test("catalog: generated from the source, up to date, every route tiered", () => {
  const out = execFileSync(process.execPath, ["scripts/gen-mcp-write-catalog.mjs", "--check"], { encoding: "utf8" });
  assert.match(out, /up to date/);
  assert.ok(ch.CATALOG.length > 700, `only ${ch.CATALOG.length} routes`);
  for (const r of ch.CATALOG) assert.ok(["normal", "high", "never"].includes(r.tier), `${r.method} ${r.path}`);
});

test("catalog tiers: money and access are high; deletes, sign-in, uploads, the connector itself are never", () => {
  const tier = (m, p) => ch.matchRoute(m, p)?.route.tier;
  assert.equal(tier("DELETE", "/api/fabrics/fab-1"), "never");
  assert.equal(tier("PUT", "/api/service-cases/sc-1/status"), "normal");
  assert.equal(tier("PATCH", "/api/sales-orders/so-1/dates"), "normal");
  assert.equal(tier("POST", "/api/mcp-admin/admin/actions"), "never");
  assert.equal(tier("POST", "/api/auth/login"), "never");
  assert.ok(ch.CATALOG.filter((r) => r.module === "users" && r.tier !== "never").every((r) => r.tier === "high"));
  assert.ok(ch.CATALOG.filter((r) => /payslip|payroll/.test(r.path) && r.tier !== "never").every((r) => r.tier === "high"));
});

test("matchRoute: the most literal route wins over a :param one", () => {
  const hit = ch.matchRoute("PATCH", "/api/sales-orders/so-1/dates");
  assert.equal(hit.route.path, "/api/sales-orders/:id/dates");
  assert.equal(hit.params.id, "so-1");
  assert.equal(ch.matchRoute("GET", "/api/sales-orders/so-1"), null);
});

test("write fence: only catalogued non-never routes arm; unknown and identity keys refused", () => {
  assert.equal(inner.isAllowlisted("PATCH", "/api/sales-orders/so-1/dates"), true);
  assert.equal(inner.isAllowlisted("POST", "/api/mcp-admin/admin/actions"), false);
  assert.equal(inner.isAllowlisted("POST", "/api/auth/login"), false);
  assert.equal(ch.changeRequestAllowed({ method: "PATCH", path: "/api/sales-orders/so-1/dates", body: { customerDeliveryDate: "2026-12-30" } }).ok, true);
  assert.equal(ch.changeRequestAllowed({ method: "PATCH", path: "/api/sales-orders/so-1/dates", body: { evil: 1 } }).ok, false);
  assert.equal(ch.changeRequestAllowed({ method: "PATCH", path: "/api/sales-orders/so-1/dates", body: { orgId: "x" } }).ok, false);
});

// ── tier: normal ────────────────────────────────────────────────────────────

test("normal: off until the main switch AND the module switch are on", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  const args = { method: "PATCH", path: "/api/sales-orders/so-1/dates", body: { customerDeliveryDate: "2026-12-30" } };
  assert.equal((await propose(erp, db, "propose_change", args)).status, 403);
  await actions.setActionsEnabled(db, true, "admin");
  const r = await propose(erp, db, "propose_change", args);
  assert.equal(r.status, 403);
  assert.match(r.text, /Sales Orders.*switched off/);
  on(db, ch.moduleSwitchKey("sales-orders", false));
  assert.equal((await propose(erp, db, "propose_change", args)).ok, true);
});

test("normal: propose writes nothing, shows before -> after; confirm writes once, as the person, and audits before/after", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  await switchOn(db, "sales-orders");
  const p = await propose(erp, db, "propose_change", { method: "PATCH", path: "/api/sales-orders/so-1/dates", body: { customerDeliveryDate: "2026-12-30" } });
  assert.equal(p.ok, true);
  assert.equal(erp.writes.length, 0);
  assert.match(p.summary, /Customer delivery date: 20\/12\/2026 -> 30\/12\/2026/);
  const o = await confirm(erp, db, p.confirmationId);
  assert.equal(o.ok, true, o.text);
  assert.equal(erp.writes.length, 1);
  assert.equal(erp.writes[0].actionId, p.confirmationId);
  assert.equal(erp.audits.length, 1);
  const a = erp.audits[0];
  assert.equal(a.resourceId, "so-1");
  assert.equal(a.before.customerDeliveryDate, "2026-12-20");
  assert.equal(a.after.customerDeliveryDate, "2026-12-30");
  assert.equal(a.after.via, "ai-connector");
  assert.equal(a.after.confirmationId, p.confirmationId);
  assert.equal((await confirm(erp, db, p.confirmationId)).status, 404, "single use");
});

test("normal: the person's own permission decides, at propose and again at the route", async () => {
  const db = fakeDb();
  const erp = fakeErp({ perms: ["sales-orders:read"] });
  await switchOn(db, "sales-orders");
  const p = await propose(erp, db, "propose_change", { method: "PATCH", path: "/api/sales-orders/so-1/dates", body: { customerDeliveryDate: "2026-12-30" } });
  assert.equal(p.ok, false);
  assert.equal(p.status, 403);
  assert.equal(erp.writes.length, 0);
});

test("normal: a record changed after the proposal is not overwritten", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  await switchOn(db, "sales-orders");
  const p = await propose(erp, db, "propose_change", { method: "PATCH", path: "/api/sales-orders/so-1/dates", body: { customerDeliveryDate: "2026-12-30" } });
  erp.st.so.customerDeliveryDate = "2026-12-25";
  const o = await confirm(erp, db, p.confirmationId);
  assert.equal(o.status, 409);
  assert.match(o.text, /changed after you saw it/);
  assert.equal(erp.writes.length, 0);
});

test("normal: switched off between propose and confirm = not done", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  await switchOn(db, "sales-orders");
  const p = await propose(erp, db, "propose_change", { method: "PATCH", path: "/api/sales-orders/so-1/dates", body: { customerDeliveryDate: "2026-12-30" } });
  db.kv.set(ch.moduleSwitchKey("sales-orders", false), JSON.stringify({ enabled: false }));
  const o = await confirm(erp, db, p.confirmationId);
  assert.equal(o.status, 403);
  assert.equal(erp.writes.length, 0);
});

test("normal: a very busy day does not stop a change", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  await switchOn(db, "sales-orders");
  for (let i = 0; i < 500; i++) db.rows.set(`x${i}`, { user_id: "u1", used_at: "2026-12-13T01:00:00.000Z" });
  const p = await propose(erp, db, "propose_change", { method: "PATCH", path: "/api/sales-orders/so-1/dates", body: { customerDeliveryDate: "2026-12-30" } });
  assert.equal((await confirm(erp, db, p.confirmationId)).status, 200);
});

// ── tier: high ──────────────────────────────────────────────────────────────

test("high: needs the module's HIGH switch", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  await switchOn(db, "service-cases");
  const r = await propose(erp, db, "propose_case_update", { number_or_id: "SC-2612-004", status: "CANCELLED" });
  assert.equal(r.status, 403);
  assert.match(r.text, /High-risk/);
});

test("high: the yes in chat does not write — it waits for the person's own Approve in Hookka, which writes once", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  await switchOn(db, "service-cases", "service-cases!");
  const p = await propose(erp, db, "propose_case_update", { number_or_id: "SC-2612-004", status: "CANCELLED" });
  assert.equal(p.ok, true, p.text);
  assert.equal(p.tier, "high");
  assert.match(p.summary, /high-risk change.*Approvals in Hookka and click Approve/);
  const first = await confirm(erp, db, p.confirmationId);
  assert.equal(first.status, 202);
  assert.match(first.text, /Approve in Hookka|own Approve/);
  assert.equal(erp.writes.length, 0);
  // the AI app cannot push it through: confirming again only repeats "waiting"
  const again = await confirm(erp, db, p.confirmationId);
  assert.equal(again.status, 202);
  assert.equal(erp.writes.length, 0);
  // someone else cannot approve it
  assert.equal((await approveInApp(erp, db, p.confirmationId, "u2")).status, 404);
  assert.equal(erp.writes.length, 0);
  // the person's Approve in Hookka runs it, once, through the same fence + audit
  const ok = await approveInApp(erp, db, p.confirmationId);
  assert.equal(ok.ok, true, ok.text);
  assert.ok(erp.writes.length >= 1);
  assert.ok(erp.writes.some((w) => w.path === "/api/service-cases/sc-1/status" && w.body.status === "CANCELLED"));
  assert.equal(erp.audits.at(-1).after.via, "ai-connector");
  const n = erp.writes.length;
  assert.equal((await approveInApp(erp, db, p.confirmationId)).status, 404, "single use");
  assert.equal((await confirm(erp, db, p.confirmationId)).status, 404);
  assert.equal(erp.writes.length, n);
});

test("high: rejected in Hookka = nothing written; switched off before the Approve = not done", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  await switchOn(db, "service-cases", "service-cases!");
  const a = await propose(erp, db, "propose_case_update", { number_or_id: "SC-2612-004", status: "CANCELLED" });
  await confirm(erp, db, a.confirmationId);
  const { rejectApproval, approvalsFor } = actions;
  assert.equal((await approvalsFor(db, "u1", Date.parse("2026-12-13T02:00:00Z"))).length, 1);
  assert.equal(await rejectApproval(db, a.confirmationId, "u1"), true);
  assert.equal((await approveInApp(erp, db, a.confirmationId)).status, 404);
  const b = await propose(erp, db, "propose_case_update", { number_or_id: "SC-2612-004", status: "CANCELLED" });
  await confirm(erp, db, b.confirmationId);
  db.kv.set(ch.moduleSwitchKey("service-cases", true), JSON.stringify({ enabled: false }));
  assert.equal((await approveInApp(erp, db, b.confirmationId)).status, 403);
  assert.equal(erp.writes.length, 0);
});

test("high: a named tool cannot lower a high route (case CANCELLED is high)", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  await switchOn(db, "service-cases");
  const r = await propose(erp, db, "propose_case_update", { number_or_id: "SC-2612-004", status: "CANCELLED" });
  assert.equal(r.status, 403);
  assert.match(r.text, /High-risk/);
});

// ── tier: never ─────────────────────────────────────────────────────────────

test("never: sign-in, the connector's own settings and unknown routes are refused at propose", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  await switchOn(db, "mcp-admin", "auth");
  for (const [method, path] of [["POST", "/api/mcp-admin/admin/actions"], ["POST", "/api/auth/login"], ["POST", "/api/no-such-thing"]]) {
    const r = await propose(erp, db, "propose_change", { method, path, body: {} });
    assert.equal(r.ok, false, `${method} ${path}`);
  }
  assert.equal(erp.writes.length, 0);
});

// ── named tools ─────────────────────────────────────────────────────────────

test("propose_so_dates: lists the production orders that move", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  await switchOn(db, "sales-orders");
  const p = await propose(erp, db, "propose_so_dates", { number_or_id: "SO-2612-001", hookka_expected_dd: "2026-12-18" });
  assert.equal(p.ok, true, p.text);
  assert.match(p.summary, /SO-2612-001-01 \(In progress\) target end 10\/12\/2026 -> 18\/12\/2026/);
  assert.match(p.summary, /Hookka delivery date: 15\/12\/2026 -> 18\/12\/2026/);
});

test("propose_production_date: a card already sent can be re-dated too; changes a card and the target end, two armed writes", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  await switchOn(db, "production-orders");
  const sent = await propose(erp, db, "propose_production_date", { production_order: "SO-2612-001-01", department: "PACKING", due_date: "2026-12-09" });
  assert.equal(sent.ok, true, sent.text);
  const p = await propose(erp, db, "propose_production_date", { production_order: "SO-2612-001-01", target_end_date: "2026-12-12", department: "UPHOLSTERY", due_date: "2026-12-07" });
  assert.equal(p.ok, true, p.text);
  assert.match(p.summary, /Upholstery due date: 06\/12\/2026 -> 07\/12\/2026/);
  const o = await confirm(erp, db, p.confirmationId);
  assert.equal(o.ok, true, o.text);
  assert.deepEqual(erp.writes.map((w) => w.actionId), [p.confirmationId, `${p.confirmationId}.1`]);
  assert.equal(erp.st.prod.targetEndDate, "2026-12-12");
  assert.equal(erp.audits[0].before.targetEndDate, "2026-12-10");
  assert.equal(erp.audits[0].after["UPHOLSTERY due date"], "2026-12-07");
});

test("propose_so_prices: reason required; shows unit price and order total", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  await switchOn(db, "sales-orders");
  assert.equal((await propose(erp, db, "propose_so_prices", { number_or_id: "SO-2612-001", lines: [{ line: "1", price: "900" }] })).status, 400);
  // A price is money: high tier (review 2026-12-15), so the module's HIGH switch is needed too.
  assert.match((await propose(erp, db, "propose_so_prices", { number_or_id: "SO-2612-001", lines: [{ line: "1", price: "900" }], reason: "agreed discount" })).text, /High-risk/);
  await switchOn(db, "sales-orders!");
  const p = await propose(erp, db, "propose_so_prices", { number_or_id: "SO-2612-001", lines: [{ line: "1", price: "900" }], reason: "agreed discount" });
  assert.equal(p.ok, true, p.text);
  assert.equal(p.tier, "high");
  assert.match(p.summary, /Line 1: unit price RM 1,000.00 -> RM 900.00/);
  assert.match(p.summary, /Order total -> RM 1,900.00/);
});

test("propose_customer_price: shows the price in force before -> after", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  await switchOn(db, "customer-products", "customer-products!");
  const p = await propose(erp, db, "propose_customer_price", { customer: "IKEA", product_code: "BF-1", price: "1300", effective_from: "2026-12-20" });
  assert.equal(p.ok, true, p.text);
  assert.equal(p.tier, "high", "customer prices are money");
  assert.match(p.summary, /Unit price: RM 1,200.00 -> RM 1,300.00/);
  assert.equal((await confirm(erp, db, p.confirmationId)).status, 202);
  assert.equal(erp.writes.length, 0);
  const o = await approveInApp(erp, db, p.confirmationId);
  assert.equal(o.ok, true, o.text);
  assert.equal(erp.st.cpPrice, 130000);
  assert.equal(erp.audits[0].before.basePriceSen, 120000);
});

test("propose_case_update: fields and status in order, status transition checked", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  await switchOn(db, "service-cases");
  assert.equal((await propose(erp, db, "propose_case_update", { number_or_id: "SC-2612-004", prevention_status: "MAYBE" })).status, 400);
  const p = await propose(erp, db, "propose_case_update", { number_or_id: "SC-2612-004", responsible_unit: "Production", status: "IN_PROGRESS" });
  assert.equal(p.ok, true, p.text);
  const o = await confirm(erp, db, p.confirmationId);
  assert.equal(o.ok, true, o.text);
  assert.deepEqual(erp.writes.map((w) => w.path), ["/api/service-cases/sc-1", "/api/service-cases/sc-1/status"]);
  assert.equal(erp.st.kase.responsibleUnit, "PRODUCTION");
  assert.equal(erp.st.kase.status, "IN_PROGRESS");
});

test("propose_po_supplier_date: next empty slot, never overwrites", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  await switchOn(db, "purchase-orders");
  assert.equal((await propose(erp, db, "propose_po_supplier_date", { number_or_id: "PO-2612-009", date: "2026-12-05" })).status, 400);
  const p = await propose(erp, db, "propose_po_supplier_date", { number_or_id: "PO-2612-009", date: "2026-12-09" });
  assert.equal(p.ok, true, p.text);
  assert.match(p.summary, /Revised date 2: \(empty\) -> 09\/12\/2026/);
  await confirm(erp, db, p.confirmationId);
  assert.equal(erp.st.purch.supplierDate2, "2026-12-09");
});

test("propose_sales_order: a DRAFT for the customer's default hub; the created number is reported and audited", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  await switchOn(db, "sales-orders", "sales-orders!");
  const p = await propose(erp, db, "propose_sales_order", { customer: "IKEA", items: [{ product_code: "BF-1", quantity: 2 }], customer_delivery_date: "2026-12-30" });
  assert.equal(p.ok, true, p.text);
  assert.equal(p.tier, "high", "a list of lines is high");
  assert.equal((await confirm(erp, db, p.confirmationId)).status, 202);
  const o = await approveInApp(erp, db, p.confirmationId);
  assert.equal(o.ok, true, o.text);
  assert.match(o.text, /Created SO-2612-050/);
  assert.equal(erp.writes[0].body.hubId, "hub-1");
  assert.equal(erp.audits[0].action, "create");
  assert.equal(erp.audits[0].resourceId, "so-new");
});

test("every named tool's routes are in the catalog and not never", () => {
  for (const [p, m] of [["PATCH", "/api/production-orders/x"], ["PATCH", "/api/sales-orders/x/dates"], ["POST", "/api/sales-orders"], ["POST", "/api/sales-orders/x/confirm"], ["POST", "/api/customer-products/x/prices"], ["PATCH", "/api/sales-orders/x/prices"], ["PUT", "/api/service-cases/x"], ["PUT", "/api/service-cases/x/status"], ["POST", "/api/purchase-orders/x/supplier-date"], ["POST", "/api/delivery-orders"]].map(([a, b]) => [a, b])) {
    const hit = ch.matchRoute(p, m);
    assert.ok(hit && hit.route.tier !== "never", `${p} ${m}`);
  }
  assert.deepEqual(Object.keys(wr.WRAPPERS).sort(), Object.keys(wr.WRAPPER_MODULE).sort());
});

// ── quick reads ─────────────────────────────────────────────────────────────

test("service_cases summary: open by age and unit", () => {
  const s = rd.summariseServiceCases(
    [
      { id: "a", caseNo: "SC-1", status: "OPEN", createdAt: "2026-12-01", customerName: "Ikea", responsibleUnit: "QC" },
      { id: "b", caseNo: "SC-2", status: "CLOSED", createdAt: "2026-11-01", closedAt: "2026-12-10", customerName: "Ikea" },
    ],
    "2026-12-13",
    "https://x",
    { customer: "", status: "" },
  );
  assert.equal(s.open, 1);
  assert.equal(s.openByAgeDays["8-30"], 1);
  assert.equal(s.openByResponsibleUnit.QC, 1);
  assert.equal(s.last30Days.closed, 1);
});

test("audit source: a write through an MCP token is logged as ai-connector", () => {
  const src = readFileSync(new URL("../src/api/lib/audit.ts", import.meta.url), "utf8");
  assert.match(src, /viaConnector\(c\) \? "ai-connector" : "ui"/);
  const ent = readFileSync(new URL("../src/api/lib/entity-audit.ts", import.meta.url), "utf8");
  assert.match(ent, /viaConnector\(c\) \? "ai-connector" : "ui"/);
});

test("high: confirm_action's answer gives the direct Approve link and the plain sentence (owner 2026-12-16)", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  await switchOn(db, "service-cases", "service-cases!");
  const p = await propose(erp, db, "propose_case_update", { number_or_id: "SC-2612-004", status: "CANCELLED" });
  const r = await wa.confirmPending({ ...erp.deps(db), origin: "https://erp.example" }, p.confirmationId);
  assert.equal(r.status, 202);
  assert.ok(r.text.includes("https://erp.example/settings/ai-connector#ai-approvals"), r.text);
  assert.ok(r.text.includes("Open this link and press Approve; nothing changes until you do."), r.text);
  assert.equal(erp.writes.length, 0, "still nothing written");
  // the badge count: one waiting for u1, none for anyone else; gone once rejected
  const now = erp.deps(db).now?.() ?? Date.now();
  assert.equal(await actions.waitingApprovalCount(db, "u1", now), 1);
  assert.equal(await actions.waitingApprovalCount(db, "u2", now), 0);
  assert.equal(await actions.rejectApproval(db, p.confirmationId, "u1"), true);
  assert.equal(await actions.waitingApprovalCount(db, "u1", now), 0);
  // no origin known: the path still goes in, never "undefined"
  const t = wa.awaitingApprovalText("Change X", undefined);
  assert.match(t, /"Open this link and press Approve; nothing changes until you do\. \/settings\/ai-connector#ai-approvals"/);
  assert.ok(!t.includes("undefined"));
  assert.ok(wa.awaitingApprovalText("X", "https://erp.example/").includes("https://erp.example/settings/ai-connector#ai-approvals"));
});

// ── Approve all / Reject all (owner 2026-12-16 redesign) ─────────────────────
test("bulk approve: own waiting rows only, each claimed + re-read + audited one by one, a stale row is refused", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  await switchOn(db, "service-cases", "service-cases!");
  const a = await propose(erp, db, "propose_case_update", { number_or_id: "SC-2612-004", status: "CANCELLED" });
  await confirm(erp, db, a.confirmationId);
  const b = await propose(erp, db, "propose_case_update", { number_or_id: "SC-2612-004", status: "CANCELLED" });
  await confirm(erp, db, b.confirmationId);
  // someone else's waiting change
  const theirs = await wa.proposeChange({ ...erp.deps(db), userId: "u2" }, "propose_case_update", { number_or_id: "SC-2612-004", status: "CANCELLED" });
  await wa.confirmPending({ ...erp.deps(db), userId: "u2" }, theirs.confirmationId);
  const { tokenId: _t, ...d } = erp.deps(db);
  const res = await wa.bulkDecide(d, "approve", [a.confirmationId, b.confirmationId, theirs.confirmationId, "mcpa_000000000000000000000000"]);
  const by = Object.fromEntries(res.map((r) => [r.id, r]));
  assert.equal(by[a.confirmationId].ok, true, by[a.confirmationId].message);
  // the first one cancelled the case, so the second one's before-read no longer matches: refused, not overwritten
  assert.equal(by[b.confirmationId].ok, false);
  assert.equal(by[b.confirmationId].status, 409);
  assert.equal(by[theirs.confirmationId].status, 404, "never someone else's row");
  assert.equal(by["mcpa_000000000000000000000000"].status, 404);
  assert.equal(erp.audits.filter((x) => x.after?.via === "ai-connector").length, 1, "one audit per row that ran");
  // u2's change is still waiting for u2
  assert.equal(await actions.waitingApprovalCount(db, "u2", d.now()), 1);
});

test("bulk reject: own rows only, nothing written", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  await switchOn(db, "service-cases", "service-cases!");
  const ids = [];
  for (let i = 0; i < 2; i++) {
    const p = await propose(erp, db, "propose_case_update", { number_or_id: "SC-2612-004", status: "CANCELLED" });
    await confirm(erp, db, p.confirmationId);
    ids.push(p.confirmationId);
  }
  const { tokenId: _t, ...d } = erp.deps(db);
  const res = await wa.bulkDecide({ ...d, userId: "u2" }, "reject", ids);
  assert.ok(res.every((r) => r.status === 404), "another person cannot reject them");
  const mine = await wa.bulkDecide(d, "reject", ids);
  assert.ok(mine.every((r) => r.ok));
  assert.equal(erp.writes.length, 0);
  assert.equal(await actions.waitingApprovalCount(db, "u1", d.now()), 0);
});

test("bulk approvals route: refuses AI tokens, Super Admin not needed, per-row results", () => {
  const admin = readFileSync("src/api/routes/mcp-admin.ts", "utf8");
  const route = admin.slice(admin.indexOf('app.post("/me/approvals/bulk"'), admin.indexOf("// ── Super Admin"));
  assert.match(route, /if \(viaAiToken\(c\)\) return c\.json\(\{ success: false[^}]*\}, 403\)/);
  assert.match(route, /bulkDecide\(/);
  assert.match(route, /approveOne\(c, id\)/, "each row runs the single Approve path (same audit)");
  assert.match(route, /uid\(c\)/);
  assert.ok(!/requireSuperAdmin/.test(route));
});

// ── Undo by reversal (owner 2026-12-16, PR B; lib/mcp-undo.ts) ───────────────
const undo = await import("../src/api/lib/mcp-undo.ts");
const NOW = Date.parse("2026-12-13T02:00:00Z");
const undoDeps = (erp, db, { userId = "u1", role = "STAFF", now = NOW } = {}) => {
  const d = erp.deps(db);
  return { db, read: d.read, can: d.can, role, userId, now: () => now };
};
async function aiMovedDate(erp, db) {
  await switchOn(db, "sales-orders");
  const p = await propose(erp, db, "propose_change", { method: "PATCH", path: "/api/sales-orders/so-1/dates", body: { customerDeliveryDate: "2026-12-30" } });
  assert.ok(p.confirmationId, p.text);
  const c = await confirm(erp, db, p.confirmationId);
  assert.equal(c.ok, true, c.text);
  return p.confirmationId;
}

test("undo: a change that ran is recorded with what Undo puts back; Undo waits for Approve, then puts it back as a NEW audited change", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  const cid = await aiMovedDate(erp, db);
  let list = await undo.listAiChanges(db, { userId: "u1", superAdmin: false }, "u1", NOW);
  assert.equal(list.length, 1);
  assert.equal(list[0].status, "open");
  assert.equal(list[0].canUndo, true);
  assert.match(list[0].putBack, /Customer delivery date: 20\/12\/2026/);
  const writesBefore = erp.writes.length;
  const u = await undo.proposeUndo(undoDeps(erp, db), cid);
  assert.equal(u.ok, true, u.text);
  assert.equal(erp.writes.length, writesBefore, "nothing runs until Approve");
  assert.equal(erp.st.so.customerDeliveryDate, "2026-12-30");
  // it waits in the person's Approvals, as a high-risk change
  const waiting = await actions.approvalsFor(db, "u1", NOW);
  assert.ok(waiting.some((r) => r.id === u.approvalId && actions.isWaitingApproval(r, NOW)));
  assert.equal(JSON.parse(db.rows.get(u.approvalId).payload_json).tier, "high");
  assert.equal(db.rows.get(u.approvalId).token_id, actions.IN_APP_TOKEN, "no AI token can confirm it");
  list = await undo.listAiChanges(db, { userId: "u1", superAdmin: false }, "u1", NOW);
  assert.equal(list[0].status, "undo_waiting");
  assert.equal(list[0].canUndo, false);
  assert.equal((await undo.proposeUndo(undoDeps(erp, db), cid)).status, 409, "not twice");
  // the person's Approve: runs the reverse, audited; the original stays
  const a = await approveInApp(erp, db, u.approvalId);
  assert.equal(a.ok, true, a.text);
  assert.equal(erp.st.so.customerDeliveryDate, "2026-12-20");
  assert.deepEqual(erp.writes.at(-1), { actionId: u.approvalId, method: "PATCH", path: "/api/sales-orders/so-1/dates", body: { customerDeliveryDate: "2026-12-20" } });
  assert.ok(!erp.writes.some((w) => w.method === "DELETE"), "never a delete");
  assert.equal(erp.audits.length, 2, "the original and the reverse each have their audit row");
  assert.equal(erp.audits[1].after.confirmationId, u.approvalId);
  list = await undo.listAiChanges(db, { userId: "u1", superAdmin: false }, "u1", NOW);
  assert.equal(list.length, 2);
  assert.deepEqual(list.map((r) => r.status).sort(), ["is_undo", "undone"]);
  assert.equal(list.find((r) => r.id === cid).status, "undone");
});

test("undo: refused when the record changed after the AI's change (stale), and again at Approve", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  const cid = await aiMovedDate(erp, db);
  erp.st.so.customerDeliveryDate = "2027-01-05";
  const u = await undo.proposeUndo(undoDeps(erp, db), cid);
  assert.equal(u.ok, false);
  assert.equal(u.status, 409);
  assert.match(u.text, /changed after the AI's change/);
  // changed between Undo and Approve: runChange's own stale re-read refuses it
  erp.st.so.customerDeliveryDate = "2026-12-30";
  const u2 = await undo.proposeUndo(undoDeps(erp, db), cid);
  assert.equal(u2.ok, true, u2.text);
  erp.st.so.customerDeliveryDate = "2027-02-01";
  const n = erp.writes.length;
  const a = await approveInApp(erp, db, u2.approvalId);
  assert.equal(a.ok, false);
  assert.equal(a.status, 409);
  assert.equal(erp.writes.length, n);
});

test("undo: 7-day window; only the person who made it or a Super Admin", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  const cid = await aiMovedDate(erp, db);
  const late = await undo.proposeUndo(undoDeps(erp, db, { now: NOW + 8 * 86_400_000 }), cid);
  assert.equal(late.status, 410);
  assert.match(late.text, /Undo window passed/);
  const lateList = await undo.listAiChanges(db, { userId: "u1", superAdmin: false }, "u1", NOW + 8 * 86_400_000);
  assert.equal(lateList[0].status, "window_passed");
  // another staff member: as if it did not exist
  assert.equal((await undo.proposeUndo(undoDeps(erp, db, { userId: "u2" }), cid)).status, 404);
  const theirs = await undo.listAiChanges(db, { userId: "u2", superAdmin: false }, "u2", NOW);
  assert.equal(theirs.length, 0);
  // a Super Admin may; it waits in the Super Admin's own Approvals
  const all = await undo.listAiChanges(db, { userId: "sa", superAdmin: true }, null, NOW);
  assert.equal(all[0].canUndo, true);
  const sa = await undo.proposeUndo(undoDeps(erp, db, { userId: "sa", role: "SUPER_ADMIN" }), cid);
  assert.equal(sa.ok, true, sa.text);
  assert.equal(db.rows.get(sa.approvalId).user_id, "sa");
});

test("undo: what cannot be put back says so (a create, a list of lines, several steps) — never a delete", () => {
  const base = { name: "propose_change", module: "sales-orders", tier: "normal", title: "x" };
  const doc = { resource: "sales-orders", id: "so-1", number: "SO-1", readPath: "/api/sales-orders/so-1", fields: [{ label: "customerDeliveryDate", get: "customerDeliveryDate", intended: "2026-12-30", before: "2026-12-20" }] };
  const req = { method: "PATCH", path: "/api/sales-orders/so-1/dates", body: { customerDeliveryDate: "2026-12-30" } };
  assert.ok("plan" in undo.undoPlanFor({ ...base, requests: [req], docs: [doc] }));
  const create = undo.undoPlanFor({ ...base, requests: [{ method: "POST", path: "/api/sales-orders", body: {} }], docs: [{ ...doc, createdBy: { request: 0, idAt: "id", numberAt: "id", readPath: "" } }] });
  assert.match(create.reason, /created a record — nothing is deleted/);
  assert.match(undo.undoPlanFor({ ...base, requests: [req, req], docs: [doc] }).reason, /several steps/);
  const lines = { ...doc, fields: [{ label: "items", get: "items", intended: [{ id: "a" }], before: [{ id: "a" }, { id: "b" }] }] };
  assert.match(undo.undoPlanFor({ ...base, requests: [{ ...req, body: { items: [{ id: "a" }] } }], docs: [lines] }).reason, /lines or a list/);
  assert.match(undo.undoPlanFor({ ...base, undoOf: "mcpa_x", requests: [req], docs: [doc] }).reason, /already an undo|This is an undo/);
  const unknown = { ...doc, fields: [{ ...doc.fields[0], before: undefined }] };
  assert.match(undo.undoPlanFor({ ...base, requests: [req], docs: [unknown] }).reason, /not known/);
});

test("undo: an undo needs the switches the original needed; main switch off = refused", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  const cid = await aiMovedDate(erp, db);
  db.kv.set(ch.moduleSwitchKey("sales-orders", false), JSON.stringify({ enabled: false }));
  assert.equal((await undo.proposeUndo(undoDeps(erp, db), cid)).status, 403);
  db.kv.set(ch.moduleSwitchKey("sales-orders", false), JSON.stringify({ enabled: true }));
  // normal-tier original: the module's high-risk switch is NOT needed to undo it
  const u = await undo.proposeUndo(undoDeps(erp, db), cid);
  assert.equal(u.ok, true, u.text);
  await actions.setActionsEnabled(db, false, "admin");
  const a = await approveInApp(erp, db, u.approvalId);
  assert.equal(a.ok, false);
  assert.equal(a.status, 403);
});

test("undo routes: session only (AI tokens refused), own list for staff, audit on request", () => {
  const admin = readFileSync("src/api/routes/mcp-admin.ts", "utf8");
  const list = admin.slice(admin.indexOf('app.get("/me/ai-changes"'), admin.indexOf('app.post("/me/ai-changes/:id/undo"'));
  assert.match(list, /if \(viaAiToken\(c\)\) return c\.json\(\{ success: false[^}]*\}, 403\)/);
  assert.match(list, /const who = all \? c\.req\.query\("userId"\) \|\| null : uid\(c\);/);
  const route = admin.slice(admin.indexOf('app.post("/me/ai-changes/:id/undo"'), admin.indexOf("/**", admin.indexOf('app.post("/me/ai-changes/:id/undo"')));
  assert.match(route, /if \(viaAiToken\(c\)\) return c\.json\(\{ success: false[^}]*\}, 403\)/);
  assert.match(route, /proposeUndo\(\{ db: c\.var\.DB, read: sessionRead\(c\), can: \(r, a\) => hasPermission\(c, r, a\), role: role\(c\), userId: uid\(c\) \}, id\)/);
  assert.match(route, /action: "undo-requested"/);
  // the catalog never reaches the connector's own endpoints
  assert.equal(ch.matchRoute("POST", "/api/mcp-admin/me/ai-changes/mcpa_x/undo")?.route.tier ?? "never", "never");
});

test("#1778 review: undoing a normal un-cancel puts CANCELLED back = high — refused with the module's High off, at Undo AND at Approve", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  erp.st.kase.status = "CANCELLED";
  await switchOn(db, "service-cases");
  // the AI's change CANCELLED -> OPEN is normal-tier
  const p = await propose(erp, db, "propose_change", { method: "PUT", path: "/api/service-cases/sc-1/status", body: { status: "OPEN" } });
  assert.equal(p.tier, "normal", p.text);
  assert.equal((await confirm(erp, db, p.confirmationId)).ok, true);
  assert.equal(erp.st.kase.status, "OPEN");
  // Undo would send {status: "CANCELLED"}: high — the module's High switch is off → refused at Undo
  const u = await undo.proposeUndo(undoDeps(erp, db), p.confirmationId);
  assert.equal(u.ok, false);
  assert.equal(u.status, 403);
  assert.match(u.text, /High-risk AI changes to Service Cases/);
  // High on → prepared; High switched off again before Approve → refused at Approve, nothing written
  on(db, ch.moduleSwitchKey("service-cases", true));
  const u2 = await undo.proposeUndo(undoDeps(erp, db), p.confirmationId);
  assert.equal(u2.ok, true, u2.text);
  assert.equal(JSON.parse(db.rows.get(u2.approvalId).payload_json).gateTier, "high", "stored gate = the higher of the original's tier and the reverse's own");
  db.kv.set(ch.moduleSwitchKey("service-cases", true), JSON.stringify({ enabled: false }));
  const n = erp.writes.length;
  const a = await approveInApp(erp, db, u2.approvalId);
  assert.equal(a.ok, false);
  assert.equal(a.status, 403);
  assert.equal(erp.writes.length, n);
  assert.equal(erp.st.kase.status, "OPEN");
});

test("#1778 review: the switch a change needs is worked out again from the body sent (every change, not only undo)", () => {
  const base = { name: "x", module: "customers", title: "x", docs: [] };
  // undo of a re-enable sends isActive false: high
  assert.equal(ch.switchTierOf({ ...base, tier: "normal", gateTier: "normal", requests: [{ method: "PUT", path: "/api/customers/c-1", body: { isActive: false } }] }), "high");
  assert.equal(ch.switchTierOf({ ...base, module: "service-cases", tier: "normal", requests: [{ method: "PUT", path: "/api/service-cases/sc-1/status", body: { status: "CANCELLED" } }] }), "high");
  assert.equal(ch.switchTierOf({ ...base, module: "service-cases", tier: "normal", requests: [{ method: "PUT", path: "/api/service-cases/sc-1/status", body: { status: "OPEN" } }] }), "normal");
  assert.equal(ch.switchTierOf({ ...base, module: "service-cases", tier: "high", gateTier: "high", requests: [{ method: "PUT", path: "/api/service-cases/sc-1/status", body: { status: "OPEN" } }] }), "high");
  const src = readFileSync("src/api/lib/mcp-change.ts", "utf8");
  assert.match(src, /const off = await moduleAllowed\(deps\.db, payload\.module, switchTierOf\(payload\)\);/);
  assert.match(readFileSync("src/api/lib/mcp-write-actions.ts", "utf8"), /moduleAllowed\(deps\.db, s\(cp\.module\), cp\.tier \|\| cp\.gateTier \? switchTierOf\(cp\) : "high"\)/);
});

// ── Bulk changes with preview (owner 2026-12-16, PR E; lib/mcp-bulk.ts) ──────
const bulk = await import("../src/api/lib/mcp-bulk.ts");
const TWO = [
  { method: "PATCH", path: "/api/sales-orders/so-1/dates", body: { customerDeliveryDate: "2026-12-30" } },
  { method: "PUT", path: "/api/service-cases/sc-1/status", body: { status: "IN_PROGRESS" } },
];
async function bulkWaiting(erp, db, changes = TWO) {
  await switchOn(db, "sales-orders", "service-cases");
  const p = await propose(erp, db, "propose_bulk_change", { title: "two records", changes });
  assert.ok(p.confirmationId, p.text);
  const c = await confirm(erp, db, p.confirmationId);
  assert.equal(c.status, 202, c.text);
  return p;
}

test("bulk: one proposal for many records is ALWAYS high — after the yes it waits for the in-app Approve; every row before -> after", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  const p = await bulkWaiting(erp, db);
  assert.equal(p.tier, "high", "normal rows, but a bulk change is high as a whole");
  assert.match(p.summary, /Bulk change:[\s\S]*high-risk change/);
  assert.match(p.summary, /SO-2612-001|so-1/);
  assert.equal(erp.writes.length, 0, "nothing runs on confirm_action");
  const stored = JSON.parse(db.rows.get(p.confirmationId).payload_json);
  assert.equal(stored.bulkRows.length, 2);
  const pairs = ch.changePairs(stored);
  assert.deepEqual(pairs.map((x) => [x.field, x.before, x.after]), [["Customer delivery date", "20/12/2026", "30/12/2026"], ["Status", "Open", "In progress"]]);
});

test("bulk: on Approve each row runs on its own — stale row skipped, the rest done, one audit + one result per row, each row undoable", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  const p = await bulkWaiting(erp, db);
  erp.st.kase.status = "ON_HOLD"; // row 2 changed since the proposal
  const a = await approveInApp(erp, db, p.confirmationId);
  assert.equal(a.ok, true, a.text);
  assert.equal(a.status, 207);
  assert.match(a.text, /Partly done: 1 of 2 rows changed/);
  assert.match(a.text, /row 2 .*changed after you saw it/);
  assert.equal(erp.st.so.customerDeliveryDate, "2026-12-30");
  assert.equal(erp.st.kase.status, "ON_HOLD", "the stale row is not overwritten");
  assert.equal(erp.audits.length, 1);
  assert.equal(erp.audits[0].after.confirmationId, `${p.confirmationId}.r1`);
  const res = await bulk.bulkResultsFor(db, "u1", [p.confirmationId]);
  assert.deepEqual(res[p.confirmationId].map((r) => [r.row, r.ok, r.status]), [[1, true, 200], [2, false, 409]]);
  assert.deepEqual(await bulk.bulkResultsFor(db, "u2", [p.confirmationId]), {}, "only the person's own results");
  // each row that ran is an AI change of its own, with Undo
  const list = await undo.listAiChanges(db, { userId: "u1", superAdmin: false }, "u1", NOW);
  assert.deepEqual(list.map((r) => r.id), [`${p.confirmationId}.r1`]);
  assert.equal(list[0].canUndo, true);
  const u = await undo.proposeUndo(undoDeps(erp, db), `${p.confirmationId}.r1`);
  assert.equal(u.ok, true, u.text);
});

test("bulk: each row still needs its module switch — at propose and again at Approve", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  await switchOn(db, "sales-orders");
  const p = await propose(erp, db, "propose_bulk_change", { changes: TWO });
  assert.equal(p.ok, false);
  assert.equal(p.status, 403);
  assert.match(p.text, /Service Cases/);
  const db2 = fakeDb();
  const erp2 = fakeErp();
  const w = await bulkWaiting(erp2, db2);
  db2.kv.set(ch.moduleSwitchKey("service-cases", false), JSON.stringify({ enabled: false }));
  const a = await approveInApp(erp2, db2, w.confirmationId);
  assert.equal(a.status, 207);
  assert.equal(erp2.writes.length, 1);
  assert.equal((await bulk.bulkResultsFor(db2, "u1", [w.confirmationId]))[w.confirmationId][1].status, 403);
});

test("bulk: at most 500 rows, one row per record, existing records only, never a delete", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  await switchOn(db, "sales-orders", "service-cases", "fabrics");
  const many = Array.from({ length: 501 }, () => TWO[0]);
  assert.match((await propose(erp, db, "propose_bulk_change", { changes: many })).text, /At most 500 rows/);
  assert.match((await propose(erp, db, "propose_bulk_change", { changes: [TWO[0], TWO[0]] })).text, /already in this bulk change/);
  assert.match((await propose(erp, db, "propose_bulk_change", { changes: [{ method: "DELETE", path: "/api/fabrics/fab-1" }] })).text, /never do this|never deletes|delete/i);
  assert.match((await propose(erp, db, "propose_bulk_change", { changes: [] })).text, /changes must be a list/);
  assert.equal(bulk.BULK_MAX, 500);
  assert.equal(erp.writes.length, 0);
});

test("#1782 review 1: one row per DOCUMENT — another route or a trailing slash on the same record is refused", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  await switchOn(db, "sales-orders", "service-cases");
  const dates = { method: "PATCH", path: "/api/sales-orders/so-1/dates", body: { customerDeliveryDate: "2026-12-30" } };
  for (const second of [
    { method: "PUT", path: "/api/sales-orders/so-1", body: { notes: "x" } },
    { method: "PATCH", path: "/api/sales-orders/so-1/dates/", body: { customerDeliveryDate: "2026-12-31" } },
  ]) {
    const p = await propose(erp, db, "propose_bulk_change", { changes: [dates, second] });
    assert.equal(p.ok, false, second.path);
    assert.match(p.text, /Row 2: .*already in this bulk change — one row per record/);
  }
  assert.deepEqual(bulk.bulkDocKeys({ resource: "sales-orders", id: "so-1", readPath: "/api/sales-orders/so-1/" }, "/api/sales-orders/so-1/dates"), ["doc:sales-orders|so-1", "read:/api/sales-orders/so-1"]);
  assert.equal(erp.writes.length, 0);
});

test("#1782 review 2: a bulk change counts one action per 10 rows in the day's count, never as 1", async () => {
  assert.deepEqual([1, 10, 11, 50, 200].map(bulk.bulkWeight), [1, 1, 2, 5, 20]);
  const db = fakeDb();
  const erp = fakeErp();
  const p = await bulkWaiting(erp, db);
  // the stored weight is what the day's count reads (2 rows → 1); a 200-row one would be 20
  db.rows.get(p.confirmationId).weight = 20;
  db.rows.set("mcpa_used1", { id: "mcpa_used1", token_id: "t1", user_id: "u1", kind: "change", payload_json: "{}", used_at: "2026-12-13T01:00:00.000Z", weight: 480 });
  db.rows.set("mcpa_used2", { id: "mcpa_used2", token_id: "t1", user_id: "u1", kind: "change", payload_json: "{}", used_at: "2026-12-13T01:05:00.000Z" });
  assert.equal(await actions.confirmedSince(db, "u1", "2026-12-12T16:00:00.000Z"), 481, "a used bulk counts its weight");
  // past the mark it still runs, and counts its weight
  const ok = await approveInApp(erp, db, p.confirmationId);
  assert.equal(ok.ok, true, ok.text);
  assert.equal(await actions.confirmedSince(db, "u1", "2026-12-12T16:00:00.000Z"), 501);
  // the weight is set when the proposal is made
  const made = await actions.createPendingAction(db, { tokenId: "t1", userId: "u1", kind: "change", payload: {}, summary: "x", weight: 7 });
  assert.equal(db.rows.get(made.id).weight, 7);
  assert.match(readFileSync("src/api/lib/mcp-write-actions.ts", "utf8"), /weight: p\.bulkRows \? bulkWeight\(p\.bulkRows\.length\) : 1/);
});

function bulkRunDeps(erp, db, at = Date.parse("2026-12-13T02:00:00Z")) {
  const { tokenId: _t, auditEntry, ...d } = erp.deps(db);
  return { ...d, audit: auditEntry, userId: "u1", now: () => at };
}
// The Approve claim, as approveInApp does it, then the run "killed" by the test.
function claimBulk(db, id, at = "2026-12-13T02:00:00.000Z") {
  db.rows.get(id).used_at = at;
  return JSON.parse(db.rows.get(id).payload_json);
}

test("#1782 review 3: a row is marked started BEFORE it runs and its result saved right after — a killed run shows what ran and never runs a row twice", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  const p = await bulkWaiting(erp, db);
  const stored = claimBulk(db, p.confirmationId);
  // the run dies right after row 1 (e.g. the Worker is stopped)
  await assert.rejects(bulk.runBulkChange(bulkRunDeps(erp, db), p.confirmationId, stored, async () => { throw new Error("killed"); }));
  assert.equal(erp.writes.length, 1);
  const kept = (await bulk.bulkResultsFor(db, "u1", [p.confirmationId]))[p.confirmationId];
  assert.deepEqual(kept.map((r) => [r.row, r.state, r.ok, r.total]), [[1, "ran", true, 2]], "row 1 is kept before row 2 starts");
  assert.deepEqual(bulk.bulkProgress(2, kept), { ran: [1], uncertain: [], notRun: [2], reproposed: [] });
  // no finish: "running" for a few minutes, then "interrupted"
  assert.equal(bulk.bulkRunState("2026-12-13T02:00:00.000Z", kept, Date.parse("2026-12-13T02:03:00Z")), "running");
  assert.equal(bulk.bulkRunState("2026-12-13T02:00:00.000Z", kept, Date.parse("2026-12-13T02:06:00Z")), "interrupted");
  // the same batch run again (never in the app — the claim is one-shot): row 1 is not run again
  await bulk.runBulkChange(bulkRunDeps(erp, db), p.confirmationId, stored);
  assert.deepEqual(erp.writes.map((w) => w.path), ["/api/sales-orders/so-1/dates", "/api/service-cases/sc-1/status"]);
});

test("#1782 review 3: the started mark or a result cannot be saved — the batch stops there; a started row with no result is uncertain and never run again", async () => {
  // result of row 1 cannot be saved: stop, row 2 never starts
  const db = fakeDb();
  const erp = fakeErp();
  const p = await bulkWaiting(erp, db);
  const stored = claimBulk(db, p.confirmationId);
  db.failBulkFinishAt = 1;
  const o = await bulk.runBulkChange(bulkRunDeps(erp, db), p.confirmationId, stored);
  assert.equal(o.ok, false);
  assert.equal(o.status, 500);
  assert.match(o.text, /Stopped after row 1: its result could not be saved .* it did run; check it in the ERP\. Rows after it did not run\./);
  assert.equal(erp.writes.length, 1);
  const res = (await bulk.bulkResultsFor(db, "u1", [p.confirmationId]))[p.confirmationId];
  assert.deepEqual(res.map((r) => [r.row, r.state]), [[1, "uncertain"]]);
  db.failBulkFinishAt = 0;
  await bulk.runBulkChange(bulkRunDeps(erp, db), p.confirmationId, stored);
  assert.deepEqual(erp.writes.map((w) => w.path), ["/api/sales-orders/so-1/dates", "/api/service-cases/sc-1/status"], "the uncertain row 1 is not run again");
  // the started mark of row 2 cannot be written: row 2 does not run
  const db2 = fakeDb();
  const erp2 = fakeErp();
  const p2 = await bulkWaiting(erp2, db2);
  db2.failBulkStartAt = 2;
  const a = await approveInApp(erp2, db2, p2.confirmationId);
  assert.equal(a.status, 500);
  assert.match(a.text, /Stopped before row 2: it could not be marked as started/);
  assert.deepEqual(erp2.writes.map((w) => w.path), ["/api/sales-orders/so-1/dates"]);
  assert.match(readFileSync("src/api/lib/mcp-bulk.ts", "utf8"), /CREATE TABLE IF NOT EXISTS mcp_bulk_row_results/, "a NEW table name, never the old mcp_bulk_results shape");
  assert.doesNotMatch(readFileSync("src/api/lib/mcp-bulk.ts", "utf8"), /(INTO|FROM|UPDATE|EXISTS) mcp_bulk_results\b/);
});

test("#1782 review 3: an interrupted bulk — only its NOT-RUN rows are proposed again as a NEW change (never the uncertain ones), the old one closed", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  const p = await bulkWaiting(erp, db);
  const stored = claimBulk(db, p.confirmationId);
  // row 1 started, its result not saved (uncertain); the batch stops; nothing finishes the approval (killed)
  db.failBulkFinishAt = 1;
  await bulk.runBulkChange(bulkRunDeps(erp, db), p.confirmationId, stored);
  db.failBulkFinishAt = 0;
  assert.equal(erp.writes.length, 1);
  // too early: it may still be running
  const early = await bulk.reproposeRemaining(bulkRunDeps(erp, db, Date.parse("2026-12-13T02:02:00Z")), p.confirmationId);
  assert.equal(early.ok, false);
  assert.match(early.text, /may still be running/);
  // someone else's: unknown
  assert.equal((await bulk.reproposeRemaining({ ...bulkRunDeps(erp, db, Date.parse("2026-12-13T02:10:00Z")), userId: "u2" }, p.confirmationId)).status, 404);
  const later = bulkRunDeps(erp, db, Date.parse("2026-12-13T02:10:00Z"));
  const again = await bulk.reproposeRemaining(later, p.confirmationId);
  assert.equal(again.ok, true, again.text);
  assert.deepEqual(again.rows, [2], "only the row that did not run; uncertain row 1 is never proposed again");
  const fresh = db.rows.get(again.id);
  assert.equal(fresh.token_id, "in-app", "no AI token can confirm it: it waits for the person's Approve");
  assert.ok(fresh.awaiting_since);
  const np = JSON.parse(fresh.payload_json);
  assert.deepEqual(np.requests.map((r) => r.path), ["/api/service-cases/sc-1/status"]);
  assert.equal(np.tier, "high");
  assert.equal(erp.writes.length, 1, "nothing runs on re-propose");
  // the old one is closed (interrupted), its row 2 marked as proposed again
  assert.equal(db.rows.get(p.confirmationId).result_status, bulk.BULK_CLOSED_STATUS);
  assert.match(db.rows.get(p.confirmationId).result_note, /1 rows proposed again/);
  const res = (await bulk.bulkResultsFor(db, "u1", [p.confirmationId]))[p.confirmationId];
  assert.deepEqual(res.map((r) => [r.row, r.state]), [[1, "uncertain"], [2, "reproposed"]]);
  // never twice, and the old batch can no longer run anything
  assert.equal((await bulk.reproposeRemaining(later, p.confirmationId)).ok, false);
  const o = await bulk.runBulkChange(bulkRunDeps(erp, db), p.confirmationId, stored);
  assert.match(o.text, /Stopped before row 1: this change was closed/);
  assert.equal(erp.writes.length, 1);
  // the new one runs normally once approved
  const ok = await approveInApp(erp, db, again.id);
  assert.equal(ok.ok, true, ok.text);
  assert.equal(erp.st.kase.status, "IN_PROGRESS");
  // the route: owner only, never an AI token; the card shows ran / uncertain / not run and offers it only when interrupted
  const admin = readFileSync("src/api/routes/mcp-admin.ts", "utf8");
  const route = admin.slice(admin.indexOf('app.post("/me/approvals/:id/repropose-remaining"'));
  assert.match(route.slice(0, 400), /if \(viaAiToken\(c\)\) return c\.json\(\{ success: false, error: "Only you can do this, in Hookka itself\." \}, 403\);/);
  assert.match(admin, /bulkRunState\(usedAt\.get\(String\(d\.id\)\) \?\? "", list, now\)/);
  assert.match(admin, /reproposable: d\.state === "running" && state === "interrupted" && progress\.notRun\.length > 0/);
  assert.match(admin, /r\.resultStatus === BULK_CLOSED_STATUS\s*\? "interrupted"/);
  const preview = readFileSync("src/pages/settings/AiConnectorBulkPreview.tsx", "utf8");
  assert.match(preview, /data-testid="ai-bulk-interrupted"/);
  assert.match(preview, /Propose the remaining \{progress\.notRun\.length\} rows again/);
  assert.match(preview, /they are never run again/);
});

test("#1782 delta: re-propose runs the same pre-checks as propose (main switch, permission); a late finish never overwrites the close", async () => {
  const setup = async (perms) => {
    const db = fakeDb();
    const erp = fakeErp(perms ? { perms } : undefined);
    const p = await bulkWaiting(erp, db);
    const stored = claimBulk(db, p.confirmationId);
    db.failBulkFinishAt = 1;
    await bulk.runBulkChange(bulkRunDeps(erp, db), p.confirmationId, stored);
    db.failBulkFinishAt = 0;
    return { db, erp, id: p.confirmationId };
  };
  const later = (erp, db) => bulkRunDeps(erp, db, Date.parse("2026-12-13T02:10:00Z"));
  // main switch off: refused, nothing closed
  const a = await setup();
  await actions.setActionsEnabled(a.db, false, "admin");
  const r1 = await bulk.reproposeRemaining(later(a.erp, a.db), a.id);
  assert.equal(r1.ok, false);
  assert.equal(r1.status, 403);
  assert.equal(a.db.rows.get(a.id).result_status ?? null, null, "still interrupted, not closed");
  // the person lost the route's permission since: refused like propose_change
  const b = await setup();
  const { tokenId: _t, ...d } = bulkRunDeps(b.erp, b.db, Date.parse("2026-12-13T02:10:00Z"));
  const r2 = await bulk.reproposeRemaining({ ...d, can: async () => false }, b.id);
  assert.equal(r2.ok, false);
  assert.equal(r2.status, 403);
  assert.match(r2.text, /Not available to your role/);
  // closed once: a late finish of the original run cannot overwrite it
  const c = await setup();
  const ok = await bulk.reproposeRemaining(later(c.erp, c.db), c.id);
  assert.equal(ok.ok, true, ok.text);
  await actions.finishPendingAction(c.db, c.id, 200, "late original run");
  assert.equal(c.db.rows.get(c.id).result_status, bulk.BULK_CLOSED_STATUS);
  assert.match(readFileSync("src/api/lib/mcp-actions.ts", "utf8"), /payload_json = '\{\}' WHERE id = \? AND result_status IS NULL/);
  // one shared function for both
  assert.match(readFileSync("src/api/lib/mcp-write-actions.ts", "utf8"), /const pre = await checkProposal\(cd, p, tool\);/);
  assert.match(readFileSync("src/api/lib/mcp-bulk.ts", "utf8"), /const pre = await checkProposal\(deps, built\.payload, BULK_TOOL\);/);
});

test("bulk: the tool is offered like propose_change, and the AI is told it waits for Approve", () => {
  const mcp = readFileSync("src/api/routes/mcp.ts", "utf8");
  assert.match(mcp, /name: "propose_bulk_change"/);
  assert.match(mcp, /maxItems: 500/);
  assert.match(mcp, /if \(name === "propose_change" \|\| name === "propose_bulk_change"\) return main && anyModule;/);
  assert.match(mcp, /const CHANGE_TOOLS = new Set\(\["propose_change", "propose_bulk_change"/);
});

// ── Continue + Retry (owner 2026-12-22: "stopped part way ... refresh了继续跑", "expire的要有retry") ──
const retry = await import("../src/api/lib/mcp-retry.ts");
const noToken = (erp, db, extra = {}) => {
  const { tokenId: _t, ...d } = erp.deps(db);
  return { ...d, ...extra };
};
const retryDeps = (erp, db, at) => {
  const { tokenId: _t, auditEntry, ...d } = erp.deps(db);
  return { ...d, audit: auditEntry, write: async () => { throw new Error("a retry never writes"); }, now: () => Date.parse(at) };
};

test("bulk runs in parts: a part answers more, Continue runs the rest, no row twice, counted once", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  const p = await bulkWaiting(erp, db);
  const a = await wa.approveInApp(noToken(erp, db, { sliceMs: 0 }), p.confirmationId);
  assert.equal(a.ok, true, a.text);
  assert.equal(a.more, true);
  assert.match(a.text, /1 of 2 rows have run so far/);
  assert.equal(erp.writes.length, 1);
  assert.equal(db.rows.get(p.confirmationId).result_status ?? null, null, "still open");
  assert.equal((await wa.continueBulk({ ...noToken(erp, db), userId: "u2" }, p.confirmationId)).status, 404, "the owner only");
  const b = await wa.continueBulk(noToken(erp, db, { sliceMs: 0 }), p.confirmationId);
  assert.equal(b.ok, true, b.text);
  assert.equal(b.more, undefined);
  assert.equal(b.status, 200, "rows of the first part count too");
  assert.match(b.text, /Done: 2 of 2 rows changed/);
  assert.deepEqual(erp.writes.map((w) => w.path), ["/api/sales-orders/so-1/dates", "/api/service-cases/sc-1/status"]);
  assert.equal(await actions.confirmedSince(db, "u1", "2026-12-12T16:00:00.000Z"), 1, "one change, counted once");
  assert.equal((await wa.continueBulk(noToken(erp, db), p.confirmationId)).status, 409, "finished: nothing to continue");
  assert.equal(erp.writes.length, 2);
});

test("Continue on a killed run: the uncertain row is never run again; while it is fresh the change stays open", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  const p = await bulkWaiting(erp, db);
  const stored = claimBulk(db, p.confirmationId);
  db.failBulkFinishAt = 1;
  await bulk.runBulkChange(bulkRunDeps(erp, db), p.confirmationId, stored);
  db.failBulkFinishAt = 0;
  const early = await wa.continueBulk(noToken(erp, db), p.confirmationId);
  assert.equal(early.more, true, "row 1 may still be running elsewhere");
  assert.equal(db.rows.get(p.confirmationId).result_status ?? null, null);
  const late = await wa.continueBulk(noToken(erp, db, { now: () => Date.parse("2026-12-13T02:10:00Z") }), p.confirmationId);
  assert.equal(late.more, undefined);
  assert.equal(late.status, 207);
  assert.deepEqual(erp.writes.map((w) => w.path), ["/api/sales-orders/so-1/dates", "/api/service-cases/sc-1/status"], "each row once");
});

test("Retry an expired change: a NEW waiting change from what the record holds now, nothing written, only once", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  const p = await bulkWaiting(erp, db);
  assert.equal((await retry.retryChange(retryDeps(erp, db, "2026-12-13T02:05:00Z"), p.confirmationId)).status, 409, "still waiting: approve it instead");
  erp.st.so.customerDeliveryDate = "2026-12-22";
  const later = retryDeps(erp, db, "2026-12-13T05:00:00Z");
  assert.equal((await retry.retryChange({ ...later, userId: "u2" }, p.confirmationId)).status, 404, "the owner only");
  const r = await retry.retryChange(later, p.confirmationId);
  assert.equal(r.ok, true, r.text);
  const fresh = db.rows.get(r.id);
  assert.equal(fresh.token_id, "in-app", "no AI token can confirm it");
  assert.ok(fresh.awaiting_since && !fresh.used_at);
  assert.equal(ch.changePairs(JSON.parse(fresh.payload_json))[0].before, "22/12/2026", "the before is read again");
  assert.equal(erp.writes.length, 0);
  assert.equal((await retry.retryChange(later, p.confirmationId)).ok, false, "never two changes from one");
});

test("Retry a bulk with failed rows: only those rows; a finished or rejected change has nothing to retry", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  const p = await bulkWaiting(erp, db);
  erp.st.kase.status = "ON_HOLD";
  assert.equal((await approveInApp(erp, db, p.confirmationId)).status, 207);
  const r = await retry.retryChange(retryDeps(erp, db, "2026-12-13T02:05:00Z"), p.confirmationId);
  assert.equal(r.ok, true, r.text);
  assert.deepEqual(JSON.parse(db.rows.get(r.id).payload_json).requests.map((q) => q.path), ["/api/service-cases/sc-1/status"]);
  const ok = await approveInApp(erp, db, r.id);
  assert.equal(ok.status, 200, ok.text);
  assert.equal(db.rows.get(r.id).payload_json, "{}", "done: its body is not kept");
  assert.equal((await retry.retryChange(retryDeps(erp, db, "2026-12-13T02:06:00Z"), r.id)).ok, false);
  const q = await bulkWaiting(fakeErp(), db);
  await actions.rejectApproval(db, q.confirmationId, "u1", Date.parse("2026-12-13T02:05:00Z"));
  assert.match((await retry.retryChange(retryDeps(erp, db, "2026-12-13T05:00:00Z"), q.confirmationId)).text, /rejected/);
});

test("Retry never sends an old whole list over a newer one, nor a multi-step change that partly ran", async () => {
  const { canRetry } = retry;
  const p = { requests: [{ method: "PUT", path: "/x", body: {} }] };
  assert.equal(canRetry("expired", null, "", p), true);
  assert.equal(canRetry("failed", 409, "Not done — x", p), true);
  assert.equal(canRetry("approved", 207, "", p), true);
  assert.equal(canRetry("approved", 200, "", p), false);
  assert.equal(canRetry("rejected", null, "", p), false);
  assert.equal(canRetry("failed", 500, "Stopped at step 2 of 3 — x", p), false);
  assert.equal(canRetry("expired", null, "", { ...p, undoOf: "mcpa_1" }), false);
  assert.equal(canRetry("expired", null, "", {}), false, "details no longer kept");
  // a named tool built its lines from the record: refused once the record moved
  const db = fakeDb();
  const erp = fakeErp();
  const o = await bulkWaiting(erp, db);
  const one = { name: "propose_so_dates", module: "sales-orders", tier: "normal", title: "x", requests: [TWO[0]], docs: [JSON.parse(db.rows.get(o.confirmationId).payload_json).docs[0]] };
  Object.assign(db.rows.get(o.confirmationId), { payload_json: JSON.stringify(one) });
  erp.st.so.customerDeliveryDate = "2026-12-25";
  const r = await retry.retryChange(retryDeps(erp, db, "2026-12-13T05:00:00Z"), o.confirmationId);
  assert.equal(r.ok, false);
  assert.match(r.text, /record changed in the ERP since/);
});

test("Continue / Retry routes: never an AI token; the screens offer them", () => {
  const admin = readFileSync("src/api/routes/mcp-admin.ts", "utf8");
  for (const r of ["continue", "retry"]) {
    const at = admin.indexOf(`app.post("/me/approvals/:id/${r}"`);
    assert.ok(at > 0, r);
    assert.match(admin.slice(at, at + 200), /if \(viaAiToken\(c\)\) return c\.json/);
  }
  for (const f of ["src/pages/settings/AiConnectorApprovals.tsx", "src/pages/m/screens/AiApprovalsScreen.tsx"]) {
    const src = readFileSync(f, "utf8");
    assert.match(src, /Continue/);
    assert.match(src, /Retry/);
  }
  assert.ok(bulk.BULK_SLICE_MS < 30_000, "shorter than the browser's own limit");
});

test("Retry on a row that was cut off mid-run: already holding the new value = done; otherwise proposed again", async () => {
  const setup = async () => {
    const db = fakeDb();
    const erp = fakeErp();
    const p = await bulkWaiting(erp, db);
    const stored = claimBulk(db, p.confirmationId);
    db.failBulkFinishAt = 1; // row 1 runs, its result is not saved: unclear
    await bulk.runBulkChange(bulkRunDeps(erp, db), p.confirmationId, stored);
    db.failBulkFinishAt = 0;
    const c = await wa.continueBulk(noToken(erp, db, { now: () => Date.parse("2026-12-13T02:10:00Z") }), p.confirmationId);
    assert.equal(c.status, 207, c.text);
    return { db, erp, id: p.confirmationId };
  };
  // row 1 did run: it holds 2026-12-30 now
  const a = await setup();
  const r = await retry.retryChange(retryDeps(a.erp, a.db, "2026-12-13T02:20:00Z"), a.id);
  assert.equal(r.ok, true, r.text);
  assert.match(r.text, /already holds the new values/);
  assert.equal(a.db.rows.get(a.id).result_status, 200, "every row done: the change reads as done");
  assert.deepEqual((await bulk.bulkResultsFor(a.db, "u1", [a.id]))[a.id].map((x) => [x.row, x.ok]), [[1, true], [2, true]]);
  assert.equal(a.erp.writes.length, 2, "nothing written by the retry");
  // row 1 did not land: it is proposed again, waiting for Approve
  const b = await setup();
  b.erp.st.so.customerDeliveryDate = "2026-12-20";
  const r2 = await retry.retryChange(retryDeps(b.erp, b.db, "2026-12-13T02:20:00Z"), b.id);
  assert.equal(r2.ok, true, r2.text);
  assert.deepEqual(JSON.parse(b.db.rows.get(r2.id).payload_json).requests.map((q) => q.path), ["/api/sales-orders/so-1/dates"]);
});
