// Phase 6 (Home / Dashboard / Comms) mobile fixes: E6-2 helper rule, Floor Live filter + worker links, notification polling.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { workerRows, rankSplit } from "../src/pages/m/screens/dashboard/emp-lib.ts";

const read = (p) => readFileSync(new URL(`../src/pages/m/${p}`, import.meta.url), "utf8");

const workers = new Map([
  ["a", { id: "a", name: "A", dept: "Packing", countsToHeadcount: true }],
  ["b", { id: "b", name: "B", dept: "Packing", countsToHeadcount: true }],
  ["c", { id: "c", name: "C", dept: "Packing", countsToHeadcount: true, isHelper: true }],
]);
const day = (date, rows) => ({ date, hasKeyedHours: true, workers: rows.map(([workerId, workingMinutes, productionMinutes, isHelper]) => ({ workerId, workingMinutes, productionMinutes, ...(isHelper ? { isHelper: true } : {}) })) });

test("E6-2: a person is a helper only when they never scanned in the window (desktop rule)", () => {
  // a: helper on day 1 only, scanned day 2 -> a worker. b: always a worker. c: helper every day -> helper.
  const days = [day("2026-12-01", [["a", 300, 0, true], ["b", 300, 300], ["c", 300, 0, true]]), day("2026-12-02", [["a", 300, 330], ["b", 300, 300], ["c", 300, 0, true]])];
  const rows = workerRows(days, new Set(["2026-12-01", "2026-12-02"]), workers, "ALL", new Map());
  const by = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.ok(!by.a.isHelper, "scanned on day 2: ranked");
  assert.ok(!by.b.isHelper);
  assert.equal(by.c.isHelper, true, "helper on every day, even if they were flagged first on the worker master");
  const { ranked } = rankSplit(rows, new Set());
  // Owner 2026-12-09: helpers are ranked too.
  assert.deepEqual(ranked.map((r) => r.id).sort(), ["a", "b", "c"]);
});

test("D6 Floor Live: department chips filter the cards, rows open the employee page only with workers:read", () => {
  const f = read("screens/dashboard/FloorLivePhone.tsx");
  assert.match(f, /aria-label="Department"/);
  assert.match(f, /hasPermission\("workers", "read"\)/);
  assert.match(f, /\/m\/employees\/\$\{encodeURIComponent\(id\)\}/);
  assert.match(f, /onOpenWorker=\{openWorker\}/);
});

test("D6-M12: Operations › Floor Live opens on today like the desktop, not on the month", () => {
  assert.match(read("screens/dashboard/hooks.ts"), /tab === "operations" && sub === "floor"/);
  assert.match(read("screens/dashboard/HomeDashboard.tsx"), /useDashboardPeriod\(months, view \?\? "sales", rawSub\)/);
});

test("D6-M6: a notice that arrives while the phone app is open shows up, on the shared minute read", () => {
  const h = read("lib/use-notification-feed.ts");
  assert.match(h, /useShellBadges\(\)/);
  assert.match(h, /if \(was !== null && was !== changed\) refresh\(\);/);
  assert.doesNotMatch(h, /useInterval/, "no second timer");
});

test("D6-M4: Sales / Invoices drill rows open the document when the module is readable", () => {
  const s = read("screens/dashboard/SalesView.tsx");
  assert.match(s, /navigate\(`\/m\/\$\{kind === "sales" \? "sales" : "invoices"\}\/\$\{encodeURIComponent\(r\.id\)\}`\)/);
  assert.match(s, /real: !!i\.id/);
});

test("D6-H3: the Sales detail redirects a document number to the real id", () => {
  assert.match(read("screens/orders/SalesDetailGate.tsx"), /realId !== id\) return <Navigate to=/);
});

test("Upcoming due orders card: Today open by default, 5 orders per date, order opens the Sales Order, permission kept", async () => {
  const { upcomingDateLabel } = await import("../src/pages/m/screens/dashboard/home-lib.ts");
  assert.equal(upcomingDateLabel("2026-12-03", "2026-12-03"), "Today · Thu 3 Dec");
  assert.equal(upcomingDateLabel("2026-12-04", "2026-12-03"), "Tomorrow · Fri 4 Dec");
  assert.equal(upcomingDateLabel("2026-12-05", "2026-12-03"), "Sat 5 Dec");
  const c = read("screens/dashboard/HomeSalesUpcoming.tsx");
  assert.match(c, /ORDERS_SHOWN = 5/);
  assert.match(c, /toggled\[g\.date\] \?\? g\.date === summary\.asOf/, "only Today starts open");
  assert.match(c, /hasPermission\("sales-orders", "read"\)/);
  assert.match(c, /navigate\(`\/m\/sales\/\$\{encodeURIComponent\(soId\)\}`\)/);
  assert.match(c, /This is not a zero\./);
  assert.match(c, /not available for your role/);
  assert.match(read("screens/dashboard/SalesView.tsx"), /<UpcomingDueCard enabled=\{access\.view\} filter=\{prodFilter\} \/>/);
});

test("D6-M11: Back closes dashboard sheets only; the shared Sheet is opt-in", () => {
  const h = read("lib/use-back-to-close.ts");
  assert.match(h, /state: \{ sheet: true \}/);
  assert.match(h, /ignore\+\+;\s*navRef\.current\(-1\)/, "closing by X pops the entry it pushed");
  assert.match(h, /if \(!\(window\.history\.state/, "a navigation away is not undone");
  assert.match(h, /leftover\.add\(entry\.idx\)/, "a sheet entry left behind by a navigation is remembered");
  assert.match(h, /leftover\.delete\(st\.idx\)\) window\.history\.back\(\)/, "Back landing on it steps back once more, no extra press");
  assert.match(read("components/Sheet.tsx"), /backToClose = false/, "off unless asked");
  for (const f of ["screens/dashboard/home-ui.tsx", "screens/dashboard/sales-glass.tsx", "screens/dashboard/HomeSalesOverdue.tsx", "screens/dashboard/PeriodChip.tsx"]) assert.match(read(f), /backToClose/, f);
  // no non-dashboard screen opted in
  for (const f of ["screens/ProductionScreen.tsx", "screens/WarehouseScreen.tsx", "components/FormSheet.tsx", "components/FilterSheet.tsx"]) assert.doesNotMatch(read(f), /backToClose/, f);
});
