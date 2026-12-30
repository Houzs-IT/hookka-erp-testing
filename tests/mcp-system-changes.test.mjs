// system_changes (the whole-system change log) and the usage-coverage script.
// Pure units; the end-to-end permission scoping is in the golden exam (mcp/golden).
import { test } from "node:test";
import assert from "node:assert/strict";

const M = await import("../src/api/lib/audit-modules.ts");
const S = await import("../src/api/lib/mcp-system-changes.ts");
const U = await import("../scripts/mcp-usage-coverage.mjs");

test("audit modules: aliases map to their module, security events are Super Admin only", async () => {
  assert.equal(M.auditModuleOf("sales_orders").perm, "sales-orders");
  assert.equal(M.auditModuleOf("journals").perm, "accounting");
  assert.equal(M.auditModuleOf("employees").perm, "workers");
  assert.equal(M.auditModuleOf("job-cards").perm, "job-cards");
  for (const r of ["auth", "auth-totp", "users", "user-permissions", "ai-connector", "kv-config", "bad_password"]) {
    assert.equal(M.auditModuleOf(r).superOnly, true, r);
    assert.equal(await M.mayReadAudit(r, "ADMIN", () => true), false, `${r}: ADMIN`);
    assert.equal(await M.mayReadAudit(r, "READ_ONLY", () => true), false, `${r}: *:read`);
    assert.equal(await M.mayReadAudit(r, "SUPER_ADMIN", () => false), true, `${r}: SUPER_ADMIN`);
  }
  assert.equal(await M.mayReadAudit("journals", "ZZTEST", (p) => p === "accounting"), true);
  assert.equal(await M.mayReadAudit("journals", "ZZTEST", (p) => p === "sales-orders"), false);
});

test("identity and sign-in keys are removed at every level, other keys kept", () => {
  const { value, removed } = M.stripNeverShown({ a: 1, passwordHash: "x", nested: [{ icNumber: "x", bank_account: "x", passport: "x", totpSecret: "x", pin: "x", phone: "p", pinned: true, spinCount: 2 }] });
  assert.equal(removed, true);
  assert.deepEqual(value, { a: 1, nested: [{ phone: "p", pinned: true, spinCount: 2 }] });
  assert.equal(M.stripNeverShown({ status: "A", shipping: 1, topic: "t" }).removed, false);
});

test("sources read as words", () => {
  assert.equal(S.sourceWord("ui"), "web");
  assert.equal(S.sourceWord("scan"), "worker app");
  assert.equal(S.sourceWord("ai-connector"), "AI connector");
  assert.equal(S.sourceWord("cron"), "scheduled job");
});

test("feed: a row from a module the person may not read is dropped even if the route sent it", async () => {
  const deps = {
    get: async () => ({ ok: true, status: 200, body: { scope: {}, data: [
      { resource: "sales-orders", action: "update", before: { companySOId: "ZZTEST-SO-9", status: "A" }, after: { companySOId: "ZZTEST-SO-9", status: "B" }, ts: "2026-12-01T00:00:00Z" },
      { resource: "payroll", action: "update", before: { basicSalarySen: 1 }, after: { basicSalarySen: 2 }, ts: "2026-12-01T00:00:00Z" },
    ] } }),
    mayRead: async (r) => r === "sales-orders",
    redactorFor: async () => (v) => ({ value: v, removed: new Set() }),
  };
  const o = await S.runSystemChanges(deps, { mode: "feed" });
  const out = JSON.parse(o.text);
  assert.equal(out.entries.length, 1);
  assert.equal(out.entries[0].document, "ZZTEST-SO-9");
  assert.deepEqual(out.entries[0].changes, [{ field: "status", from: "A", to: "B" }]);
  assert.match(out.notShown, /1 more row/);
});

