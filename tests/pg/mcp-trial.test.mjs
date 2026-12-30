// A change an AI proposes is tried without saving (src/api/lib/mcp-trial.ts):
// the whole app on real Postgres. A trial may tell what Hookka would refuse and
// may change nothing at all: every table and every sequence is compared.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { app, wholeApp } from "./_app.mjs";
import { runSync } from "./_sync.mjs";
import { pgTestUrl } from "./_url.mjs";
import { SupabaseAdapter } from "../../src/api/lib/supabase-compat.ts";
import { getSql } from "../../src/api/lib/db-pg.ts";
import { issueTokens } from "../../src/api/lib/mcp-store.ts";
import { MCP_INNER_HEADER, mcpInnerSecret, rememberVerified } from "../../src/api/lib/mcp-inner.ts";
import { setActionsEnabled } from "../../src/api/lib/mcp-actions.ts";
import { CATALOG, catalogModules, setModuleSwitch } from "../../src/api/lib/mcp-change.ts";
import { canBeTried, currentTrial, tryWithoutSaving } from "../../src/api/lib/mcp-trial.ts";

// What a trial must never reach.
const touched = [];
const spy = (name, methods) => Object.fromEntries(methods.map((m) => [m, async (...a) => { touched.push(`${name}.${m} ${String(a[0]).slice(0, 60)}`); return null; }]));
const bindings = {
  SESSION_CACHE: { ...spy("kv", ["put", "delete"]), get: async () => null, list: async () => ({ keys: [] }) },
  REVIEW_FILES: spy("r2", ["put", "delete", "get"]),
  PO_EMISSION_QUEUE: spy("queue", ["send", "sendBatch"]),
  ERP_METRICS: { writeDataPoint: () => touched.push("metrics") },
};
const settings = { RESEND_API_KEY: "test", ANTHROPIC_API_KEY: "test", SUPABASE_PROJECT_REF: "test", SUPABASE_SERVICE_KEY: "test", IT_HUB_URL: "https://hub.invalid", IT_HUB_API_KEY: "test" };
const { db, call } = wholeApp({ ...settings, SESSION_CACHE: bindings.SESSION_CACHE });
const env = { ...settings, ...bindings, HYPERDRIVE: { connectionString: "postgres://nobody@127.0.0.1:1/none" }, DATABASE_URL: "postgres://nobody@127.0.0.1:1/none", ENVIRONMENT: "test", API_CORS_ORIGIN: "", APP_URL: "http://localhost", RESEND_FROM_EMAIL: "" };
const fetched = [];
globalThis.fetch = async (url) => { fetched.push(String(url)); throw new Error("no network in these tests"); };

