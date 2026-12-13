// ---------------------------------------------------------------------------
// mcp-change.test.mjs — AI Connector round 5 (owner 2026-12-13): every write
// route through the catalog, module + high-risk switches, before -> after,
// second confirmation for high risk, audit row per document. One block per tier
// (normal / high / never) plus each named tool's own checks.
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

// ── in-memory mcp_pending_actions + kv_config ───────────────────────────────
function fakeDb() {
  const rows = new Map();
  const kv = new Map();
  const db = {
    rows,
    kv,
    prepare(sql) {
      const q = sql.replace(/\s+/g, " ").trim();
      let args = [];
      const stmt = {
        bind(...a) {
          args = a;
          return stmt;
        },
        async run() {
          if (q.startsWith("CREATE") || q.startsWith("ALTER")) return {};
          if (q.startsWith("UPDATE mcp_pending_actions SET payload_json = '{}' WHERE used_at IS NULL AND expires_at <=")) return {};
          if (q.startsWith("INSERT INTO mcp_pending_actions")) {
            const [id, token_id, user_id, kind, payload_json, summary, created_at, expires_at] = args;
            rows.set(id, { id, token_id, user_id, kind, payload_json, summary, created_at, expires_at, used_at: null, cancelled_at: null, second_code: null });
            return {};
          }
          if (q.startsWith("UPDATE mcp_pending_actions SET result_status")) {
            const r = rows.get(args[2]);
            if (r) Object.assign(r, { result_status: args[0], result_note: args[1], payload_json: "{}" });
            return {};
          }
          if (q.startsWith("UPDATE mcp_pending_actions SET second_code")) {
            const r = rows.get(args[1]);
            if (r && r.token_id === args[2] && r.user_id === args[3] && !r.used_at) r.second_code = args[0];
            return {};
          }
          if (q.startsWith("INSERT INTO kv_config")) {
            kv.set(args[0], args[1]);
            return {};
          }
          throw new Error(`unexpected run: ${q}`);
        },
        async all() {
          if (q.startsWith("SELECT key, value FROM kv_config WHERE key IN")) return { results: args.filter((k) => kv.has(k)).map((k) => ({ key: k, value: kv.get(k) })) };
          throw new Error(`unexpected all: ${q}`);
        },
        async first() {
          const live = (r, tok, user, now) => r && r.token_id === tok && r.user_id === user && !r.used_at && !r.cancelled_at && r.expires_at > now;
          if (q.startsWith("SELECT kind FROM mcp_pending_actions")) {
            const [id, tok, user, now] = args;
            const r = rows.get(id);
            return live(r, tok, user, now) ? { kind: r.kind } : null;
          }
          if (q.startsWith("SELECT kind, payload_json, second_code FROM mcp_pending_actions")) {
            const [id, tok, user, now] = args;
            const r = rows.get(id);
            return live(r, tok, user, now) ? { kind: r.kind, payload_json: r.payload_json, second_code: r.second_code } : null;
          }
          if (q.startsWith("UPDATE mcp_pending_actions SET used_at")) {
            const [now, id, tok, user, now2] = args;
            const r = rows.get(id);
            if (!live(r, tok, user, now2)) return null;
            r.used_at = now;
            return { kind: r.kind, payloadJson: r.payload_json, summary: r.summary };
          }
          if (q.startsWith("SELECT COUNT(*) AS n FROM mcp_pending_actions")) {
            const [user, since] = args;
            return { n: [...rows.values()].filter((r) => r.user_id === user && r.used_at && r.used_at >= since).length };
          }
          if (q.startsWith("SELECT value FROM kv_config")) return kv.has(args[0]) ? { value: kv.get(args[0]) } : null;
          throw new Error(`unexpected first: ${q}`);
        },
      };
      return stmt;
    },
  };
  return db;
}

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
const confirm = (erp, db, cid, code) => wa.confirmPending(erp.deps(db), cid, code);

// ── the catalog ─────────────────────────────────────────────────────────────

test("catalog: generated from the source, up to date, every route tiered", () => {
  const out = execFileSync(process.execPath, ["scripts/gen-mcp-write-catalog.mjs", "--check"], { encoding: "utf8" });
  assert.match(out, /up to date/);
  assert.ok(ch.CATALOG.length > 700, `only ${ch.CATALOG.length} routes`);
  for (const r of ch.CATALOG) assert.ok(["normal", "high", "never"].includes(r.tier), `${r.method} ${r.path}`);
});

