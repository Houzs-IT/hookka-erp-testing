// HK-0212 (Violet 2026-12-09): a DO dispatched at 01:50:07Z still showed on
// Customer overdue sets at 01:51:54Z; the feed rebuilt at 01:53:45Z without it.
// The feed served its older copy without saying so, and the page never asked
// again. These tests pin the three links of the fix.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dashboardPrototypeKvKey } from "../src/api/lib/dashboard-prototype-key.ts";
import { planStaleRetry, NO_STALE_RUN } from "../src/lib/stale-refresh.ts";

const route = readFileSync(new URL("../src/api/routes/dashboard-prototype.ts", import.meta.url), "utf8");
const doHelpers = readFileSync(new URL("../src/api/routes/delivery-orders/_helpers.ts", import.meta.url), "utf8");
const salesView = readFileSync(new URL("../src/pages/dashboards/SalesOrdersView.tsx", import.meta.url), "utf8");

test("the feed's KV key is built in one place, shared by the route and the DO writer", () => {
  assert.equal(dashboardPrototypeKvKey("hookka"), "dashboard:prototype:hookka:v17");
  assert.match(route, /const kvKey = dashboardPrototypeKvKey\(orgId\)/);
});

test("the feed reports an older copy as `stale`, as /api/accounting/dashboard does", () => {
  assert.match(route, /onServedStale: \(copy\) => \{/);
  assert.match(route, /stale: servedStale/);
});

test("a feed answered with `stale` makes the page ask again; a current one does not", () => {
  const staleBody = { success: true, sales: {}, stale: { builtFrom: "2026-12-09T01:40:00Z", sourceMax: "2026-12-09T01:50:07Z" } };
  assert.equal(planStaleRetry(NO_STALE_RUN, staleBody).retryInMs, 10_000);
  assert.equal(planStaleRetry(NO_STALE_RUN, { success: true, sales: {} }).retryInMs, null);
});

test("the overdue card's page asks again while the feed is stale", () => {
  assert.match(salesView, /useCachedJson<Feed>\("\/api\/dashboard\/prototype", 300, \{ retryStale: true \}\)/);
});

test("a DO status change drops the feed's KV copy", () => {
  assert.match(doHelpers, /if \(existing\.status !== nextStatus\) \{\s*\/\/[^\n]*\n\s*await invalidate\(c, dashboardPrototypeKvKey\(getOrgId\(c\)\)\)\.catch\(/);
});

test("the phone overdue card and the problem tile also ask again while the feed is stale", () => {
  const phone = readFileSync(new URL("../src/pages/m/screens/dashboard/HomeSalesOverdue.tsx", import.meta.url), "utf8");
  const tiles = readFileSync(new URL("../src/pages/dashboards/use-problem-tiles.ts", import.meta.url), "utf8");
  assert.match(phone, /useCachedJson<Feed>\(enabled \? DASHBOARD_FEED_URL : null, 300, \{ retryStale: true \}\)/);
  assert.match(tiles, /useCachedJson<Feed>\("\/api\/dashboard\/prototype", 300, \{ retryStale: true \}\)/);
});

test("the phone upcoming-due card (built from the same overdue rows) also asks again while the feed is stale", () => {
  const upcoming = readFileSync(new URL("../src/pages/m/screens/dashboard/HomeSalesUpcoming.tsx", import.meta.url), "utf8");
  assert.match(upcoming, /useCachedJson<Feed>\(enabled \? DASHBOARD_FEED_URL : null, 300, \{ retryStale: true \}\)/);
});
