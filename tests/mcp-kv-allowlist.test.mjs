// PUT /api/kv-config/<key> through the AI connector: only the business-key
// allowlist (mcp-change.ts KV_BUSINESS_KEYS), checked when the catalog loads,
// at propose time and again at execute time. ZZTEST values only.
import test from "node:test";
import assert from "node:assert/strict";
import { fakeDb } from "./_mcp-fake-db.mjs";

const ch = await import("../src/api/lib/mcp-change.ts");
const wa = await import("../src/api/lib/mcp-write-actions.ts");
const actions = await import("../src/api/lib/mcp-actions.ts");

async function harness(current = {}) {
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
    userId: "zztest-u1",
    userName: "ZZTEST Admin",
    role: "SUPER_ADMIN",
    now: () => Date.parse("2026-12-17T02:00:00Z"),
    can: async () => true,
    read: async (path) => (path in current ? { status: 200, body: { success: true, data: current[path] } } : { status: 404, body: { success: false } }),
    write: async (_id, req) => {
      writes.push(req);
      return { status: 200, body: { success: true } };
    },
  };
  return { deps, writes };
}

test("an allowlisted business key is callable at high tier (GST rate)", async () => {
  assert.equal(ch.kvKeyAllowed("gst_rate_pct"), true);
  assert.equal(ch.matchRoute("PUT", "/api/kv-config/gst_rate_pct").route.tier, "high");
  const { deps, writes } = await harness({ "/api/kv-config/gst_rate_pct": { pct: 6 } });
  const p = await wa.proposeChange(deps, "propose_change", { method: "PUT", path: "/api/kv-config/gst_rate_pct", body: { pct: 8 } });
  assert.equal(p.ok, true, p.text);
  assert.equal(p.tier, "high");
  assert.equal(writes.length, 0, "a proposal writes nothing");
});

test("the AI connector's own settings keys are refused at propose time", async () => {
  const { deps, writes } = await harness({ "/api/kv-config/mcp_actions_enabled": { enabled: false } });
  for (const key of ["mcp_actions_enabled", "mcp_module_high_accounting", "mcp_proactive_settings"]) {
    assert.equal(ch.kvKeyAllowed(key), false, key);
    assert.equal(ch.matchRoute("PUT", `/api/kv-config/${key}`).route.tier, "never", key);
    const p = await wa.proposeChange(deps, "propose_change", { method: "PUT", path: `/api/kv-config/${key}`, body: { enabled: true } });
    assert.equal(p.ok, false, key);
  }
  assert.equal(writes.length, 0);
});

test("an unknown key, a secret-like key and the system / session settings are refused", async () => {
  const { deps, writes } = await harness({ "/api/kv-config/zztest_unknown_key": { a: 1 }, "/api/kv-config/settings-system": { sessionTimeoutHours: 8 } });
  for (const key of ["zztest_unknown_key", "zztest_api_key", "zztest_webhook_url", "role_permissions_zztest", "settings-system"]) {
    assert.equal(ch.kvKeyAllowed(key), false, key);
    const p = await wa.proposeChange(deps, "propose_change", { method: "PUT", path: `/api/kv-config/${key}`, body: { a: 2 } });
    assert.equal(p.ok, false, key);
    assert.equal(ch.changeRequestAllowed({ method: "PUT", path: `/api/kv-config/${key}`, body: { a: 2 } }).ok, false, key);
  }
  assert.equal(writes.length, 0);
});

test("the catalog JSON cannot open a key the allowlist does not hold", () => {
  for (const path of ["/api/kv-config/zztest_new_setting", "/api/kv-config/zztest_secret_token", "/api/kv-config/mcp_zztest"]) {
    const r = ch.enforceCatalogRoute({ method: "PUT", path, module: "kv-config", file: "x", permissions: ["users:update"], bodyKeys: [], readsBody: true, bodyPassedOn: true, beforePath: path, audit: "none", tier: "normal", reason: "" });
    assert.equal(r.tier, "never", path);
    assert.match(r.reason, /allowlist/);
  }
  const ok = ch.enforceCatalogRoute({ method: "PUT", path: "/api/kv-config/public_holidays", module: "kv-config", file: "x", permissions: [], bodyKeys: [], readsBody: true, bodyPassedOn: true, beforePath: null, audit: "none", tier: "normal", reason: "" });
  assert.equal(ok.tier, "normal");
  // Every catalogued key route that is not never is on the allowlist.
  for (const r of ch.CATALOG) {
    if (!r.path.startsWith("/api/kv-config/") || r.tier === "never") continue;
    const key = r.path.slice("/api/kv-config/".length);
    assert.ok(key.startsWith(":key{variants-config") || ch.kvKeyAllowed(key), r.path);
  }
});

