// ---------------------------------------------------------------------------
// security-hk04-read-gates.test.mjs — HK-04 (security audit 2026-12-15).
//
// Finance, purchasing and HR read endpoints answered ANY logged-in account:
// the SPA hid the pages, the API did not. Each endpoint below now refuses a
// role that holds none of the modules whose screens read it (see
// src/api/lib/read-gates.ts) with a 403 naming the missing permission — the
// shape the RBAC loop in docs/RBAC-REMEDIATION.md asks for ("asserting no rows
// came back is not a test").
//
// Behavioural: each real router is mounted with a fake, empty DB (no network,
// no real data) and a role stamped on the context the way auth-middleware does.
// On main every "denied" case below answers 200 (or a DB-shaped error), never 403.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { Hono } from "hono";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  // Native type-stripping handles the .ts import without a loader.
}

// An empty database: every SELECT returns nothing, every write succeeds. The
// role_permissions JOIN (for a role not defined in code) returns no grants.
function emptyDb() {
  const stmt = (sql) => {
    const st = {
      sql,
      bind() {
        return st;
      },
      async first() {
        return null;
      },
      async all() {
        return { results: [] };
      },
      async run() {
        return { success: true, meta: { changes: 0 } };
      },
      async raw() {
        return [];
      },
    };
    return st;
  };
  return {
    prepare: stmt,
    async batch(list) {
      return list.map(() => ({ success: true, results: [] }));
    },
  };
}

const ctx = { waitUntil() {}, passThroughOnException() {} };

async function call(routeFile, mount, path, role) {
  const { default: routes } = await import(`../src/api/routes/${routeFile}`);
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", emptyDb());
    c.set("orgId", "zztest-org");
    if (role) c.set("userRole", role);
    await next();
  });
  app.route(mount, routes);
  return app.request(`${mount}${path}`, {}, {}, ctx);
}

// [route file, mount, path, a role that must be REFUSED, a role that must PASS the gate]
// Roles are the code-defined ones in src/api/lib/role-policy.ts (HR, SALES,
// QA, OFFICE, R_AND_D); ZZTEST_NO_GRANTS stands for a table role with no rows.
const CASES = [
  ["cash-flow.ts", "/api/cash-flow", "", "HR", "SUPER_ADMIN", "cash-flow:read"],
  // Office sees everything EXCEPT finance (owner 2026-08-04).
  ["cash-flow.ts", "/api/cash-flow", "", "OFFICE", "SUPER_ADMIN", "cash-flow:read"],
  ["stock-value.ts", "/api/stock-value", "", "SALES", "SUPER_ADMIN", "stock-value:read"],
  ["stock-value.ts", "/api/stock-value", "/zztest-sv-1", "SALES", "SUPER_ADMIN", "stock-value:read"],
  ["forecasts.ts", "/api/forecasts", "", "OFFICE", "SUPER_ADMIN", "forecasts:read"],
  ["purchase-invoices.ts", "/api/purchase-invoices", "", "HR", "QA", "purchase-invoices:read"],
  ["purchase-invoices.ts", "/api/purchase-invoices", "/zztest-pi-1", "SALES", "QA", "purchase-invoices:read"],
  ["suppliers.ts", "/api/suppliers", "", "HR", "QA", "suppliers:read"],
  ["suppliers.ts", "/api/suppliers", "/zztest-sup-1", "HR", "QA", "suppliers:read"],
  ["supplier-materials.ts", "/api/supplier-materials", "", "HR", "QA", "suppliers:read"],
  ["supplier-materials.ts", "/api/supplier-materials", "/zztest-sm-1", "HR", "QA", "suppliers:read"],
  ["price-history.ts", "/api/price-history", "", "HR", "QA", "price-history:read"],
  ["goods-in-transit.ts", "/api/goods-in-transit", "", "SALES", "QA", "goods-in-transit:read"],
  ["goods-in-transit.ts", "/api/goods-in-transit", "/zztest-git-1", "SALES", "QA", "goods-in-transit:read"],
  ["customers.ts", "/api/customers", "", "HR", "SALES", "customers:read"],
  ["customers.ts", "/api/customers", "/zztest-cust-1", "HR", "SALES", "customers:read"],
  ["working-hour-entries.ts", "/api/working-hour-entries", "?from=2026-12-01&to=2026-12-02", "SALES", "HR", "attendance:read"],
  ["working-hour-entries.ts", "/api/working-hour-entries", "/daily-breakdown?from=2026-12-01&to=2026-12-02", "QA", "HR", "attendance:read"],
  ["working-hour-entries.ts", "/api/working-hour-entries", "/summary?from=2026-12-01&to=2026-12-02", "ZZTEST_NO_GRANTS", "HR", "attendance:read"],
  ["working-hour-entries.ts", "/api/working-hour-entries", "/dept-category-summary?from=2026-12-01&to=2026-12-02", "ZZTEST_NO_GRANTS", "SALES", "attendance:read"],
];

