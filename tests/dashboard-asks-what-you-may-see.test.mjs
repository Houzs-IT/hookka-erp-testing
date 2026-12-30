// 30 Dec 2026: every page opened by somebody without the right asked for the
// missed target and the forecast and was refused (69 refusals in a day), and a
// lost connection was told as "needs Accounting access".
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

test("the missed target is asked only by those the server answers", () => {
  const alert = read("src/pages/dashboards/MissedTargetAlert.tsx");
  assert.match(alert, /hasPermission\("dashboard", "read"\) \|\| !!dashboardTabs\?\.includes\("operations"\)/);
  assert.match(alert, /if \(!may\) return;[\s\S]*?fetch\("\/api\/dashboard\/overview\/missed-target"\)[\s\S]*?\}, \[may\]\);/);
  const route = read("src/api/routes/dashboard-overview.ts");
  assert.match(route, /app\.get\("\/missed-target"[\s\S]{0,80}requireReadOrDashboardTab\(c, "dashboard", "operations"\)/, "the gate on both sides is the same");
});

test("the sales target: asked with accounting:read, and a lost connection is not 'no access'", () => {
  const sales = read("src/pages/dashboards/SalesOrdersView.tsx");
  assert.match(sales, /mayForecast \? "\/api\/accounting\/forecast" : null/);
  assert.match(sales, /fcNoAccess = !rightsLoading && \(!mayForecast \|\| fcFailure\?\.status === 403\)/);
  assert.match(sales, /fcLost && " · the target could not be loaded"/);
});
