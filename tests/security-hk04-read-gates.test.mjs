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

// ---------------------------------------------------------------------------
// Review M2 (2026-12-16): role_read_only is seeded with EVERY read and its
// legacy default is `*:read`, so a READ_ONLY account passed every gate above.
// READ_ONLY_NEVER_READS (lib/read-gates.ts) is now refused to READ_ONLY-kind
// accounts, and needs an explicit grant from anyone else.
// ---------------------------------------------------------------------------

/** emptyDb, but the role_permissions JOIN returns `grants` for any role. */
function grantsDb(grants) {
  const db = emptyDb();
  const base = db.prepare;
  db.prepare = (sql) => {
    const st = base(sql);
    if (/FROM role_permissions/i.test(sql)) {
      st.all = async () => ({ results: grants.map(([resource, action]) => ({ resource, action })) });
    }
    return st;
  };
  return db;
}

async function callWith(db, routeFile, mount, path, role) {
  const { default: routes } = await import(`../src/api/routes/${routeFile}`);
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("orgId", "zztest-org");
    c.set("userRole", role);
    await next();
  });
  app.route(mount, routes);
  return app.request(`${mount}${path}`, {}, {}, ctx);
}

const RESTRICTED_CASES = [
  ["cash-flow.ts", "/api/cash-flow", ""],
  ["stock-value.ts", "/api/stock-value", ""],
  ["forecasts.ts", "/api/forecasts", ""],
  ["purchase-invoices.ts", "/api/purchase-invoices", ""],
  ["working-hour-entries.ts", "/api/working-hour-entries", "?from=2026-12-01&to=2026-12-02"],
  ["working-hour-entries.ts", "/api/working-hour-entries", "/summary?from=2026-12-01&to=2026-12-02"],
];

for (const [file, mount, path] of RESTRICTED_CASES) {
  test(`HK-04 M2: READ_ONLY (legacy *:read) is refused GET ${mount}${path.split("?")[0]}`, async () => {
    const res = await callWith(emptyDb(), file, mount, path, "READ_ONLY");
    assert.equal(res.status, 403);
  });
  test(`HK-04 M2: STAFF is refused GET ${mount}${path.split("?")[0]} even with every read seeded`, async () => {
    const every = ["cash-flow", "stock-value", "forecasts", "accounting", "purchase-invoices", "dashboard",
      "attendance", "workers", "payroll", "production-orders", "scheduling"].map((r) => [r, "read"]);
    const res = await callWith(grantsDb(every), file, mount, path, "STAFF");
    assert.equal(res.status, 403);
  });
  test(`HK-04 M2: a table role with only a blanket *:read is refused GET ${mount}${path.split("?")[0]}`, async () => {
    const res = await callWith(grantsDb([["*", "read"]]), file, mount, path, `ZZTEST_WILDCARD_${file}_${path.length}`);
    assert.equal(res.status, 403);
  });
}

test("HK-04 M2: a table role with an EXPLICIT accounting:read still reads cash-flow", async () => {
  const res = await callWith(grantsDb([["accounting", "read"]]), "cash-flow.ts", "/api/cash-flow", "", "ZZTEST_FINANCE_EXPLICIT");
  assert.ok(![401, 403].includes(res.status), `got ${res.status}`);
});

test("HK-04 M2: READ_ONLY still reads the non-finance masters (customers)", async () => {
  const res = await callWith(emptyDb(), "customers.ts", "/api/customers", "", "READ_ONLY");
  assert.ok(![401, 403].includes(res.status), `got ${res.status}`);
});

test("HK-04 M2: READ_ONLY never sees a supplier bank account", async () => {
  for (const path of ["", "/zztest-sup-1"]) {
    const j = await (await supplierCall(path, "READ_ONLY")).json();
    const row = Array.isArray(j.data) ? j.data[0] : j.data;
    assert.equal(row.name, "ZZTEST Supplier Sdn Bhd", "the row itself is still readable");
    assert.equal(row.bankAccount, "", `bank blanked for READ_ONLY (${path || "list"})`);
  }
});

