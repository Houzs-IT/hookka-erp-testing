// D-1: the forecast bars read invoiced value per month from the server instead
// of adding up every invoice in the browser. Invented data.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import invoices from "../src/api/routes/invoices.ts";
import { invoicesOfPeriodUrl, parseDashPeriod } from "../src/api/lib/dash-period.ts";

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

function appFor(role, seen) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("orgId", "org-test");
    c.set("userRole", role);
    c.set("userId", role);
    c.set("DB", {
      prepare(sql) {
        let args = [];
        const rows = () => (/AS "month"/.test(sql) ? [{ month: "2030-01", totalSen: "12345" }, { month: "2030-02", totalSen: 0 }] : []);
        const stmt = {
          bind: (...a) => { args = a; return stmt; },
          all: async () => { seen.push({ sql, args }); return { results: rows() }; },
          first: async () => null,
          run: async () => ({ success: true }),
        };
        return stmt;
      },
    });
    await next();
  });
  app.route("/api/invoices", invoices);
  return app;
}

test("one row per month, in sen, by the chart's own rule", async () => {
  const seen = [];
  const res = await appFor("SUPER_ADMIN", seen).request("/api/invoices/monthly-totals", undefined, {});
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { success: true, data: [{ month: "2030-01", totalSen: 12345 }, { month: "2030-02", totalSen: 0 }] });
  const q = seen.find((s) => /AS "month"/.test(s.sql));
  assert.match(q.sql, /COALESCE\(status, ''\) <> 'CANCELLED'/, "every invoice but cancelled ones: drafts count, as they did in the list");
  assert.match(q.sql, /WHERE orgId = \?/);
  assert.equal(q.args[0], "org-test");
  assert.doesNotMatch(q.sql, /status\s*(=|IN|NOT IN)/i, "no second status rule");
});

test("without invoices:read the totals stay shut", async () => {
  const seen = [];
  const res = await appFor("NOBODY", seen).request("/api/invoices/monthly-totals", undefined, {});
  assert.equal(res.status, 403);
  assert.equal(seen.some((s) => /AS "month"/.test(s.sql)), false);
});

test("customer scope applies, and the route sits before /:id", () => {
  const r = src("src/api/routes/invoices.ts");
  const at = r.indexOf('app.get("/monthly-totals"');
  assert.ok(at > 0 && at < r.indexOf('app.get("/:id"'));
  assert.match(r.slice(at, at + 1200), /customerScopeSql\(c, "customerId"\)/);
});

test("the drill asks for its own period; `to` is the day after, so a date with a time is not lost", () => {
  assert.equal(invoicesOfPeriodUrl(parseDashPeriod("2030-01")), "/api/invoices?from=2030-01-01&to=2030-02-01");
  assert.equal(invoicesOfPeriodUrl(parseDashPeriod("2028-02")), "/api/invoices?from=2028-02-01&to=2028-03-01");
});

test("no dashboard screen asks for the whole invoice list", () => {
  for (const f of ["src/pages/dashboards/SalesOrdersView.tsx", "src/pages/dashboard-b/KpiDrills.tsx", "src/pages/m/screens/dashboard/home-data.ts", "src/pages/m/screens/dashboard/SalesView.tsx"]) {
    assert.doesNotMatch(src(f), /["'`]\/api\/invoices["'`]/, f);
  }
});