db.raw.exec(`
  INSERT INTO customers (id, code, name, is_active, credit_limit_sen, customer_stage, phone, contact_name) VALUES ('c1', '300-A001', 'Shop One', 1, 100000000, 'ACTIVE', '000', 'Desk');
  INSERT INTO delivery_hubs (id, customer_id, code, short_name, state, address, is_default) VALUES ('h1', 'c1', 'H1', 'Main', 'Johor', 'Test Road 1', 1);
  INSERT INTO products (id, code, name, category, base_model, size_code, size_label, status, base_price_sen) VALUES ('p1', 'PILLOW-X', 'Pillow X', 'ACCESSORY', 'PILLOW-X', '', '', 'ACTIVE', 5000);
  INSERT INTO suppliers (id, code, name, status, is_active) VALUES ('s1', 'S-1', 'Supplier One', 'ACTIVE', 1);
  INSERT INTO raw_materials (id, item_code, description, item_group, base_uom, balance_qty, status, is_active) VALUES ('rm1', 'WEB', 'Webbing', 'S.WEBB', 'MTR', 0, 'ACTIVE', 1);
  INSERT INTO departments (id, code, name, short_name, sequence, is_production) VALUES ('d1', 'WEBBING', 'Webbing', 'WEB', 1, 1);
  INSERT INTO departments (id, code, name, short_name, sequence, is_production) VALUES ('d2', 'PACKING', 'Packing', 'PACK', 2, 1);
  INSERT INTO workers (id, emp_no, name, status, department_id, department_code, basic_salary_sen, join_date, working_hours_per_day, working_days_per_month) VALUES ('w1', 'E1', 'Worker One', 'ACTIVE', 'd1', 'WEBBING', 200000, '2020-01-01', 9, 26);
  INSERT INTO chart_of_accounts (code, name, type, special_account_type, is_active) VALUES ('300-0000', 'Debtors', 'ASSET', 'SDC', 1), ('400-0000', 'Creditors', 'LIABILITY', 'SCC', 1);
  INSERT INTO rack_locations (id, rack) VALUES ('r1', 'A1');
  INSERT INTO purchase_orders (id, po_no, supplier_id, supplier_name, status, order_date) VALUES ('po1', 'PO-T-001', 's1', 'Supplier One', 'SUBMITTED', '2026-12-01');
  INSERT INTO sales_orders (id, company_so_id, customer_id, customer_name, status) VALUES ('so1', 'SO-T-001', 'c1', 'Shop One', 'CONFIRMED');
  INSERT INTO sales_order_items (id, sales_order_id, line_no, product_id, product_code, product_name, item_category, quantity, unit_price_sen, base_price_sen) VALUES ('soi1', 'so1', 1, 'p1', 'PILLOW-X', 'Pillow X', 'ACCESSORY', 2, 5000, 5000);
  INSERT INTO production_orders (id, po_no, sales_order_id, line_no, item_category, quantity, status, customer_name, product_code, product_name) VALUES ('pro1', 'SO-T-001-01', 'so1', 1, 'ACCESSORY', 2, 'PENDING', 'Shop One', 'PILLOW-X', 'Pillow X');
  INSERT INTO job_cards (id, production_order_id, department_id, department_code, department_name, sequence, status, wip_label, wip_qty, wip_type) VALUES ('jc1', 'pro1', 'd1', 'WEBBING', 'Webbing', 1, 'WAITING', 'Pillow X', 2, 'SOFA_CUSHION');
  INSERT INTO invoices (id, invoice_no, customer_id, customer_name, invoice_date, due_date, status, subtotal_sen, total_sen, paid_amount, sales_order_id) VALUES ('inv1', 'INV-T-001', 'c1', 'Shop One', '2026-12-01', '2026-12-31', 'SENT', 10000, 10000, 0, 'so1');`);

// The set-up's own handle, not the app's.
const client = getSql(pgTestUrl(db.database));
const own = new SupabaseAdapter(client);
after(() => client.end({ timeout: 1 }));
const { accessToken } = await issueTokens(own, "u1", "test-client");
await setActionsEnabled(own, true, "u1");
for (const { module } of catalogModules()) for (const high of [false, true]) await setModuleSwitch(own, module, high, true, "u1");
const AI = { authorization: `Bearer ${accessToken}` };
const WHO = { tokenId: "tok-test", userId: "u1", clientId: "test-client", role: "SUPER_ADMIN", orgId: "hookka", name: "Office", email: "office@example.test" };

/** Every row of every table and every sequence, as one text per table. */
function everything() {
  const tables = runSync(db.database, "SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1").results.map((r) => r.t);
  const rows = runSync(db.database, tables.map((t) => `SELECT '${t}' AS t, count(*) || ':' || coalesce(md5(string_agg(x::text, '|' ORDER BY x::text)), '') AS v FROM "${t}" x`).join(" UNION ALL ")).results;
  const seq = runSync(db.database, "SELECT sequencename AS t, last_value::text AS v FROM pg_sequences WHERE schemaname = 'public'").results;
  const shape = runSync(db.database, "SELECT 'columns' AS t, count(*)::text AS v FROM information_schema.columns WHERE table_schema = 'public' UNION ALL SELECT 'indexes', count(*)::text FROM pg_indexes WHERE schemaname = 'public'").results;
  return Object.fromEntries([...rows, ...seq, ...shape].map((r) => [r.t, r.v]));
}

