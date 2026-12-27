// The count behind every phone's Scan page, Floor Live and the dashboards, on as
// many made-up orders and job cards as the live database holds: the last week and
// one month must not cost a pass over every card, whatever plan Postgres picks.
import test from "node:test";
import assert from "node:assert/strict";
import { openPackDb } from "../_worker-pack-db.mjs";
import { loadDeptCompletedByDay, loadUpholsterySofaSets } from "../../src/api/lib/dept-completed.ts";
import { loadDeptRevenue } from "../../src/api/lib/dept-revenue.ts";

const ORDERS = 3300;
const DAYS = 270;
const dayBefore = (n) => new Date(Date.now() + 8 * 3600_000 - n * 86_400_000).toISOString().slice(0, 10);
const sorted = (list) => list.map((r) => JSON.stringify(r)).sort();

test("a week and a month are counted without reading every job card", { timeout: 300_000 }, async () => {
  const db = openPackDb();
  // Order o was worked on around day o * DAYS / ORDERS; the last ones are half done.
  db.raw.exec(`
    INSERT INTO production_orders (id, po_no, sales_order_id, line_no, item_category, quantity, status, customer_name, org_id)
      SELECT 'big-' || o || '-' || l, 'SO-' || o || '-0' || l, 'so-' || o, l, CASE WHEN o % 3 = 0 THEN 'BEDFRAME' ELSE 'SOFA' END, 1 + o % 3,
             CASE WHEN o > ${ORDERS - 150} THEN 'IN_PROGRESS' ELSE 'COMPLETED' END, 'Shop ' || o % 9, 'hookka'
        FROM generate_series(1, ${ORDERS}) o, generate_series(1, 4) l WHERE l <= 1 + o % 4`);
  db.raw.exec(`
    INSERT INTO job_cards (id, production_order_id, department_code, sequence, status, wip_label, wip_qty, wip_type, completed_date)
      SELECT p.id || '-' || d, p.id, (ARRAY['FAB_CUT','FAB_SEW','WOOD_CUT','FOAM_CUTTING','FOAM','FRAMING','WEBBING','FIBRE','UPHOLSTERY','PACKING','FOAM','FRAMING','WEBBING'])[d], d,
             CASE WHEN p.status = 'COMPLETED' OR d < 6 THEN 'COMPLETED' ELSE 'WAITING' END,
             CASE WHEN d = 1 AND p.line_no = 1 THEN 'Part A+Part B' ELSE 'Part A' END, p.quantity, 'SOFA_BASE',
             CASE WHEN p.status = 'COMPLETED' OR d < 6 THEN to_char(CURRENT_DATE - (${DAYS} - split_part(p.id, '-', 2)::int * ${DAYS} / ${ORDERS}) + d / 4, 'YYYY-MM-DD') END
        FROM production_orders p, generate_series(1, 13) d
       WHERE p.id LIKE 'big-%' AND NOT (d = 1 AND p.line_no > 1 AND p.item_category = 'SOFA')`);
  db.raw.exec("ANALYZE");
  const cards = db.raw.prepare("SELECT COUNT(*) AS n FROM job_cards").get().n;
  const took = {};
  const time = async (name, run) => {
    await run(); // the second run is measured: the first one also loads the pages
    const t0 = performance.now();
    const out = await run();
    took[name] = Math.round(performance.now() - t0);
    return out;
  };
  const week = dayBefore(7);
  const month = dayBefore(30);
  const every = await time("every day", () => loadDeptCompletedByDay(db, "hookka"));
  assert.deepEqual(sorted(await time("the last week", () => loadDeptCompletedByDay(db, "hookka", week))), sorted(every.filter((d) => d.date >= week)));
  const all = await time("revenue, all time", () => loadDeptRevenue(db, "hookka", "2000-01-01", "2999-12-31"));
  for (const [name, from] of [["revenue, a week", week], ["revenue, a month", month]]) {
    assert.deepEqual(sorted(await time(name, () => loadDeptRevenue(db, "hookka", from, "2999-12-31"))), sorted(all.filter((r) => r.date >= from)), name);
  }
  await time("sofa sets, a month", () => loadUpholsterySofaSets(db, "hookka", month, dayBefore(0)));
  console.log(`${cards} job cards, ms: ${JSON.stringify(took)}`);
  assert.ok(cards > 80_000);
  assert.ok(took["the last week"] * 3 < took["every day"], JSON.stringify(took));
  assert.ok(took["revenue, a week"] * 3 < took["revenue, all time"], JSON.stringify(took));
});
