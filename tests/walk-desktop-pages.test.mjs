// Pages must not read as empty while loading, a paged list says which rows it shows, and the order
// page says which item a production line is and that work has started (desktop walk, 2026-12-25).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const { progressLabel } = await import("../src/lib/order-progress.ts");
const { rowCountLabel } = await import("../src/lib/row-count-label.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("a finished department card means In progress, not Not started", () => {
  const jobCards = [
    { departmentCode: "FAB_CUT", status: "COMPLETED", completedDate: "2026-01-01" },
    { departmentCode: "WOOD_CUT", status: "TRANSFERRED", completedDate: "2026-01-02" },
    { departmentCode: "PACKING", status: "WAITING" },
  ];
  assert.equal(progressLabel({ status: "PENDING", jobCards }), "In progress: Wood Cutting done");
  assert.equal(progressLabel({ status: "PENDING", jobCards: [{ departmentCode: "PACKING", status: "WAITING" }] }), "Not started");
  assert.equal(progressLabel({ status: "ON_HOLD", jobCards }), "On hold");
});

test("a server page says which rows of how many", () => {
  assert.equal(rowCountLabel(200, 200, 1, 969), "Rows 1–200 of 969");
  assert.equal(rowCountLabel(12, 200, 201, 969), "12 of rows 201–400 of 969");
  assert.equal(rowCountLabel(5, 8), "5 of 8 records");
  assert.equal(rowCountLabel(8, 8, 1, 8), "8 of 8 records");
});

test("counts and empty sentences wait for the first answer", () => {
  const orders = read("src/pages/service-orders/index.tsx");
  assert.match(orders, /figureOrDash\(!listResp \|\| total === null, total \?\? 0\)/);
  assert.match(orders, /!listResp && loading \?/);
  assert.match(read("src/pages/inventory/adjustments.tsx"), /!historyResp && historyLoading \?/);
  // Lost once in a merge: a history that could not be read must not say "No adjustments yet".
  assert.match(read("src/pages/inventory/adjustments.tsx"), /!historyResp && historyError \?[\s\S]{0,300}Try again/);
  assert.match(read("src/pages/service-cases/index.tsx"), /figureOrDash\(countsLoading, counts \? counts\.all : casesInPeriod\.length\)/);
  assert.match(read("src/pages/production/index.tsx"), /Total \(\{ordersObserved \? visible\.length : "—"\} rows\)/);
  assert.match(read("src/pages/meetings/index.tsx"), /!boot && !bootError/);
});

test("dashboard, planning and employees draw the frame before the first answer", () => {
  const code = (p) => read(p).replace(/\r\n/g, "\n");
  // No page-wide gate: the whole page must not be swapped for a loading line.
  const planning = code("src/pages/planning/index.tsx");
  assert.doesNotMatch(planning, /\n {2}if \(loading\) \{/);
  assert.doesNotMatch(planning, /Loading production planning data/);
  assert.match(planning, /\{\(activeTab === "tracker" \? trackerLoading : loading\) && <PlanningFrame tab=\{activeTab\} \/>\}/);
  for (const [tab, gate] of [["capacity", "!ordersUnread && "], ["loading", "!ordersUnread && "], ["leadtimes", ""]]) assert.ok(planning.includes(`{!loading && ${gate}activeTab === "${tab}" && (`), tab);
  assert.ok(planning.includes(`{trackerRead && activeTab === "tracker" && (`));

  const employees = code("src/pages/employees.tsx");
  assert.doesNotMatch(employees, /^\s*Loading employee data/m);
  assert.match(employees, /summaryFigure\(!!workersResp, loading, totalWorkers\)/);
  assert.match(employees, /summaryFigure\(!!summaryPerfResp, summaryPerfLoading, /);
  assert.match(employees, /<NonprodApprovalsCard [^\n]*\n\s*<PublicHolidaysCard \/>/);

  for (const view of ["SalesOrdersView", "OperationsView", "ServiceView", "EmployeesDashboard"]) {
    assert.doesNotMatch(code(`src/pages/dashboards/${view}.tsx`), />Loading…</, view);
  }
  // The period picker and the tile names do not wait for the feed.
  assert.doesNotMatch(code("src/pages/dashboards/dashboard-prototype.tsx"), /months\.length > 0 && \(/);
  assert.match(code("src/pages/dashboards/ProblemsStrip.tsx"), /<FrameTiles labels=\{TILE_NAMES/);
  assert.match(code("src/pages/dashboard-b/index.tsx"), /<FrameCard key=\{s\} title=\{SECTION_TITLES\[s\]\} \/>/);
});