test("feed: a search that stopped early says so in plain words, with how to go on", async () => {
  const run = async (more) => {
    const deps = {
      get: async () => ({ ok: true, status: 200, body: { scope: {}, data: [], ...more } }),
      mayRead: async () => true,
      redactorFor: async () => (v) => ({ value: v, removed: new Set() }),
    };
    return JSON.parse((await S.runSystemChanges(deps, { mode: "feed", document: "ZZTEST-1" })).text);
  };
  const { searchStopped } = await run({ searchStoppedAt: "2026-12-01T20:00:00.000Z" });
  assert.match(searchStopped, /^This search stopped early/);
  assert.match(searchStopped, /"to" set to 2026-12-02\. .*one module, person or action/);
  assert.equal((await run({})).searchStopped, undefined);
});

test("usage coverage: reads a summary, matches the catalog, sorts into three lists", () => {
  const rows = U.usageRows(JSON.stringify({ success: true, data: { byResourceAction: [
    { resource: "sales-orders", action: "update", n: 40 },
    { resource: "auth", action: "login", n: 99 },
    { resource: "zztest-nowhere", action: "update", n: 3 },
  ] } }));
  const r = U.coverage(rows, { min: 5 });
  assert.ok(r.aiCan.some((e) => e.module === "sales-orders" && e.action === "update"));
  assert.ok(!r.openUp.some((e) => e.module === "auth"), "sign-in is a hard rule, never a candidate");
  assert.ok(r.noRoute.some((e) => e.module === "zztest-nowhere"));
  for (const reason of ["worker phone app (worker PIN token), not an office login", "internal job (cron / service), not an employee action", "no-login / device / webhook route, not an employee action"]) {
    assert.ok(U.HARD_RULE.test(reason) || U.NOT_EMPLOYEE.test(reason), reason);
  }
  const byModule = U.usageRows(`Fields hidden for this person: price.\n${JSON.stringify({ byModule: [{ module: "grn", actions: { create: 7 } }] })}`);
  assert.deepEqual(byModule, [{ resource: "grn", action: "create", n: 7 }]);
});

test("nested bank details are removed too: bank: {account}, bankDetails", () => {
  const { value, removed } = M.stripNeverShown({ name: "ZZTEST", bank: { account: "ZZTEST-1", name: "ZZTEST Bank" }, bankDetails: { no: "ZZTEST-2" }, banking: "kept", bankruptcyFlag: false });
  assert.equal(removed, true);
  assert.deepEqual(value, { name: "ZZTEST", banking: "kept", bankruptcyFlag: false });
  const flat = M.stripNeverShown({ name: "ZZTEST", bankName: "ZZTEST Bank", bankCode: "ZZTEST", bankBranch: "ZZTEST KL", bank_name: "x" });
  assert.deepEqual(flat.value, { name: "ZZTEST" });
});

test("every audit resource written with a literal name maps to an ERP module or is a Super-Admin-only security event", async () => {
  const { readFileSync, readdirSync, statSync } = await import("node:fs");
  const { join } = await import("node:path");
  const files = [];
  const walk = (d) => {
    for (const f of readdirSync(d)) {
      const p = join(d, f);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".ts")) files.push(p);
    }
  };
  walk("src/api");
  const perms = new Set();
  const resources = new Set();
  for (const f of files) {
    const t = readFileSync(f, "utf8");
    for (const m of t.matchAll(/(?:requirePermission|hasPermission)\(\s*c\s*,\s*"([a-z0-9_-]+)"/g)) perms.add(m[1]);
    // emitAudit / buildAuditStatement / writeChanges events carry resource: "<name>"
    for (const m of t.matchAll(/resource:\s*"([A-Za-z0-9_-]+)"/g)) resources.add(m[1]);
  }
  assert.ok(resources.size > 50, "the scan found the audit writers");
  const orphan = [...resources].filter((r) => !M.SECURITY_RESOURCES.has(r) && !perms.has(M.auditModuleOf(r).perm)).sort();
  assert.deepEqual(orphan, [], "map these in lib/audit-modules.ts ALIAS (or SECURITY_RESOURCES)");
});
