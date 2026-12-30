// The two fabric cards of the Overview both need the BOMs and the sofa pieces. One
// rebuild reads each of them once, and the figures are those of two readings.
import test from "node:test";
import assert from "node:assert/strict";
import { wholeApp } from "./_app.mjs";
import { Hono } from "hono";
import dashboardOverview from "../../src/api/routes/dashboard-overview.ts";
import { computeFabricNext30ByCategory } from "../../src/api/lib/fabric-usage.ts";
import { loadFabricFifo } from "../../src/api/lib/fabric-fifo-data.ts";
import { sharedReads } from "../../src/api/lib/shared-reads.ts";

const day = (back) => new Date(Date.now() + 8 * 3600e3 - back * 86400e3).toISOString().slice(0, 10);
const BOMS = /SELECT productCode, wipComponents FROM bom_templates/;
const SIBLINGS = /FROM production_orders po\s+LEFT JOIN bom_templates bt/;

function seed() {
  const { db } = wholeApp();
  const add = (table, row) => {
    const cols = Object.keys(row);
    db.raw.prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => row[c]));
  };
  const node = (wipType, qty, metres) => ({ wipType, quantity: qty, processes: [{ deptCode: "FAB_CUT" }], materials: [{ autoDetect: "FABRIC", qty: metres }] });
  [["SOFA-L", "S1", [node("SOFA_BASE", 1, 2.5)]], ["SOFA-R", "S1", [node("SOFA_BASE", 1, 3)]], ["BED-K", "B1", [node("HEADBOARD", 1, 4), node("DIVAN", 2, 1.5)]]]
    .forEach(([code, model, wip], i) => add("bom_templates", { id: `b${i}`, product_code: code, base_model: model, version: "v1", version_status: "ACTIVE", wip_components: JSON.stringify(wip), org_id: "hookka" }));
  let n = 0;
  const order = (id, code, category, so, quantity, status, card) => {
    add("production_orders", { id, po_no: `PO-${id}`, line_no: ++n, product_code: code, item_category: category, company_so_id: so, fabric_code: "F-1", quantity, status, start_date: day(20), org_id: "hookka" });
    if (card) add("job_cards", { id: `jc-${id}`, production_order_id: id, department_code: "FAB_CUT", sequence: 1, org_id: "hookka", ...card });
  };
  // A sofa set cut and one still to cut: the card sits on one piece, the other only counts through it.
  order("s1", "SOFA-L", "SOFA", "SO-1", 1, "IN_PROGRESS", { status: "COMPLETED", completed_date: day(3), wip_type: "SOFA_BASE" });
  order("s2", "SOFA-R", "SOFA", "SO-1", 2, "IN_PROGRESS");
  order("s3", "SOFA-L", "SOFA", "SO-2", 1, "PENDING", { status: "WAITING", due_date: day(-5), wip_type: "SOFA_BASE" });
  order("s4", "SOFA-R", "SOFA", "SO-2", 1, "PENDING");
  order("b1", "BED-K", "BEDFRAME", "SO-3", 2, "IN_PROGRESS", { status: "COMPLETED", completed_date: day(1), wip_type: "DIVAN" });
  order("b2", "BED-K", "BEDFRAME", "SO-4", 1, "PENDING", { status: "WAITING", due_date: day(-9), wip_type: "HEADBOARD" });
  return db;
}

test("shared reads give the two fabric calculations the same metres", async () => {
  const db = seed();
  const since = day(30);
  const apart = [await computeFabricNext30ByCategory(db), await loadFabricFifo(db, "hookka", since)];
  const one = sharedReads(db);
  const together = [await computeFabricNext30ByCategory(one), await loadFabricFifo(one, "hookka", since)];
  assert.deepStrictEqual(together, apart);
  assert.ok(apart[0].get("SOFA").get("F-1") > 0 && apart[0].get("BEDFRAME").get("F-1") > 0, "metres to come");
  assert.ok(apart[1].rows.some((r) => r.cat === "SOFA" && r.meters > 0) && apart[1].rows.some((r) => r.cat === "BEDFRAME" && r.meters > 0), "metres used");
});

test("one rebuild of the Overview asks for the BOMs and the sofa pieces once", async () => {
  const db = seed();
  const asked = { boms: 0, siblings: 0 };
  const counting = Object.create(db);
  counting.prepare = (sql) => {
    const stmt = db.prepare(sql);
    const what = BOMS.test(sql) ? "boms" : SIBLINGS.test(sql) ? "siblings" : null;
    if (!what) return stmt;
    const count = (s) => ({ bind: (...a) => count(s.bind(...a)), all: () => (asked[what]++, s.all()) });
    return count(stmt);
  };
  const app = new Hono();
  app.use("*", async (c, next) => { for (const [k, v] of Object.entries({ DB: counting, orgId: "hookka", userRole: "SUPER_ADMIN", userId: "u1" })) c.set(k, v); await next(); });
  app.route("/", dashboardOverview);
  const kv = { get: async () => null, getWithMetadata: async () => ({ value: null, metadata: null }), put: async () => {}, delete: async () => {} };
  const res = await app.request(`/?period=${day(0).slice(0, 7)}`, undefined, { SESSION_CACHE: kv }, { waitUntil() {}, passThroughOnException() {} });
  assert.equal(res.status, 200, await res.clone().text());
  const body = await res.json();
  if (process.env.FABRIC_DUMP) (await import("node:fs")).writeFileSync(process.env.FABRIC_DUMP, JSON.stringify(body, (k, v) => (/generatedAt|asOf|computedAt/i.test(k) ? undefined : v), 1));
  assert.match(JSON.stringify(body.fabric), /F-1/);
  assert.deepEqual(asked, { boms: 1, siblings: 1 });
});