function customerDb() {
  const db = emptyDb();
  const row = { id: "zztest-cust-1", code: "ZZTEST-C", name: "ZZTEST Customer", orgId: "zztest-org", bank_account: "ZZTEST BANK 999", isActive: 1 };
  db.prepare = (sql) => {
    const st = {
      bind() {
        return st;
      },
      async first() {
        return /FROM customers WHERE id = \?/i.test(sql) ? { ...row } : null;
      },
      async all() {
        return /FROM customers WHERE orgId = \?/i.test(sql) ? { results: [{ ...row }] } : { results: [] };
      },
      async run() {
        return { success: true };
      },
    };
    return st;
  };
  return db;
}

test("HK-04 M2: customer bank account — blank for READ_ONLY and Sales-readers, kept for Super Admin", async () => {
  for (const path of ["", "/zztest-cust-1"]) {
    for (const role of ["READ_ONLY", "QA"]) {
      const res = await callWith(customerDb(), "customers.ts", "/api/customers", path, role);
      if (res.status === 403) continue; // not a reader at all — nothing to leak
      const j = await res.json();
      const row = Array.isArray(j.data) ? j.data[0] : j.data;
      assert.equal(row.bankAccount, "", `${role} must not see the customer bank account (${path || "list"})`);
    }
    const sa = await (await callWith(customerDb(), "customers.ts", "/api/customers", path, "SUPER_ADMIN")).json();
    const saRow = Array.isArray(sa.data) ? sa.data[0] : sa.data;
    assert.equal(saRow.bankAccount, "ZZTEST BANK 999");
  }
});

// ---------------------------------------------------------------------------
// HK-04 review — the extras (2026-12-16).
// ---------------------------------------------------------------------------

/** A DB whose `table` SELECT returns `rows` (and role grants as grantsDb). */
function rowsDb(grants, match, rows) {
  const db = grantsDb(grants);
  const base = db.prepare;
  db.prepare = (sql) => {
    const st = base(sql);
    if (match.test(sql)) {
      st.all = async () => ({ results: rows });
      st.first = async () => rows[0] ?? null;
    }
    return st;
  };
  return db;
}

test("HK-04 review: PI source attachments open for PO and GRN readers too", async () => {
  const { fileReadRule } = await import("../src/lib/flow-files.ts");
  const rule = fileReadRule("purchase-invoice-source");
  assert.equal(rule.kind, "any");
  for (const r of ["purchase-invoices", "purchase-orders", "grn"]) assert.ok(rule.resources.includes(r), r);
  assert.equal(rule.resources[0], "purchase-invoices", "own resource first (READ_ONLY still refused)");
});

test("HK-04 review: the dashboards read a PI summary; the full PI list is no longer open to dashboard-only roles", async () => {
  const pi = { id: "zz-pi", piNo: "ZZTEST-PI-1", supplierId: "zz-sup", supplierName: "ZZTEST Supplier", invoiceDate: "2026-12-01", dueDate: "2026-12-31", amountSen: 12345, paidAmountSen: 0, status: "CONFIRMED", poRef: "ZZTEST-PO-1", remarks: "zz" };
  const db = () => rowsDb([["dashboard", "read"]], /FROM purchase_invoices/i, [pi]);
  const full = await callWith(db(), "purchase-invoices.ts", "/api/purchase-invoices", "", "ZZTEST_DASH_ONLY_A");
  assert.equal(full.status, 403, "dashboard:read alone no longer opens the full list");
  const sum = await callWith(db(), "purchase-invoices.ts", "/api/purchase-invoices", "/dashboard-summary", "ZZTEST_DASH_ONLY_B");
  assert.equal(sum.status, 200);
  const { data } = await sum.json();
  assert.deepEqual(Object.keys(data[0]).sort(), ["amountSen", "dueDate", "invoiceDate", "paidAmountSen", "piNo", "status", "supplierName"]);
  const ro = await callWith(db(), "purchase-invoices.ts", "/api/purchase-invoices", "/dashboard-summary", "READ_ONLY");
  assert.equal(ro.status, 403, "READ_ONLY is refused the summary too");
});