test("catalog tiers: deletes, money and access are high; sign-in, uploads, the connector itself are never", () => {
  const tier = (m, p) => ch.matchRoute(m, p)?.route.tier;
  assert.equal(tier("DELETE", "/api/fabrics/fab-1"), "high");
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
  assert.match(r.text, /sales-orders.*switched off/);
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
  assert.match(p.summary, /customerDeliveryDate: 2026-12-20 -> 2026-12-30/);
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

test("normal: the daily cap applies to change confirmations too", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  await switchOn(db, "sales-orders");
  for (let i = 0; i < actions.ACTIONS_PER_DAY; i++) db.rows.set(`x${i}`, { user_id: "u1", used_at: "2026-12-13T01:00:00.000Z" });
  const p = await propose(erp, db, "propose_change", { method: "PATCH", path: "/api/sales-orders/so-1/dates", body: { customerDeliveryDate: "2026-12-30" } });
  assert.equal((await confirm(erp, db, p.confirmationId)).status, 429);
});

// ── tier: high ──────────────────────────────────────────────────────────────

test("high: needs the module's HIGH switch", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  await switchOn(db, "fabrics");
  const r = await propose(erp, db, "propose_change", { method: "DELETE", path: "/api/fabrics/fab-1" });
  assert.equal(r.status, 403);
  assert.match(r.text, /High-risk/);
});

test("high: first confirm only returns a second code; the write runs on the second confirm with it", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  await switchOn(db, "fabrics", "fabrics!");
  const p = await propose(erp, db, "propose_change", { method: "DELETE", path: "/api/fabrics/fab-1" });
  assert.equal(p.ok, true, p.text);
  assert.equal(p.tier, "high");
  assert.match(p.summary, /HIGH-RISK/);
  const first = await confirm(erp, db, p.confirmationId);
  assert.equal(first.status, 202);
  assert.equal(erp.writes.length, 0);
  const code = /second_code ([0-9A-F]{6})/.exec(first.text)[1];
  assert.equal((await confirm(erp, db, p.confirmationId, "000000")).status, 400);
  assert.equal(erp.writes.length, 0);
  const second = await confirm(erp, db, p.confirmationId, code);
  assert.equal(second.ok, true, second.text);
  assert.equal(erp.writes.length, 1);
  assert.equal(erp.writes[0].method, "DELETE");
  assert.equal(erp.audits[0].action, "delete");
  assert.equal(erp.audits[0].after.via, "ai-connector");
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
  assert.match(p.summary, /SO-2612-001-01 \(IN_PROGRESS\) target end 2026-12-10 -> 2026-12-18/);
  assert.match(p.summary, /hookkaExpectedDD: 2026-12-15 -> 2026-12-18/);
});

test("propose_production_date: refuses a card already sent; changes an unsent card and the target end, two armed writes", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  await switchOn(db, "production-orders");
  const sent = await propose(erp, db, "propose_production_date", { production_order: "SO-2612-001-01", department: "PACKING", due_date: "2026-12-09" });
  assert.equal(sent.status, 409);
  const p = await propose(erp, db, "propose_production_date", { production_order: "SO-2612-001-01", target_end_date: "2026-12-12", department: "UPHOLSTERY", due_date: "2026-12-07" });
  assert.equal(p.ok, true, p.text);
  assert.match(p.summary, /UPHOLSTERY due date: 2026-12-06 -> 2026-12-07/);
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
  const p = await propose(erp, db, "propose_so_prices", { number_or_id: "SO-2612-001", lines: [{ line: "1", price: "900" }], reason: "agreed discount" });
  assert.equal(p.ok, true, p.text);
  assert.match(p.summary, /Line 1: unit price RM 1000.00 -> RM 900.00/);
  assert.match(p.summary, /Order total -> RM 1900.00/);
});

test("propose_customer_price: shows the price in force before -> after", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  await switchOn(db, "customer-products");
  const p = await propose(erp, db, "propose_customer_price", { customer: "IKEA", product_code: "BF-1", price: "1300", effective_from: "2026-12-20" });
  assert.equal(p.ok, true, p.text);
  assert.match(p.summary, /basePriceSen: RM 1,200.00 -> RM 1,300.00/);
  const o = await confirm(erp, db, p.confirmationId);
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
  assert.match(p.summary, /Revised date 2: \(empty\) -> 2026-12-09/);
  await confirm(erp, db, p.confirmationId);
  assert.equal(erp.st.purch.supplierDate2, "2026-12-09");
});

test("propose_sales_order: a DRAFT for the customer's default hub; the created number is reported and audited", async () => {
  const db = fakeDb();
  const erp = fakeErp();
  await switchOn(db, "sales-orders");
  const p = await propose(erp, db, "propose_sales_order", { customer: "IKEA", items: [{ product_code: "BF-1", quantity: 2 }], customer_delivery_date: "2026-12-30" });
  assert.equal(p.ok, true, p.text);
  const o = await confirm(erp, db, p.confirmationId);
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