const quietly = async (run) => {
  const said = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = () => {};
  try { return await run(); } finally { Object.assign(console, said); }
};
/** One trial, as routes/mcp.ts makes it, or of `send` in place of the app. */
function trial(method, path, body, { send = (r, e, c) => app.fetch(r, e, c), limitMs = 8000, tokenId = WHO.tokenId } = {}) {
  rememberVerified(accessToken, WHO);
  return quietly(() => tryWithoutSaving({
    tokenId, env, send, limitMs, dbUrl: pgTestUrl(db.database),
    request: new Request(`http://localhost${path}`, { method, headers: { ...AI, [MCP_INNER_HEADER]: mcpInnerSecret(), "content-type": "application/json" }, body: JSON.stringify(body) }),
  }));
}
const reply = (status, error) => new Response(JSON.stringify({ success: status < 400, error }), { status });
let unchanged;
const nothingChanged = () => {
  assert.deepEqual(everything(), unchanged);
  assert.deepEqual(touched.splice(0), []);
  assert.deepEqual(fetched.splice(0), []);
};

// First: no route of this file has run yet, so no module has a mark.
test("a column that is still missing is neither made by a trial nor remembered as made", async () => {
  db.raw.prepare("ALTER TABLE suppliers DROP COLUMN IF EXISTS sst_reg_no").run();
  unchanged = everything();
  const body = { code: "S-2", name: "Supplier Two" };
  const r = await trial("POST", "/api/suppliers", body);
  assert.equal(r.answered, false);
  assert.equal(r.why, "write");
  nothingChanged();
  const real = await call("POST", "/api/suppliers", body);
  assert.ok(real.status < 300, JSON.stringify(real.body));
  assert.equal(runSync(db.database, "SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'suppliers' AND column_name = 'sst_reg_no'").results[0].n, 1);
  assert.equal(db.raw.prepare("SELECT name AS n FROM suppliers WHERE code = 'S-2'").get().n, "Supplier Two");
  touched.length = 0;
});

test("every route the AI connector may call, tried with an empty and with a filled body, changes nothing", async () => {
  const ids = { customers: "c1", products: "p1", suppliers: "s1", "raw-materials": "rm1", departments: "d1", workers: "w1", "purchase-orders": "po1", "sales-orders": "so1", "production-orders": "pro1", invoices: "inv1", warehouse: "r1" };
  const known = { customerId: "c1", productId: "p1", supplierId: "s1", workerId: "w1", employeeId: "w1", salesOrderId: "so1", productionOrderId: "pro1", poId: "pro1", jobCardId: "jc1", invoiceId: "inv1", purchaseOrderId: "po1", rawMaterialId: "rm1", rmId: "rm1", departmentId: "d1", departmentCode: "WEBBING", deptCode: "WEBBING", productCode: "PILLOW-X", itemCode: "WEB", materialCode: "WEB", method: "CASH", code: "300-B002" };
  const guess = (k) => {
    if (k in known) return known[k];
    if (/ids$/i.test(k)) return [known[k.replace(/s$/, "")] ?? "x"];
    if (/(items|lines|rows|entries|allocations|list)$/i.test(k)) return [{ ...known, quantity: 1, qty: 1, unitPriceSen: 100, amountSen: 100 }];
    if (/sen$|qty|quantity|amount|hours|minutes|days|rate|price/i.test(k)) return 1;
    if (/month|period/i.test(k)) return "2026-12";
    if (/date|from|^to$|At$/i.test(k)) return "2026-12-01";
    if (/^(is|has)[A-Z]|active|enabled/.test(k)) return true;
    return "Test";
  };
  const routes = CATALOG.filter((r) => r.tier !== "never" && canBeTried(r.path));
  unchanged = everything();
  const counts = {};
  const reached = new Set();
  for (const r of routes) {
    const path = r.path.replace(/\/:key\{variants-config.*$/, "/variants-config:test").replace(/\/:(\w+)(\{[^}]*\})?/g, () => `/${ids[r.module] ?? "x"}`);
    for (const [kind, body] of [["empty", {}], ["filled", Object.fromEntries((r.bodyKeys ?? []).map((k) => [k, guess(k)]))]]) {
      const got = await trial(r.method, path, body);
      const end = got.answered ? `answered ${got.status}` : got.why;
      counts[end] = (counts[end] ?? 0) + 1;
      if (got.why === "write") reached.add(`${r.method} ${r.path}`);
      // A trial that says "saved" would have believed a save that never happened.
      if (process.env.TRIAL_TABLE) appendFileSync(process.env.TRIAL_TABLE, `${kind}\t${r.method} ${r.path}\t${r.tier}\t${end}\t${(got.answered ? got.body?.error ?? JSON.stringify(got.body) : got.detail)?.slice?.(0, 160).replace(/\s+/g, " ")}\n`);
      assert.notEqual(got.status, 403, `${r.method} ${r.path}: ${JSON.stringify(got.body)}`);
    }
  }
  if (process.env.TRIAL_TABLE) console.log(routes.length, counts, reached.size);
  nothingChanged();
  assert.ok(reached.size >= 40, `only ${reached.size} routes got as far as their first write`);
});