test("HK-04 review: customer price endpoints are gated; READ_ONLY gets no selling price", async () => {
  const hist = { id: "zz-h", customerProductId: "zz-cp", basePriceSen: 99900, price1Sen: 88800, seatHeightPrices: "[]", effectiveFrom: "2026-12-01", notes: "", createdAt: "2026-12-01" };
  const db = () => rowsDb([], /FROM customer_product_prices/i, [hist]);
  const hr = await callWith(db(), "customer-products.ts", "/api/customer-products", "/zz-cp/price-history", "HR");
  assert.equal(hr.status, 403, "HR has no customer / pricing module");
  const hr2 = await callWith(db(), "customer-products.ts", "/api/customer-products", "/price-for/zz-prod/zz-cust", "HR");
  assert.equal(hr2.status, 403);
  const ro = await callWith(db(), "customer-products.ts", "/api/customer-products", "/zz-cp/price-history", "READ_ONLY");
  assert.equal(ro.status, 200, "READ_ONLY may see the history rows");
  const row = (await ro.json()).data[0];
  assert.equal(row.basePriceSen, undefined, "but not the selling price");
  assert.equal(row.price1Sen, undefined);
  const sales = await callWith(db(), "customer-products.ts", "/api/customer-products", "/zz-cp/price-history", "SALES");
  assert.equal((await sales.json()).data[0].basePriceSen, 99900, "Sales (product-pricing) still sees it");
});

test("HK-04 review: worker pay fields only for payroll readers; pay-rules refused to READ_ONLY", async () => {
  const w = { id: "zz-w", empNo: "ZZ1", name: "ZZTEST Worker", status: "ACTIVE", basicSalarySen: 250000, dailyRateSen: 9000, efficiencyAllowanceSen: 5000, leadershipAllowanceSen: 0, bankName: "ZZ Bank", bankAccount: "0000-ZZTEST", workingHoursPerDay: 8, workingDaysPerMonth: 26 };
  const db = (grants) => rowsDb(grants, /FROM workers/i, [w]);
  const prod = await callWith(db([["workers", "read"]]), "workers.ts", "/api/workers", "", "ZZTEST_WORKERS_ONLY");
  assert.equal(prod.status, 200);
  const pw = (await prod.json()).data[0];
  assert.equal(pw.name, "ZZTEST Worker", "the person is still listed");
  for (const f of ["basicSalarySen", "dailyRateSen", "efficiencyAllowanceSen", "bankAccount", "bankName"]) {
    assert.equal(f in pw, false, `${f} hidden`);
  }
  const ro = await callWith(db([]), "workers.ts", "/api/workers", "/zz-w", "READ_ONLY");
  assert.equal("basicSalarySen" in (await ro.json()).data, false, "READ_ONLY: no salary on the detail either");
  const hr = await callWith(db([]), "workers.ts", "/api/workers", "", "HR");
  assert.equal((await hr.json()).data[0].basicSalarySen, 250000, "HR (payroll) still sees pay");

  const rules = await callWith(emptyDb(), "pay-rules.ts", "/api/pay-rules", "", "READ_ONLY");
  assert.equal(rules.status, 403);
});

test("HK-04 review: R&D labour hours need rd-projects; the cost only with product costing", async () => {
  const lh = { id: "zz-lh", projectId: "zz-p", teamMemberId: "zz-m", workDate: "2026-12-01", hours: 8, notes: "", createdAt: "2026-12-01", memberName: "ZZTEST", employmentType: "FULL_TIME", hourlyRateSen: 2000, monthlyFixedCostSen: 0 };
  const db = () => rowsDb([], /FROM rd_labour_hours/i, [lh]);
  const hr = await callWith(db(), "rd-projects.ts", "/api/rd-projects", "/zz-p/labour-hours", "HR");
  assert.equal(hr.status, 403);
  const office = await callWith(db(), "rd-projects.ts", "/api/rd-projects", "/zz-p/labour-hours", "OFFICE");
  assert.equal(office.status, 200);
  assert.equal((await office.json()).data[0].autoCostSen, null, "Office reads the hours, not the pay-derived cost");
  const rnd = await callWith(db(), "rd-projects.ts", "/api/rd-projects", "/zz-p/labour-hours", "R_AND_D");
  assert.equal(typeof (await rnd.json()).data[0].autoCostSen, "number", "R&D (product costing) sees the cost");
});

// ---------------------------------------------------------------------------
// HK-04 re-review (2026-12-16 #2): READ_ONLY_NEVER_READS is enforced centrally
// in requirePermission / hasPermission, not only in requireAnyRead.
// ---------------------------------------------------------------------------
import { readdirSync, readFileSync as readSrc } from "node:fs";