for (const [file, mount, path, denied, allowed, missing] of CASES) {
  test(`HK-04: GET ${mount}${path.split("?")[0]} refuses ${denied} (403 ${missing})`, async () => {
    const res = await call(file, mount, path, denied);
    assert.equal(res.status, 403, `${denied} must be refused`);
    const j = await res.json();
    assert.equal(j.missingPermission, missing);
  });
  test(`HK-04: GET ${mount}${path.split("?")[0]} still lets ${allowed} through the gate`, async () => {
    const res = await call(file, mount, path, allowed);
    assert.ok(![401, 403].includes(res.status), `${allowed} must pass the gate (got ${res.status})`);
  });
  test(`HK-04: GET ${mount}${path.split("?")[0]} with no session role is 401`, async () => {
    const res = await call(file, mount, path, null);
    assert.equal(res.status, 401);
  });
}

// Supplier bank accounts: a role that may read the supplier list for a picker
// (R&D through Service Cases) gets the row with the account blanked.
function supplierDb() {
  const db = emptyDb();
  const row = {
    id: "zztest-sup-1",
    code: "ZZTEST-SUP",
    name: "ZZTEST Supplier Sdn Bhd",
    orgId: "zztest-org",
    bank_account: "ZZTEST BANK 000-111-222",
  };
  db.prepare = (sql) => {
    const st = {
      bind() {
        return st;
      },
      async first() {
        return /FROM suppliers WHERE id = \?/i.test(sql) ? { ...row } : null;
      },
      async all() {
        return /FROM suppliers WHERE orgId = \?/i.test(sql) ? { results: [{ ...row }] } : { results: [] };
      },
      async run() {
        return { success: true };
      },
    };
    return st;
  };
  return db;
}

async function supplierCall(path, role) {
  const { default: routes } = await import("../src/api/routes/suppliers.ts");
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", supplierDb());
    c.set("orgId", "zztest-org");
    c.set("userRole", role);
    await next();
  });
  app.route("/api/suppliers", routes);
  return app.request(`/api/suppliers${path}`, {}, {}, ctx);
}

test("HK-04: supplier bank account is blanked for a picker-only reader (R&D), kept for QA", async () => {
  for (const path of ["", "/zztest-sup-1"]) {
    const rd = await (await supplierCall(path, "R_AND_D")).json();
    const rdRow = Array.isArray(rd.data) ? rd.data[0] : rd.data;
    assert.equal(rdRow.bankAccount, "", `R&D must not see the bank account (${path || "list"})`);
    assert.equal(rdRow.name, "ZZTEST Supplier Sdn Bhd", "the rest of the row is unchanged");
    const qa = await (await supplierCall(path, "QA")).json();
    const qaRow = Array.isArray(qa.data) ? qa.data[0] : qa.data;
    assert.equal(qaRow.bankAccount, "ZZTEST BANK 000-111-222", `QA keeps it (${path || "list"})`);
  }
});