test("a route that swallows errors, or does not wait, still changes nothing and is never taken for a refusal", async () => {
  unchanged = everything();
  const later = [];
  const cases = {
    write: async (d) => { try { await d.prepare("UPDATE customers SET name = 'Tried' WHERE id = ?").bind("c1").run(); } catch { /* swallowed */ } later.push("after a write"); return reply(400, "swallowed"); },
    batch: async (d) => { await d.batch([d.prepare("SELECT 1"), d.prepare("DELETE FROM customers")]).catch(() => null); later.push("after a batch"); return reply(400, "swallowed"); },
    together: async (d) => { await d.transaction((t) => t.prepare("INSERT INTO kv_config (key, value) VALUES ('t', '1')").run()).catch(() => null); later.push("after a transaction"); return reply(400, "swallowed"); },
    unwaited: async (d) => { void d.prepare("DELETE FROM customers").run(); await d.prepare("SELECT 1").all(); return reply(400, "too early"); },
    locked: async (d) => { await d.prepare("SELECT id FROM customers FOR UPDATE").all().catch(() => null); return reply(400, "swallowed"); },
  };
  for (const [name, run] of Object.entries(cases)) {
    const r = await trial("POST", "/api/customers", {}, { send: () => run(currentTrial().db) });
    assert.deepEqual([r.answered, r.why], [false, "write"], name);
  }
  assert.deepEqual(later, []);
  nothingChanged();
});

test("filling up old rows ends a trial only while there is a row to fill", async () => {
  unchanged = everything();
  const fill = (name) => async () => { await currentTrial().db.prepare(`UPDATE customers SET phone = '111' WHERE name = '${name}'`).run(); return reply(400, "Pick a supplier"); };
  assert.deepEqual(await trial("POST", "/api/customers", {}, { send: fill("Nobody") }), { answered: true, status: 400, body: { success: false, error: "Pick a supplier" } });
  assert.equal((await trial("POST", "/api/customers", {}, { send: fill("Shop One") })).why, "write");
  // Both routes tidy old rows before they look at the change.
  const order = await trial("POST", "/api/sales-orders", { customerId: "c1", hookkaExpectedDD: "Test", items: [{ productId: "p1", quantity: 1 }] });
  assert.deepEqual([order.status, /not a valid date/.test(order.body?.error)], [400, true], JSON.stringify(order));
  runSync(db.database, "DROP INDEX IF EXISTS idx_rm_item_code_unique");
  unchanged = everything();
  const material = await trial("POST", "/api/raw-materials", {});
  assert.equal(material.status, 400, JSON.stringify(material));
  nothingChanged();
});

