// "Today" and "this month" are the factory's (Malaysia, UTC+8), not UTC: until
// 08:00 MYT the UTC date is still yesterday, and on the 1st still last month.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Hono } from "hono";

process.env.TZ = "Asia/Kuala_Lumpur"; // the office browser
// 2027-01-01 03:00 in Malaysia is still 2026-12-31 in UTC.
mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-01T03:00:00+08:00") });

const { CUR_YM, monthWindow, stateKpiTile } = await import("../src/pages/dashboards/dashboard-widgets-lib.ts");
const prototype = (await import("../src/api/routes/dashboard-prototype.ts")).default;

test("the dashboard opens on January, not December", () => {
  assert.equal(CUR_YM, "2027-01");
  assert.deepEqual(monthWindow(CUR_YM), { from: "2027-01-01", to: "2027-01-01" });
  assert.equal(stateKpiTile("2026-12", 5, "2026-12-31", 9).past, true);
});

test("a PO expected on 31 December is one day late", async () => {
  const po = { id: "p1", poNo: "PO-1", supplierName: "S", status: "SUBMITTED", orderDate: "2026-12-01", expectedDate: "2026-12-31", totalSen: 100 };
  const rows = (sql) => (/FROM purchase_orders\b/.test(sql) && /expected_date/.test(sql) ? [po] : []);
  const stmt = (sql) => ({
    bind: () => stmt(sql),
    all: async () => ({ results: rows(sql), success: true }),
    first: async () => rows(sql)[0] ?? null,
    run: async () => ({ success: true, meta: { changes: 0 } }),
    raw: async () => [],
  });
  const DB = { prepare: stmt, exec: async () => {}, batch: async (s) => s.map(() => ({ results: [] })) };
  const app = new Hono();
  app.use("*", async (c, next) => {
    for (const [k, v] of Object.entries({ DB, orgId: "hookka", userRole: "SUPER_ADMIN", userId: "u" })) c.set(k, v);
    await next();
  });
  app.route("/", prototype);
  const res = await app.request("/", {}, {});
  assert.equal(res.status, 200);
  const body = await res.json();
  const find = (o) => o && typeof o === "object"
    ? (o.no === "PO-1" && "daysLate" in o ? o : Object.values(o).map(find).find(Boolean))
    : undefined;
  assert.equal(find(body)?.daysLate, 1);
});

// The files behind the dashboard figures, overdue counts, the overdue / due /
// late tools and the daily report. A UTC date of the clock must not come back.
// The names listed are dates already in Malaysia time, or plain date arithmetic.
const FIGURE_FILES = {
  "src/api/routes/dashboard-overview.ts": ["d", "cur", "yesterday"],
  "src/api/routes/dashboard-prototype.ts": ["myNow"],
  "src/api/routes/floor-live.ts": ["myNow"],
  "src/api/routes/production-orders.ts": ["new Date(mytWallClock().getTime() - 13 * 86400000)"],
  "src/api/routes/mcp.ts": [],
  "src/api/lib/mcp-quick.ts": ["new Date(now.getTime() + 8 * 3600_000)", "new Date(Date.UTC(y, m - 1, d + n))"],
  "src/pages/daily-report.tsx": ["d"],
  "src/pages/dashboard-b/index.tsx": [],
  "src/pages/dashboards/dashboard-widgets-lib.ts": [],
  "src/pages/m/screens/dashboard/HomeDashboard.tsx": ["yesterday", "new Date(Date.UTC(Number(viewM.slice(0, 4)), Number(viewM.slice(5, 7)) - 1 + dir, 1))"],
  "src/pages/m/lib/preload.ts": [],
};
const DAY_OF = /\.toISOString\(\)\s*\.(?:(?:slice|substring)\(\s*0\s*,\s*(?:7|10)\s*\)|split\(\s*["']T["']\s*\))/g;

test("figure files take today and this month from Malaysia time", () => {
  for (const [file, allowed] of Object.entries(FIGURE_FILES)) {
    const src = readFileSync(file, "utf8");
    for (const line of src.split("\n")) {
      for (const m of line.matchAll(DAY_OF)) {
        const head = line.slice(0, m.index);
        const ok = allowed.some((a) => head.endsWith(a) && !/[\w.]$/.test(head.slice(0, -a.length)));
        assert.ok(ok, `${file}: ${line.trim()}`);
      }
    }
    assert.doesNotMatch(src, /dayKey\(\s*new Date\(\)/, file);
  }
});