test("execute time: a stored request for a key off the allowlist is refused before any write", async () => {
  const { deps, writes } = await harness();
  // A customer's Maintenance copy is allowed; its encoded form too.
  assert.equal(ch.kvKeyAllowed("variants-config:zz-c-1"), true);
  assert.equal(ch.kvKeyOf("/api/kv-config/variants-config%3Azz-c-1"), "variants-config:zz-c-1");
  assert.equal(ch.kvKeyAllowed("variants-config:../mcp"), false);
  const o = await ch.runChange({ ...deps, audit: async () => {} }, "c1", {
    name: "x",
    module: "kv-config",
    tier: "high",
    requests: [{ method: "PUT", path: "/api/kv-config/mcp_actions_enabled", body: { enabled: true } }],
    docs: [],
    title: "",
  });
  assert.equal(o.ok, false);
  assert.match(o.text, /write fence|never/);
  assert.equal(writes.length, 0);
});

test("company details: other fields stay high, bank name / account are refused at any depth", async () => {
  const company = { companyName: "ZZTEST Sdn Bhd", address: "ZZTEST KL", bankName: "ZZTEST Bank", bankAccountNo: "ZZTEST-0001" };
  const { deps, writes } = await harness({ "/api/kv-config/settings-company-hookka": company });
  const ok = await wa.proposeChange(deps, "propose_change", { method: "PUT", path: "/api/kv-config/settings-company-hookka", body: { address: "ZZTEST Seremban" } });
  assert.equal(ok.ok, true, ok.text);
  assert.equal(ok.tier, "high");
  for (const body of [{ bankAccountNo: "ZZTEST-9999" }, { bankName: "ZZTEST Other" }, { address: "x", bank: { account: "ZZTEST-9999" } }, { bankDetails: { no: "ZZTEST-9999" } }]) {
    for (const key of ["settings-company-hookka", "settings-company-ohana"]) {
      const p = await wa.proposeChange(deps, "propose_change", { method: "PUT", path: `/api/kv-config/${key}`, body });
      assert.equal(p.ok, false, `${key} ${JSON.stringify(body)}`);
      assert.equal(ch.changeRequestAllowed({ method: "PUT", path: `/api/kv-config/${key}`, body }).ok, false, `${key} fence ${JSON.stringify(body)}`);
    }
  }
  assert.equal(ch.hasBankKey({ address: "x", notes: "bank holiday" }), false);
  // Execute time: a stored request with a bank field is refused before any write.
  const o = await ch.runChange({ ...deps, audit: async () => {} }, "c2", { name: "x", module: "kv-config", tier: "high", requests: [{ method: "PUT", path: "/api/kv-config/settings-company-hookka", body: { bankAccountNo: "ZZTEST-9999" } }], docs: [], title: "" });
  assert.equal(o.ok, false);
  assert.equal(writes.length, 0);
});

test("bank details are refused on EVERY route, at propose and at execute (workers, other parties, customers, suppliers)", async () => {
  const current = {
    "/api/workers/zz-w-1": { id: "zz-w-1", name: "ZZTEST Worker" },
    "/api/accounting/other-parties/zz-op-1": { id: "zz-op-1", name: "ZZTEST Party" },
    "/api/customers/zz-c-1": { id: "zz-c-1", name: "ZZTEST Customer" },
    "/api/suppliers/zz-s-1": { id: "zz-s-1", name: "ZZTEST Supplier" },
  };
  const { deps, writes } = await harness(current);
  const calls = [
    ["PUT", "/api/workers/zz-w-1"],
    ["POST", "/api/workers"],
    ["PUT", "/api/accounting/other-parties/zz-op-1"],
    ["POST", "/api/accounting/other-parties"],
    ["PUT", "/api/customers/zz-c-1"],
    ["POST", "/api/customers"],
    ["PUT", "/api/suppliers/zz-s-1"],
    ["POST", "/api/suppliers"],
  ];
  const bodies = [{ bankAccount: "ZZTEST-9999" }, { bankName: "ZZTEST Bank" }, { name: "x", bank: { accountNo: "ZZTEST-9999" } }, { iban: "ZZTEST" }, { swiftCode: "ZZTEST" }, { accountNumber: "ZZTEST-1" }];
  for (const [method, path] of calls) {
    for (const body of bodies) {
      const fence = ch.changeRequestAllowed({ method, path, body });
      assert.equal(fence.ok, false, `fence ${method} ${path} ${JSON.stringify(body)}`);
      const p = await wa.proposeChange(deps, "propose_change", { method, path, body });
      assert.equal(p.ok, false, `propose ${method} ${path} ${JSON.stringify(body)}`);
    }
    const o = await ch.runChange({ ...deps, audit: async () => {} }, `c-${method}-${path}`, { name: "x", module: ch.matchRoute(method, path).route.module, tier: "high", requests: [{ method, path, body: { bankAccount: "ZZTEST-9999" } }], docs: [], title: "" });
    assert.equal(o.ok, false, `execute ${method} ${path}`);
    assert.match(o.text, /bank details/, o.text);
  }
  assert.equal(writes.length, 0);
  // No catalogued route offers a bank key; an amount (bankChargeSen) is not a bank detail.
  for (const r of ch.CATALOG) assert.ok(!r.bodyKeys.some((k) => ch.isBankKey(k) && ch.COMPANY_ACCOUNT_KEYS[`${r.method} ${r.path}`]?.key !== k), `${r.method} ${r.path}`);
  assert.equal(ch.isBankKey("bankChargeSen"), false);
  assert.equal(ch.hasBankKey({ name: "x", notes: "bank holiday", banking: undefined }), true, "a key named banking* is treated as bank");
});

