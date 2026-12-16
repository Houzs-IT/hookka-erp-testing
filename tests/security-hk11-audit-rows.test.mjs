// ---------------------------------------------------------------------------
// security-hk11-audit-rows.test.mjs — HK-11 (security audit 2026-12-15).
//
// Sensitive writes left no audit row: a supplier's bank account change, an
// admin setting someone else's password, an invite that creates an account
// with a role, money advanced to staff, customers, organisations and settings.
//
//   1. Behavioural, through the real hooks (registerEntityAudit on a Hono app
//      with an in-memory table): a supplier PUT that changes bankAccount, a
//      customer DELETE, an employee-advance PUT and a kv-config PUT each write
//      one audit row with the actor and the changed fields.
//   2. Structural pins on the handlers that emit their own row (creates, the
//      admin password reset, the invite), in the style of audit-coverage.test.mjs.
// ZZTEST data only.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Hono } from "hono";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* Node 22.6+ strips types natively */
}

const load = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const hooks = await load("src/api/lib/entity-audit-routes.ts");

function makeDb(tables) {
  const inserts = [];
  const prepare = (sql) => {
    let b = [];
    const rowsFor = () => {
      const m = /^SELECT \* FROM (\w+) WHERE (\w+) = \?$/.exec(sql.trim());
      if (!m) return null;
      return (tables[m[1]] ?? []).filter((r) => String(r[m[2]]) === String(b[0])).map((r) => ({ ...r }));
    };
    const api = {
      bind(...a) {
        b = a;
        return api;
      },
      async all() {
        const r = rowsFor();
        if (r === null) throw new Error(`unexpected SQL: ${sql}`);
        return { results: r };
      },
      async first() {
        return (await api.all()).results[0] ?? null;
      },
      async run() {
        if (/INSERT INTO audit_events/i.test(sql)) inserts.push(b);
        return { success: true };
      },
    };
    return api;
  };
  return { db: { prepare }, inserts };
}

function app(db, mount, handler, method) {
  const a = new Hono();
  a.use("*", async (c, next) => {
    c.set("DB", db);
    c.set("orgId", "zztest-org");
    c.set("userId", "zz-admin");
    c.set("userRole", "SUPER_ADMIN");
    await next();
  });
  hooks.registerEntityAudit(a);
  a.on(method, mount, handler);
  return a;
}

async function send(a, method, path, body) {
  const res = await a.request(path, {
    method,
    headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.4" },
    body: body ? JSON.stringify(body) : undefined,
  });
  assert.equal(res.status, 200);
}

/** The single audit row: [id, actorId, actorName, role, resource, resourceId, action, before, after, ...]. */
function only(inserts) {
  assert.equal(inserts.length, 1, "exactly one audit row");
  const r = inserts[0];
  return { actor: r[1], resource: r[4], id: r[5], action: r[6], before: JSON.parse(r[7] ?? "null"), after: JSON.parse(r[8] ?? "null") };
}

test("HK-11: changing a supplier's bank account writes an audit row with old -> new", async () => {
  const tables = { suppliers: [{ id: "zz-sup", name: "ZZTEST Supplier", bankAccount: "ZZ-111" }] };
  const { db, inserts } = makeDb(tables);
  const a = app(db, "/api/suppliers/:id", (c) => {
    tables.suppliers[0].bankAccount = "ZZ-999";
    return c.json({ success: true });
  }, "PUT");
  await send(a, "PUT", "/api/suppliers/zz-sup", { bankAccount: "ZZ-999" });
  const row = only(inserts);
  assert.equal(row.resource, "suppliers");
  assert.equal(row.id, "zz-sup");
  assert.equal(row.actor, "zz-admin");
  assert.deepEqual(row.before, { bankAccount: "ZZ-111" });
  assert.deepEqual(row.after, { bankAccount: "ZZ-999" });
});

test("HK-11: deleting a customer keeps the deleted row in the journal", async () => {
  const tables = { customers: [{ id: "zz-cus", name: "ZZTEST Customer" }] };
  const { db, inserts } = makeDb(tables);
  const a = app(db, "/api/customers/:id", (c) => {
    tables.customers = [];
    return c.json({ success: true });
  }, "DELETE");
  await send(a, "DELETE", "/api/customers/zz-cus");
  const row = only(inserts);
  assert.equal(row.resource, "customers");
  assert.equal(row.action, "delete");
  assert.equal(row.before.name, "ZZTEST Customer");
});

test("HK-11: editing a staff advance and a stored setting are journaled", async () => {
  const tables = {
    employee_advances: [{ id: "zz-adv", worker_id: "zz-w", amount_sen: 10000 }],
    kv_config: [{ key: "zz-setting", value: '{"a":1}' }],
  };
  {
    const { db, inserts } = makeDb(tables);
    const a = app(db, "/api/employee-advances/:id", (c) => {
      tables.employee_advances[0].amount_sen = 50000;
      return c.json({ success: true });
    }, "PUT");
    await send(a, "PUT", "/api/employee-advances/zz-adv", { amountSen: 50000 });
    const row = only(inserts);
    assert.equal(row.resource, "employee-advances");
    assert.deepEqual(row.after, { amount_sen: 50000 });
  }
  {
    const { db, inserts } = makeDb(tables);
    const a = app(db, "/api/kv-config/:key", (c) => {
      tables.kv_config[0].value = '{"a":2}';
      return c.json({ success: true });
    }, "PUT");
    await send(a, "PUT", "/api/kv-config/zz-setting", { a: 2 });
    assert.equal(only(inserts).resource, "kv-config");
  }
});

test("HK-11: an organisation PATCH is journaled", async () => {
  const tables = { organisations: [{ id: "zz-org", name: "ZZTEST Org" }] };
  const { db, inserts } = makeDb(tables);
  const a = app(db, "/api/organisations/:id", (c) => {
    tables.organisations[0].name = "ZZTEST Org 2";
    return c.json({ success: true });
  }, "PATCH");
  await send(a, "PATCH", "/api/organisations/zz-org", { name: "ZZTEST Org 2" });
  assert.equal(only(inserts).resource, "organisations");
});

// ---- structural pins (handlers that write their own row) ---------------------

const read = (rel) => readFileSync(new URL(`../src/api/routes/${rel}`, import.meta.url), "utf8");
function handler(src, anchor) {
  const start = src.indexOf(anchor);
  assert.ok(start !== -1, `anchor ${anchor} not found`);
  const next = src.indexOf("\napp.", start + anchor.length);
  return src.slice(start, next === -1 ? src.length : next);
}
function pin(file, anchor, action) {
  const body = handler(read(file), anchor);
  assert.match(body, /emitAudit\(c, \{/, `${file} ${anchor}: no emitAudit`);
  assert.ok(body.includes(`action: "${action}"`), `${file} ${anchor}: no action "${action}"`);
}

test("HK-11: creates, the admin password reset and the invite emit audit rows", () => {
  pin("users.ts", 'app.post("/:id/reset-password",', "admin-reset-password");
  pin("users.ts", 'app.post("/invite",', "invite");
  pin("customers.ts", 'app.post("/",', "create");
  pin("organisations.ts", 'app.post("/",', "create");
  pin("employee-advances.ts", 'app.post("/",', "create");
  // The invite token is the credential: only its tail may be journaled.
  assert.match(handler(read("users.ts"), 'app.post("/invite",'), /tokenTail: token\.slice\(-6\)/);
  // A password reset never journals the password or its hash.
  assert.doesNotMatch(handler(read("users.ts"), 'app.post("/:id/reset-password",'), /after: \{[^}]*(newPassword|newHash)/);
});