test("Postgres itself refuses a write that looks like a read", async () => {
  runSync(db.database, "CREATE FUNCTION t_sneaky() RETURNS int LANGUAGE sql AS $f$ INSERT INTO kv_config (key, value) VALUES ('sneaky', '1'); SELECT 1 $f$");
  unchanged = everything();
  const r = await trial("POST", "/api/customers", {}, { send: async () => { await currentTrial().db.prepare("SELECT t_sneaky()").all().catch(() => null); return reply(400, "swallowed"); } });
  assert.deepEqual([r.answered, r.why], [false, "database"]);
  assert.match(r.detail, /read-only transaction/);
  nothingChanged();
});

test("no call leaves the server, and nothing goes on after the trial", async () => {
  unchanged = everything();
  const { claudeFetch, setClaudeForwarder } = await import("../../src/api/lib/claude-fetch.ts");
  setClaudeForwarder({ fetch: async () => { fetched.push("forwarder"); return reply(200); } });
  try {
    for (const out of [() => fetch("https://outside.invalid"), () => claudeFetch({}, "test"), (e) => e.PO_EMISSION_QUEUE.send({})]) {
      const r = await trial("POST", "/api/customers", {}, { send: async (_q, e) => { await out(e); return reply(400, "no"); } });
      assert.deepEqual([r.answered, r.why], [false, "outside"]);
    }
  } finally {
    setClaudeForwarder(undefined);
  }
  const seen = {};
  const r = await trial("POST", "/api/customers", {}, { send: async (_q, e, ctx) => {
    Object.assign(seen, e);
    const d = currentTrial().db;
    await e.SESSION_CACHE.put("k", "v");
    ctx.waitUntil(new Promise((done) => setTimeout(done, 50)).then(() => fetch("https://late.invalid")).then(() => fetched.push("went on")));
    ctx.waitUntil(new Promise((done) => setTimeout(done, 50)).then(() => d.prepare("SELECT 1").all()).then(() => fetched.push("read on")));
    return reply(400, "Give a name");
  } });
  assert.deepEqual(r, { answered: true, status: 400, body: { success: false, error: "Give a name" } });
  for (const k of ["HYPERDRIVE", "DATABASE_URL", "REVIEW_FILES", "ERP_METRICS"]) assert.equal(k in seen, false, k);
  await new Promise((done) => setTimeout(done, 200));
  const slow = await trial("POST", "/api/customers", {}, { limitMs: 300, send: async () => { await currentTrial().db.prepare("SELECT pg_sleep(5)").all(); return reply(400, "late"); } });
  assert.equal(slow.answered, false);
  assert.ok(["slow", "database"].includes(slow.why), slow.why);
  nothingChanged();
  // Everybody else's calls are passed on.
  await assert.rejects(fetch("https://others.invalid"), /no network/);
  assert.deepEqual(fetched.splice(0), ["https://others.invalid"]);
});

test("a trial cannot be asked for from outside, nor used for another token or address", async () => {
  unchanged = everything();
  const body = { code: "300-Z009", name: "From Outside", companyName: "x" };
  for (const h of [{}, { [MCP_INNER_HEADER]: mcpInnerSecret() }, { [MCP_INNER_HEADER]: mcpInnerSecret(), "x-hookka-mcp-trial": "1", "x-hookka-mcp-action": "trial" }]) {
    rememberVerified(accessToken, WHO);
    const r = await call("POST", "/api/customers", body, { ...AI, ...h });
    assert.equal(r.status, 403, JSON.stringify(r.body));
  }
  const other = await trial("POST", "/api/customers", body, { tokenId: "another-token" });
  assert.equal(other.status, 403);
  const elsewhere = await trial("POST", "/api/customers", body, { send: (r, e, c) => app.fetch(new Request("http://localhost/api/suppliers", { method: "POST", headers: r.headers, body: "{}" }), e, c) });
  assert.equal(elsewhere.status, 403);
  nothingChanged();
});