test("payments / cash-flow may pick one of the company's OWN registered accounts; anything else is refused at propose and execute", async () => {
  const current = {
    "/api/accounting/coa": [
      { code: "ZZTEST-310-001", name: "ZZTEST Bank", specialAccountType: "SBK" },
      { code: "ZZTEST-320-001", name: "ZZTEST Petty Cash", specialAccountType: "SCH" },
      { code: "ZZTEST-500-001", name: "ZZTEST Expense", specialAccountType: null },
    ],
  };
  const { deps, writes } = await harness(current);
  // GET /api/cash-flow answers { bankAccounts } at the top level.
  deps.read = async (path) =>
    path === "/api/cash-flow" ? { status: 200, body: { bankAccounts: [{ id: "zz-ba-1", name: "ZZTEST Current" }] } } : path in current ? { status: 200, body: { success: true, data: current[path] } } : { status: 404, body: { success: false } };
  for (const [k, spec] of Object.entries(ch.COMPANY_ACCOUNT_KEYS)) {
    const [method, path] = k.split(" ");
    assert.ok(ch.matchRoute(method, path).route.bodyKeys.includes(spec.key), `${k} keeps ${spec.key}`);
  }
  const pay = (bankAccount) => ({ method: "POST", path: "/api/accounting/other-party-payments", body: { partyId: "zz-op-1", date: "2026-12-17", reference: "ZZTEST", bankAccount } });
  const rec = (bankAccount) => ({ method: "POST", path: "/api/payments", body: { customerId: "zz-c-1", amount: 1, date: "2026-12-17", method: "BANK_TRANSFER", bankAccount } });
  const cf = (bankAccountId) => ({ method: "POST", path: "/api/cash-flow", body: { bankAccountId, date: "2026-12-17", amountSen: 100, type: "DEPOSIT" } });
  // Registered: the fence lets the key through and the registered check passes.
  for (const r of [pay("ZZTEST-310-001"), rec("ZZTEST-320-001"), cf("zz-ba-1")]) {
    assert.equal(ch.changeRequestAllowed(r).ok, true, JSON.stringify(r.body));
    assert.equal(await ch.companyAccountError(deps.read, r), null, JSON.stringify(r.body));
  }
  // Unregistered, not a bank / cash account, or a raw account number / free text: refused.
  for (const r of [pay("ZZTEST-999"), pay("ZZTEST-500-001"), rec("1234567890123"), rec("Maybank 5140 1234 5678"), cf("zz-ba-404"), cf({ id: "zz-ba-1" })]) {
    assert.notEqual(await ch.companyAccountError(deps.read, r), null, JSON.stringify(r.body));
    const p = await wa.proposeChange(deps, "propose_change", r);
    assert.equal(p.ok, false, `propose ${JSON.stringify(r.body)}`);
    assert.match(p.text, /registered|account number/, p.text);
    const o = await ch.runChange({ ...deps, audit: async () => {} }, `c-acct-${Math.random()}`, { name: "x", module: ch.matchRoute(r.method, r.path).route.module, tier: "high", requests: [r], docs: [], title: "" });
    assert.equal(o.ok, false, `execute ${JSON.stringify(r.body)}`);
    assert.match(o.text, /registered|account number/, o.text);
  }
  // Only that one key on those routes: any other bank key with it is still refused, and other routes keep the block.
  assert.equal(ch.changeRequestAllowed({ ...pay("ZZTEST-310-001"), body: { ...pay("ZZTEST-310-001").body, bankName: "ZZTEST" } }).ok, false);
  assert.equal(ch.changeRequestAllowed({ method: "PUT", path: "/api/accounting/other-parties/zz-op-1", body: { bankAccount: "ZZTEST-310-001" } }).ok, false);
  assert.equal(writes.length, 0);
});