const { READ_ONLY_NEVER_READS } = await import("../src/api/lib/read-gates.ts");

function routeFiles(dir = "src/api/routes", out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = `${dir}/${e.name}`;
    if (e.isDirectory()) routeFiles(p, out);
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

/** Every (file, resource) whose route calls requirePermission(c, NEVER, "read"). */
function neverReadGates() {
  const found = [];
  for (const f of routeFiles()) {
    for (const m of readSrc(f, "utf8").matchAll(/requirePermission\(\s*c\s*,\s*"([\w-]+)"\s*,\s*"read"\s*\)/g)) {
      if (READ_ONLY_NEVER_READS.has(m[1])) found.push([f, m[1]]);
    }
  }
  return found;
}

async function gateWith(db, role, resource, fnName = "requirePermission") {
  const rbac = await import("../src/api/lib/rbac.ts");
  const app = new Hono();
  app.get("/x", async (c) => {
    c.set("DB", db);
    c.set("userRole", role);
    if (fnName === "hasPermission") return c.json({ ok: await rbac.hasPermission(c, resource, "read") });
    const denied = await rbac.requirePermission(c, resource, "read");
    return denied ?? c.json({ ok: true });
  });
  return app.request("/x", {}, {}, ctx);
}

test("HK-04 re-review: every route that gates on a NEVER resource refuses READ_ONLY-kind accounts", async () => {
  const gates = neverReadGates();
  assert.ok(gates.length >= 15, `found ${gates.length} gates — the scan must see the real routes`);
  const resources = [...new Set(gates.map(([, r]) => r))];
  let n = 0;
  for (const resource of resources) {
    for (const [db, role] of [
      [emptyDb(), "READ_ONLY"],
      [grantsDb([[resource, "read"], [resource, "*"]]), "STAFF"],
      [grantsDb([["*", "read"]]), `ZZTEST_WILD_${n++}`],
    ]) {
      const res = await gateWith(db, role, resource);
      assert.equal(res.status, 403, `${role} must not read ${resource} (${gates.filter(([, r]) => r === resource).map(([f]) => f).join(", ")})`);
      const has = await (await gateWith(db, role, resource, "hasPermission")).json();
      assert.equal(has.ok, false, `hasPermission: ${role} / ${resource}`);
    }
  }
});

test("HK-04 re-review: an explicit grant still reads a NEVER resource", async () => {
  const res = await gateWith(grantsDb([["payroll", "read"]]), "ZZTEST_PAYROLL_EXPLICIT", "payroll");
  assert.equal(res.status, 200);
  const hr = await gateWith(emptyDb(), "HR", "payroll");
  assert.equal(hr.status, 200, "HR (code role, payroll:*) still reads payroll");
});

for (const [file, mount] of [
  ["payroll.ts", "/api/payroll"],
  ["payments.ts", "/api/payments"],
  ["payslips.ts", "/api/payslips"],
  ["attendance.ts", "/api/attendance"],
  ["cost-ledger.ts", "/api/cost-ledger"],
]) {
  test(`HK-04 re-review: READ_ONLY gets 403 on GET ${mount}`, async () => {
    const res = await callWith(emptyDb(), file, mount, "", "READ_ONLY");
    assert.equal(res.status, 403);
  });
}

test("HK-04 re-review: salary history and effective salary need payroll", async () => {
  const db = () => rowsDb([["workers", "read"]], /FROM worker_salary_history|FROM workers/i, []);
  const a = await callWith(db(), "workers.ts", "/api/workers", "/zz-w/salary-history", "ZZTEST_WORKERS_RO_A");
  assert.equal(a.status, 403);
  const b = await callWith(db(), "workers.ts", "/api/workers", "/salary/effective?period=2026-12", "ZZTEST_WORKERS_RO_B");
  assert.equal(b.status, 403);
  const hr = await callWith(db(), "workers.ts", "/api/workers", "/zz-w/salary-history", "HR");
  assert.equal(hr.status, 200);
});

async function sendWith(db, routeFile, mount, path, role, method, body) {
  const { default: routes } = await import(`../src/api/routes/${routeFile}`);
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("orgId", "zztest-org");
    c.set("userRole", role);
    await next();
  });
  app.route(mount, routes);
  return app.request(`${mount}${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, {}, ctx);
}

test("HK-04 re-review: writing pay fields needs payroll:update; workers:update alone is refused", async () => {
  const w = { id: "zz-w", empNo: "ZZ1", name: "ZZTEST Worker", status: "ACTIVE", basicSalarySen: 250000, bankAccount: "0000-ZZTEST", workingHoursPerDay: 8, workingDaysPerMonth: 26 };
  const grants = [["workers", "read"], ["workers", "update"], ["workers", "create"]];
  for (const body of [{ basicSalarySen: 1 }, { bankAccount: "9999-ZZTEST" }, { dailyRateSen: 1 }]) {
    const put = await sendWith(rowsDb(grants, /FROM workers/i, [w]), "workers.ts", "/api/workers", "/zz-w", `ZZTEST_WU_${Object.keys(body)[0]}`, "PUT", body);
    assert.equal(put.status, 403, `PUT ${Object.keys(body)[0]}`);
    assert.equal((await put.json()).missingPermission, "payroll:update");
  }
  const post = await sendWith(rowsDb(grants, /FROM workers/i, []), "workers.ts", "/api/workers", "", "ZZTEST_WU_POST", "POST", { name: "ZZTEST New", empNo: "ZZ2", basicSalarySen: 1 });
  assert.equal(post.status, 403);
  const hist = await sendWith(rowsDb(grants, /FROM workers/i, [w]), "workers.ts", "/api/workers", "/zz-w/salary-history", "ZZTEST_WU_HIST", "POST", { effectiveFrom: "2026-12-01", basicSalarySen: 1 });
  assert.equal(hist.status, 403);
});

test("HK-04 re-review: worker write responses hide pay from callers without payroll", async () => {
  const w = { id: "zz-w", empNo: "ZZ1", name: "ZZTEST Worker", status: "ACTIVE", basicSalarySen: 250000, bankAccount: "0000-ZZTEST", workingHoursPerDay: 8, workingDaysPerMonth: 26 };
  const grants = [["workers", "read"], ["workers", "update"], ["workers", "delete"]];
  const put = await sendWith(rowsDb(grants, /FROM workers/i, [w]), "workers.ts", "/api/workers", "/zz-w", "ZZTEST_WU_RESP", "PUT", { position: "ZZTEST Lead" });
  const text = await put.text();
  assert.doesNotMatch(text, /250000|0000-ZZTEST/, `PUT response leaks pay: ${text.slice(0, 200)}`);
  const del = await sendWith(rowsDb(grants, /FROM workers/i, [w]), "workers.ts", "/api/workers", "/zz-w", "ZZTEST_WU_DEL", "DELETE", {});
  assert.doesNotMatch(await del.text(), /250000|0000-ZZTEST/, "DELETE response leaks pay");
});

test("HK-04 re-review: READ_ONLY no longer sees R&D labour cost (product-costing is a NEVER resource)", async () => {
  const lh = { id: "zz-lh", projectId: "zz-p", teamMemberId: "zz-m", workDate: "2026-12-01", hours: 8, notes: "", createdAt: "2026-12-01", memberName: "ZZTEST", employmentType: "FULL_TIME", hourlyRateSen: 2000, monthlyFixedCostSen: 0 };
  const res = await callWith(rowsDb([], /FROM rd_labour_hours/i, [lh]), "rd-projects.ts", "/api/rd-projects", "/zz-p/labour-hours", "READ_ONLY");
  assert.equal(res.status, 200);
  assert.equal((await res.json()).data[0].autoCostSen, null);
});

test("HK-04 re-review: an edit that sends pay back unchanged is not a pay change", async () => {
  const w = { id: "zz-w", empNo: "ZZ1", name: "ZZTEST Worker", status: "ACTIVE", basicSalarySen: 250000, bankAccount: "0000-ZZTEST", workingHoursPerDay: 8, workingDaysPerMonth: 26 };
  const grants = [["workers", "read"], ["workers", "update"]];
  const res = await sendWith(rowsDb(grants, /FROM workers/i, [w]), "workers.ts", "/api/workers", "/zz-w", "ZZTEST_WU_SAME", "PUT", { position: "ZZTEST Lead", basicSalarySen: 250000, bankAccount: "0000-ZZTEST" });
  assert.notEqual(res.status, 403, await res.clone().text());
});
