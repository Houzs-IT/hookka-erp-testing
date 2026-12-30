// The dashboard's capacity and backlog read only the job cards they look at. Every
// figure must be the one the whole table gives, for a past, the running and any longer period.
import test from "node:test";
import assert from "node:assert/strict";
import { wholeApp } from "./_app.mjs";
import { Hono } from "hono";
import dashboardOverview from "../../src/api/routes/dashboard-overview.ts";

const IN_USE = /\s+AND \(jc\.completedDate IS NULL OR jc\.completedDate >= \?\s+OR COALESCE\(jc\.status, ''\) NOT IN \('COMPLETED', 'TRANSFERRED'\)\)/;
const day = (back) => new Date(Date.now() + 8 * 3600e3 - back * 86400e3).toISOString().slice(0, 10);

test("the figures are the same as from every card there is", async () => {
  const { db } = wholeApp();
  const depts = ["FAB_CUT", "FAB_SEW", "WOOD_CUT", "FOAM", "FRAMING", "WEBBING", "UPHOLSTERY", "PACKING"];
  const add = (table, rows) => {
    const cols = Object.keys(rows[0]);
    for (const r of rows) db.raw.prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => r[c]));
  };
  const orders = [], cards = [];
  for (let i = 0; i < 48; i++) {
    const back = i * 9; // the oldest is fourteen months old
    const status = ["COMPLETED", "PENDING", "IN_PROGRESS", "CANCELLED"][i % 4];
    orders.push({ id: `po${i}`, po_no: `PO-${i}`, quantity: 1, status, item_category: i % 3 ? "SOFA" : "BEDFRAME", start_date: day(back + 20), org_id: "hookka" });
    depts.forEach((d, n) => {
      const st = status === "PENDING" && n > 3 ? "WAITING" : ["COMPLETED", "TRANSFERRED", "IN_PROGRESS", "CANCELLED", "COMPLETED"][(i + n) % 5];
      const done = st === "COMPLETED" || st === "TRANSFERRED";
      // Some finished without a date, some reopened with their old one.
      const date = done ? ((i * n) % 11 === 7 ? null : day(Math.max(0, back - n))) : (i + n) % 13 === 5 ? day(back) : null;
      cards.push({ id: `jc${i}-${n}`, production_order_id: `po${i}`, department_code: d, status: st, est_minutes: 10 + i + n, actual_minutes: n % 4 ? null : 7 + i, wip_qty: 1 + (n % 3), completed_date: date, pic1_id: `w${i % 5}`, sequence: n, org_id: "hookka" });
    });
  }
  add("production_orders", orders);
  add("job_cards", cards);

  const rowsRead = [];
  const ask = async (period, everyCard) => {
    // No kept copy may answer: each asking counts anew.
    for (const { t } of db.raw.prepare("SELECT table_name AS t FROM information_schema.tables WHERE table_schema = current_schema() AND (table_name LIKE '%snapshot%' OR table_name = 'closed_month_reports') AND table_type = 'BASE TABLE'").all()) db.raw.exec(`DELETE FROM ${t}`);
    const seen = Object.create(db);
    seen.prepare = (sql) => {
      const all = everyCard && IN_USE.test(sql);
      const stmt = db.prepare(all ? sql.replace(IN_USE, " AND CAST(? AS text) IS NOT NULL") : sql);
      if (!/AS "hasPo"/.test(sql)) return stmt;
      return { bind: (...a) => ({ all: async () => { const r = await stmt.bind(...a).all(); rowsRead.push(r.results.length); return r; } }) };
    };
    const app = new Hono();
    app.use("*", async (c, next) => { for (const [k, v] of Object.entries({ DB: seen, orgId: "hookka", userRole: "SUPER_ADMIN", userId: "u1" })) c.set(k, v); await next(); });
    app.route("/", dashboardOverview);
    const kv = { get: async () => null, getWithMetadata: async () => ({ value: null, metadata: null }), put: async () => {}, delete: async () => {} };
    const res = await app.request(`/?period=${period}`, undefined, { SESSION_CACHE: kv }, { waitUntil() {}, passThroughOnException() {} });
    assert.equal(res.status, 200, await res.clone().text());
    return res.json();
  };
  const strip = (o) => JSON.parse(JSON.stringify(o, (k, v) => (/generatedAt|asOf|computedAt/i.test(k) ? undefined : v)));
  for (const period of ["all", day(0).slice(0, 7), day(35).slice(0, 7), day(100).slice(0, 7), day(300).slice(0, 7), day(0).slice(0, 4)]) {
    const [now, whole] = [strip(await ask(period, false)), strip(await ask(period, true))];
    const [few, every] = rowsRead.splice(0);
    assert.equal(every, cards.length);
    assert.ok(few < every, `${period}: ${few} of ${every}`);
    assert.deepEqual(now, whole, period);
    const said = JSON.stringify(now.production ?? now.data?.production);
    assert.match(said, /[1-9]\d/, "there is something to compare");
  }
});
