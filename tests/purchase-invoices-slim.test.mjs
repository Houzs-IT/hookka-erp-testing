// The dashboards download a short purchase invoice list, not the full one
// (owner 2026-12-26: Costing panel slow to open). The bare list keeps its shape.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Hono } from "hono";
import { sqliteD1, needsSqlite } from "./_sqlite-d1.mjs";

try {
  register("tsx/esm", pathToFileURL("./"));
} catch {
  /* Node 22.6+ strips types natively */
}
globalThis.fetch = async () => {
  throw new Error("network disabled");
};

const imp = (p) => import(pathToFileURL(resolve(process.cwd(), p)).href);
const { default: piRoute } = await imp("src/api/routes/purchase-invoices.ts");

// Columns as the route spells them (camelCase in route SQL; the snake_case
// prod columns are reached through the rename map, which tests bypass).
const DDL = `
CREATE TABLE purchase_invoices (
  id TEXT PRIMARY KEY, piNo TEXT, purchaseOrderId TEXT, poRef TEXT,
  supplierId TEXT, supplierName TEXT, invoiceDate TEXT, dueDate TEXT,
  amountSen INTEGER, paidAmountSen INTEGER, status TEXT, remarks TEXT,
  created_at TEXT, updated_at TEXT
);
`;

const pi = (id, piNo, invoiceDate, status, supplierName, over = {}) => ({
  id, piNo, purchaseOrderId: null, poRef: null, supplierId: `sup-${supplierName}`,
  supplierName, invoiceDate, dueDate: null, amountSen: 10000, paidAmountSen: 0,
  status, remarks: "note kept out of slim", created_at: `${invoiceDate}T00:00:00.000Z`, updated_at: null, ...over,
});
function mount(db, role) {
  const a = new Hono();
  a.use("*", async (c, next) => {
    c.set("DB", db.DB);
    if (role) {
      c.set("userId", "u1");
      c.set("userRole", role);
    }
    c.set("orgId", "org-test");
    await next();
  });
  a.route("/", piRoute);
  return a;
}

function seededDb() {
  return sqliteD1(DDL, {
    purchase_invoices: [
      pi("pi1", "PI-2601-001", "2026-01-05", "CONFIRMED", "Alpha Supplies"),
      pi("pi2", "PI-2603-001", "2026-03-10", "CONFIRMED", "Beta Trading"),
      pi("pi3", "PI-2604-001", "2026-04-01", "CANCELLED", "Alpha Supplies"),
      pi("pi4", "PI-2605-001", "2026-05-01", "DRAFT", "Alpha Supplies"),
      pi("pi5", "PI-2603-000", "2026-03-10", "PAID", "Gamma Mills"),
    ],
  });
}

test("the short list has the full list's gate: no role is refused", needsSqlite, async () => {
  assert.equal((await mount(seededDb(), null).request("/?slim=1")).status, 401);
});

test("?slim=1 returns the header summary only; the bare list keeps the full shape", needsSqlite, async () => {
  const a = mount(seededDb(), "SUPER_ADMIN");
  const slimRes = await a.request("/?slim=1");
  assert.equal(slimRes.status, 200);
  const slim = (await slimRes.json()).data;
  const fullRes = await a.request("/");
  const full = (await fullRes.json()).data;
  assert.equal(slim.length, full.length, "same rows, different projection");
  assert.ok(slim.length >= 5);
  assert.deepEqual(
    Object.keys(slim[0]).sort(),
    ["amountSen", "dueDate", "id", "invoiceDate", "paidAmountSen", "status", "supplierName", "piNo", "taxSen"].sort(),
    "slim keys only",
  );
  assert.ok(!("remarks" in slim[0]), "fat fields dropped");
  assert.ok("remarks" in full[0], "bare list unchanged");
  // The slim row still carries what the panels aggregate.
  const r = slim.find((x) => x.id === "pi1");
  assert.equal(r.amountSen, 10000);
  assert.equal(r.status, "CONFIRMED");
  assert.equal(r.invoiceDate, "2026-01-05");
  assert.equal(r.supplierName, "Alpha Supplies");
});

test("structural: the dashboards fetch the slim list, never the bare full list", () => {
  const read = (p) => readFileSync(resolve(process.cwd(), p), "utf8");
  const bare = /["'`]\/api\/purchase-invoices["'`]/;
  for (const p of [
    "src/pages/dashboards/CostingPanel.tsx",
    "src/pages/dashboards/PurchasingPanel.tsx",
    "src/pages/m/screens/dashboard/ops-data.ts",
  ]) {
    const src = read(p);
    assert.ok(src.includes("/api/purchase-invoices?slim=1"), `${p} uses the slim projection`);
    assert.ok(!bare.test(src), `${p} no longer downloads the full invoice list`);
  }
});