const tool = async (name, args) => {
  const r = await call("POST", "/api/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, AI);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const parts = r.body.result.content.map((c) => c.text);
  let json = {};
  try { json = JSON.parse(parts[0]); } catch { /* words */ }
  return { refused: !!r.body.result.isError, text: parts[0], json, parts };
};
const waiting = () => db.raw.prepare("SELECT count(*) AS n FROM mcp_pending_actions").get().n;

test("a proposal Hookka would refuse is refused with the route's own words; nothing waits", async () => {
  const before = waiting();
  const bad = { method: "POST", path: "/api/products", body: { name: "No code" } };
  const said = (await trial(bad.method, bad.path, bad.body)).body.error;
  const r = await tool("propose_change", bad);
  assert.equal(r.refused, true, r.text);
  assert.equal(r.text, `Hookka would refuse this change: ${said.replace(/\.$/, "")}.`);
  assert.equal(waiting(), before);
  assert.deepEqual(fetched.splice(0), []);
});

test("a good proposal waits as before, and saves after the yes", async () => {
  const p = await tool("propose_change", { method: "POST", path: "/api/customers", body: { code: "300-Q001", name: "Shop Two", contactName: "Front Desk" } });
  assert.equal(p.refused, false, p.text);
  assert.ok(p.json.confirmationId, p.text);
  const made = () => db.raw.prepare("SELECT name AS n, contact_name AS c FROM customers WHERE code = '300-Q001'").get();
  assert.equal(made(), undefined);
  const done = await tool("confirm_action", { confirmationId: p.json.confirmationId });
  assert.equal(done.refused, false, done.text);
  assert.deepEqual(made(), { n: "Shop Two", c: "Front Desk" });
});

test("a customer's own options and surcharges: proposed with the old amounts, approved in Hookka, the other options stay (BUG-2026-12-29-164448)", async () => {
  const stored = () => JSON.parse(db.raw.prepare("SELECT value AS v FROM kv_config WHERE key = 'variants-config:c1'").get().v);
  const start = { specials: [{ value: "Cover", priceSen: 5000 }, { value: "Backrest", priceSen: 0 }], fabrics: ["F1"] };
  db.raw.prepare("INSERT INTO kv_config (key, value) VALUES (?, ?)").run("variants-config:c1", JSON.stringify(start));
  const specials = [{ value: "Cover", priceSen: 5000 }, { value: "Backrest", priceSen: 5000 }];
  const shop = db.raw.prepare("SELECT name AS n FROM customers WHERE id = 'c1'").get().n;
  for (const key of ["variants-config%3Ac1", "variants-config:c1"]) {
    const p = await tool("propose_change", { method: "PUT", path: `/api/kv-config/${key}`, body: { specials } });
    assert.equal(p.refused, false, `${key}: ${p.text}`);
    assert.equal(p.json.risk, "HIGH");
    const done = await tool("confirm_action", { confirmationId: p.json.confirmationId });
    assert.equal(done.refused, false, done.text);
    const list = await call("GET", "/api/mcp-admin/me/approvals", undefined);
    const titles = list.body.data.approvals.map((x) => x.title);
    assert.ok(titles.some((t) => t.includes(shop)), JSON.stringify(titles));
    assert.deepEqual(stored(), start, "nothing is saved before the person's own Approve");
    if (key.includes("%")) continue;
    const ok = await call("POST", `/api/mcp-admin/me/approvals/${p.json.confirmationId}/approve`, {});
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual(stored(), { ...start, specials }, JSON.stringify(ok.body));
  }
  const less = await tool("propose_change", { method: "PUT", path: "/api/kv-config/variants-config:c1", body: { specials: specials.slice(1) } });
  assert.equal(less.refused, true, "an option left out would be deleted");
  const read = await tool("erp_get", { path: "/api/kv-config/variants-config:c1" });
  assert.equal(read.refused, true, "the settings stay closed for erp_get");
});
