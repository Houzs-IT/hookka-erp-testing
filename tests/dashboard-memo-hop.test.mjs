// ---------------------------------------------------------------------------
// dashboard-memo-hop.test.mjs — pins the dashboard memo pass + DASH-HOP-1
// (owner 2026-12-26: "hopping between dashboard tabs still shows loading";
// longtask p95 ≈ 2.4s on route dashboard-experimental).
//
//   H1  Stale-while-revalidate gates: a view paints its CACHED copy instantly
//       and shows a skeleton only when it truly has nothing — every full-view
//       gate reads `!data && loading` (or that file's equivalent), never bare
//       `loading`. useCachedJson's `loading` already implies data == null, but
//       the gate must say so, or the next refactor of the hook silently brings
//       the skeleton flash back.
//   H2  Visited-tab keep-alive: dashboard-prototype keeps every VISITED view
//       mounted, hides the inactive ones with display:none (`hidden`), and
//       freezes them (memo comparator) so a hidden tab does zero render work.
//       Unvisited tabs must NOT be rendered up-front (memory).
//   M1  Memo pass: the Command Center embeds are memoised with a stable embed
//       object and hoisted `sections` constants, its per-render derivations
//       are useMemo'd, and the heavy leaf cards are React.memo'd.
//
// Source-pattern pins (house style): these assert the shipped wiring, so a
// revert shows up as a named failure, not a vague slowdown.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");
const count = (s, needle) => s.split(needle).length - 1;

// --- H1: stale-while-revalidate gates ---------------------------------------

test("H1: every dashboard view gates its skeleton on `!data && loading`, not bare `loading`", () => {
  // file → [gate patterns that must be present, minimum occurrences]
  const gates = [
    ["pages/dashboards/AllOverviewView.tsx", "if (!data && loading)", 1],
    ["pages/dashboards/EmployeesView.tsx", "if (!data && loading)", 1],
    ["pages/dashboards/ServiceView.tsx", "if (!data && loading)", 1],
    ["pages/dashboards/ProductionDailyPanels.tsx", "if (!data && loading)", 1],
    ["pages/dashboards/EmployeesDashboard.tsx", "if (!employee && loading)", 1],
    // Card-level gates: skeleton only while the feed has never answered.
    ["pages/dashboards/OperationsView.tsx", "!data && loading ?", 4],
    ["pages/dashboards/SalesOrdersView.tsx", "!data && loading ?", 1],
    ["pages/dashboards/ServiceApprovalsPanel.tsx", "!data && loading ?", 1],
    // Already-correct gates, pinned so they stay that way.
    ["pages/dashboards/FloorLiveView.tsx", "loading && !data", 2],
    ["pages/dashboards/OcrView.tsx", "loading && !d ?", 1],
    // Command Center first-paint gate: a cached overview paints instantly.
    ["pages/dashboard-b/index.tsx", "ovL && !ovRaw", 1],
  ];
  let total = 0;
  for (const [file, pattern, min] of gates) {
    const n = count(read(file), pattern);
    assert.ok(n >= min, `${file}: expected >= ${min} of \`${pattern}\`, found ${n}`);
    total += n;
  }
  assert.ok(total >= 14, `expected >= 14 stale-while-revalidate gates across the views, found ${total}`);
});

test("H1: no whole-view skeleton gate on bare `loading` remains in the fixed views", () => {
  for (const file of [
    "pages/dashboards/AllOverviewView.tsx",
    "pages/dashboards/EmployeesView.tsx",
    "pages/dashboards/ServiceView.tsx",
    "pages/dashboards/ProductionDailyPanels.tsx",
  ]) {
    const src = read(file);
    assert.ok(!/\n\s*if \(loading\)/.test(src), `${file}: bare \`if (loading)\` gate came back`);
  }
  // The operations/sales card gates: a bare `{loading ?` skeleton ternary must
  // not return (the `!data &&` guard is what paints the cached copy).
  for (const file of ["pages/dashboards/OperationsView.tsx", "pages/dashboards/SalesOrdersView.tsx"]) {
    const src = read(file);
    assert.equal(count(src, "{loading ? <FrameCard"), 0, `${file}: bare \`{loading ? <FrameCard\` gate came back`);
  }
});

// --- H2: visited-tab keep-alive ----------------------------------------------

test("H2: the shared keep-alive hides with display:none, freezes, and flags hidden tabs", () => {
  const ka = read("pages/dashboards/KeepAlive.tsx") + read("pages/dashboards/keep-alive.ts");
  // The freezer: memo comparator that skips every parent-driven re-render
  // while inactive.
  assert.ok(ka.includes("const Freeze = memo("), "Freeze memo wrapper missing");
  assert.ok(ka.includes("(_prev, next) => !next.active"), "Freeze skip-while-inactive comparator missing");
  // Hidden with display:none, and the hidden flag reaches consumers through
  // the freeze (provider OUTSIDE the memo bail).
  assert.ok(ka.includes("<div hidden={!active}>"), "display:none wrapper missing");
  assert.ok(ka.includes("<TabHiddenContext.Provider value={!active}>"), "TabHiddenContext provider missing");
  // Visited bookkeeping: only tabs the user opened stay mounted.
  assert.ok(ka.includes("export function useVisitedTabs"), "useVisitedTabs missing");
  assert.ok(ka.includes("export function useRevalidateOnShow"), "useRevalidateOnShow missing");
  assert.ok(ka.includes("export function useFrozenWhileHidden"), "useFrozenWhileHidden missing");
});

test("H2: the desktop shell keeps visited tabs alive", () => {
  const src = read("pages/dashboards/dashboard-prototype.tsx");
  assert.ok(src.includes("const visited = useVisitedTabs(view)"), "visited-tab state missing");
  assert.ok(src.includes("visited.has(k)"), "shows() must consult the visited set (visited-only keep-alive)");
  for (const tab of ["sales", "operations", "people", "service", "ocr"]) {
    assert.ok(src.includes(`<KeepAlive active={view === "${tab}"}>`), `${tab}: KeepAlive wrapper missing`);
  }
  // The old unmount-on-switch mount must not come back for any view.
  assert.ok(!src.includes('{view === "sales" && (\n        <SalesOrdersView'), "sales view mounts un-kept again");
});

test("H2: the phone shell (/m/dashboard) keeps visited tabs alive too", () => {
  const src = read("pages/m/screens/dashboard/DashboardScreen.tsx");
  assert.ok(src.includes("useVisitedTabs(blocked ? null : tab)"), "phone visited-tab state missing");
  assert.ok(src.includes("<KeepAlive key={key} active={key === tab}>"), "phone KeepAlive wrapper missing");
  assert.ok(src.includes("visited.has(key)"), "phone shell must mount visited tabs only");
  // The ?sub= of a hidden tab must hold its last on-screen value (URL context
  // punches through the freeze; see useDashboardSub).
  const hooks = read("pages/m/screens/dashboard/hooks.ts");
  assert.ok(hooks.includes("useFrozenWhileHidden(liveSub)"), "phone sub not frozen while its tab is hidden");
});

test("H2: a kept-alive tab neither polls while hidden nor sticks on a dead load", () => {
  // Floor Live: the 3-min poll pauses while the tab is hidden and catches up
  // the moment it is shown again.
  const floor = read("pages/dashboards/FloorLiveView.tsx");
  assert.ok(floor.includes("pastDay || tabHidden ? null : REFRESH_MS"), "floor poll not paused while hidden");
  assert.ok(floor.includes("if (was && !tabHidden && !pastDay)"), "floor catch-up refresh on show missing");
  // Every view feed retries on show when it has nothing good (a remount used
  // to do this for free).
  const revalidators = [
    ["pages/dashboards/SalesOrdersView.tsx", "useRevalidateOnShow(!data || !!error, refresh)"],
    ["pages/dashboards/OperationsView.tsx", "useRevalidateOnShow(!data || !!error, refresh)"],
    ["pages/dashboards/ServiceView.tsx", "useRevalidateOnShow(!data || !!error, refresh)"],
    ["pages/dashboards/ProductionDailyPanels.tsx", "useRevalidateOnShow(!data || !!error, refresh)"],
    ["pages/dashboards/EmployeesDashboard.tsx", "useRevalidateOnShow(!data, refresh)"],
    ["pages/dashboards/OcrView.tsx", "useRevalidateOnShow(!data || failure != null, refresh)"],
    ["pages/dashboard-b/index.tsx", "useRevalidateOnShow(!ovRaw || !!ovError, ovRefresh)"],
  ];
  for (const [file, pattern] of revalidators) {
    assert.ok(read(file).includes(pattern), `${file}: revalidate-on-show missing`);
  }
});

// --- M1: memo pass ------------------------------------------------------------

test("M1: Command Center embeds are memoised with stable props", () => {
  const ccs = read("pages/dashboards/CommandCenterSections.tsx");
  assert.ok(ccs.includes("const DashboardB = memo(DashboardBPage)"), "DashboardBPage not memo-wrapped");
  assert.ok(ccs.includes("export const CommandCenterSections = memo("), "CommandCenterSections not memoised");
  assert.ok(ccs.includes("const embed = useMemo("), "embed object not memoised");
  assert.ok(ccs.includes("const onPickDay = useCallback("), "onPickDay not useCallback'd");
  // Hoisted `sections` constants — an inline array literal would defeat the memo.
  const ops = read("pages/dashboards/OperationsView.tsx");
  const sales = read("pages/dashboards/SalesOrdersView.tsx");
  for (const [src, name, file] of [
    [ops, "SEC_DAILY_DEPTREV", "OperationsView"], [ops, "SEC_DEPT_BACKLOG", "OperationsView"],
    [ops, "SEC_PLANT_LOAD", "OperationsView"], [ops, "SEC_FABRIC", "OperationsView"],
    [sales, "SEC_KPIS", "SalesOrdersView"], [sales, "SEC_REVENUE", "SalesOrdersView"],
    [sales, "SEC_PIPELINE", "SalesOrdersView"], [sales, "SEC_CUSTOMERS", "SalesOrdersView"],
    [sales, "SEC_TOP_SELLERS", "SalesOrdersView"],
  ]) {
    assert.ok(src.includes(`sections={${name}}`), `${file}: hoisted sections const ${name} not used`);
  }
  assert.equal(count(ops, "sections={["), 0, "OperationsView: inline sections array came back");
  assert.equal(count(sales, "sections={["), 0, "SalesOrdersView: inline sections array came back");
});

test("M1: Command Center per-render derivations are useMemo'd", () => {
  const src = read("pages/dashboard-b/index.tsx");
  for (const name of ["perDay", "monthKeys", "monthIdx", "shownMin", "jobsShown", "backlogRows", "fabricViews"]) {
    assert.ok(
      new RegExp(`const ${name} = useMemo\\(`).test(src),
      `dashboard-b/index.tsx: \`${name}\` is no longer useMemo'd`,
    );
  }
  assert.ok(src.includes("fabricViews.map(({ cat, trend, mMax, fabRows })"), "fabric cards no longer read the memo");
  assert.ok(src.includes("const { rows, mxDays } = backlogRows;"), "Department Backlog no longer reads the memo");
});

test("M1: heavy leaf cards are React.memo'd", () => {
  const wrapped = [
    ["pages/dashboards/ProblemsStrip.tsx", "ProblemsStrip"],
    ["pages/dashboards/OverdueOrdersList.tsx", "OverdueOrdersList"],
    ["pages/dashboards/OverdueCards.tsx", "DueSoonWorklist"],
    ["pages/dashboards/CostingPanel.tsx", "CostingPanel"],
    ["pages/dashboards/PurchasingPanel.tsx", "PurchasingPanel"],
    ["pages/dashboards/DailyProductionRevenueCard.tsx", "DailyProductionRevenueCard"],
    ["pages/dashboards/ProductionDailyPanels.tsx", "ProductionDailyPanels"],
    ["pages/dashboards/FloorLiveView.tsx", "FloorLiveView"],
    ["pages/dashboards/CustomerOverdueSetsCard.tsx", "CustomerOverdueSetsCard"],
    ["pages/dashboards/UpcomingDueOrdersCard.tsx", "UpcomingDueOrdersCard"],
    ["pages/dashboards/ServicePerformancePanel.tsx", "ServicePerformancePanel"],
    ["pages/dashboards/ServiceIssuesPanel.tsx", "ServiceIssuesPanel"],
    ["pages/dashboards/DefectRateCard.tsx", "DefectRateCard"],
    ["pages/dashboards/ServiceSlaBoard.tsx", "ServiceSlaBoard"],
    ["pages/dashboards/ServiceApprovalsPanel.tsx", "ServiceApprovalsPanel"],
    ["pages/dashboards/LabourSplitCard.tsx", "LabourSplitCard"],
    ["pages/dashboards/NonProdHoursCard.tsx", "NonProdHoursCard"],
    ["pages/dashboards/AttendanceLogCard.tsx", "AttendanceLogCard"],
    ["pages/dashboards/SalesOrdersView.tsx", "SalesOrdersView"],
    ["pages/dashboards/OperationsView.tsx", "OperationsView"],
    ["pages/dashboards/EmployeesDashboard.tsx", "EmployeesDashboard"],
    ["pages/dashboards/ServiceView.tsx", "ServiceView"],
    ["pages/dashboards/OcrView.tsx", "OcrView"],
    ["pages/dashboard-b/DeptRevenueCard.tsx", "DeptRevenueCard"],
    ["pages/dashboard-b/charts.tsx", "RevenueChart"],
    ["pages/dashboard-b/charts.tsx", "CustomerPieChart"],
    ["pages/dashboard-b/charts.tsx", "DeptRevenueChart"],
    ["pages/dashboard-b/charts.tsx", "DeptDailyBarChart"],
  ];
  for (const [file, name] of wrapped) {
    assert.ok(
      read(file).includes(`export const ${name} = memo(${name}Impl);`),
      `${file}: ${name} is no longer React.memo'd`,
    );
  }
});

test("M1: memo-defeating fresh props stay fixed", () => {
  const ops = read("pages/dashboards/OperationsView.tsx");
  assert.ok(ops.includes("const EMPTY: never[] = []"), "OperationsView: stable EMPTY fallback missing");
  assert.equal(count(ops, "?? []}"), 0, "OperationsView: a `?? []` prop fallback came back (fresh array every render)");
  const emp = read("pages/dashboards/EmployeesDashboard.tsx");
  assert.ok(emp.includes("const attPeriod = useMemo("), "EmployeesDashboard: attendance period object not memoised");
  assert.ok(emp.includes("period={attPeriod}"), "EmployeesDashboard: AttendanceLogCard no longer gets the memoised period");
  const svc = read("pages/dashboards/ServiceView.tsx");
  assert.ok(svc.includes("const afterKpis = useMemo("), "ServiceView: afterKpis element not memoised");
  const proto = read("pages/dashboards/dashboard-prototype.tsx");
  assert.ok(proto.includes("const openProblem = useCallback("), "dashboard-prototype: openProblem not useCallback'd");
  assert.ok(proto.includes("const visibleTabKeys = useMemo("), "dashboard-prototype: visibleTabKeys not memoised");
});

// --- H2 runtime: the keep-alive semantics, rendered with the real hooks ------
// House harness (cached-fetch-inflight-identity.test.mjs): react-dom in node
// with stub globals; everything under test renders fragments/null only.

globalThis.__BUILD_ID__ = globalThis.__BUILD_ID__ ?? "test-build";
const noop = () => {};
const doc = { nodeType: 9, addEventListener: noop, removeEventListener: noop, activeElement: null, body: {} };
globalThis.document = doc;
globalThis.window = {
  HTMLIFrameElement: class {},
  document: doc,
  addEventListener: noop,
  removeEventListener: noop,
  localStorage: { length: 0, getItem: () => null, setItem: noop, removeItem: noop, key: () => null },
};
const container = {
  nodeType: 1, tagName: "DIV", nodeName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml",
  ownerDocument: doc, addEventListener: noop, removeEventListener: noop,
};
const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { TabHiddenContext, useFrozenWhileHidden, useRevalidateOnShow, useVisitedTabs } =
  await import("../src/pages/dashboards/keep-alive.ts");
const { Freeze } = await import("../src/pages/dashboards/KeepAlive.tsx");
const h = React.createElement;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let asked = 0;
let onScreen = 0;
function Mark({ n }) {
  React.useEffect(() => {
    onScreen = n;
  }, [n]);
  return null;
}
/** Renders and waits until it is on screen, however busy the machine is (a fixed
 *  wait failed in the full suite), then lets updates made by effects settle. */
async function show(root, element) {
  const n = ++asked;
  root.render(h(React.Fragment, null, h(Mark, { n }), element));
  for (let i = 0; i < 1000 && onScreen !== n; i++) await wait(10);
  assert.equal(onScreen, n, "the render never reached the screen");
  await wait(20);
  await wait(20);
}

test("H2 runtime: Freeze skips every re-render while inactive and catches up on show", async () => {
  const renders = [];
  function Probe({ label }) {
    renders.push(label);
    return null;
  }
  const root = createRoot(container);
  const tree = (active, label) => h(Freeze, { active }, h(Probe, { label }));
  await show(root, tree(true, "v1"));
  assert.deepEqual(renders, ["v1"], "active child renders");
  await show(root, tree(false, "v2"));
  await show(root, tree(false, "v2b"));
  assert.deepEqual(renders, ["v1"], "hidden child must do NO render work on parent re-renders");
  await show(root, tree(true, "v3"));
  assert.deepEqual(renders, ["v1", "v3"], "shown again: renders once, with the CURRENT props (not the stale v2)");
  root.unmount();
});

test("H2 runtime: useFrozenWhileHidden holds the last on-screen value while hidden", async () => {
  let latest;
  function Probe({ value }) {
    latest = useFrozenWhileHidden(value);
    return null;
  }
  const root = createRoot(container);
  const tree = (hidden, value) => h(TabHiddenContext.Provider, { value: hidden }, h(Probe, { value }));
  await show(root, tree(false, "floor"));
  assert.equal(latest, "floor", "visible: the live value");
  await show(root, tree(true, "overview"));
  assert.equal(latest, "floor", "hidden: the value drifting under it must NOT leak through");
  await show(root, tree(false, "overview"));
  assert.equal(latest, "overview", "shown again: live value immediately");
  root.unmount();
});

test("H2 runtime: useRevalidateOnShow retries exactly once on show, and only when stale", async () => {
  let calls = 0;
  const refresh = () => {
    calls++;
  };
  function Probe({ stale }) {
    useRevalidateOnShow(stale, refresh);
    return null;
  }
  const root = createRoot(container);
  const tree = (hidden, stale) => h(TabHiddenContext.Provider, { value: hidden }, h(Probe, { stale }));
  await show(root, tree(false, true));
  assert.equal(calls, 0, "mounting is not a show — the mount fetch already runs");
  await show(root, tree(true, true));
  assert.equal(calls, 0, "hiding never refreshes");
  await show(root, tree(false, true));
  assert.equal(calls, 1, "shown with a dead load: one retry");
  await show(root, tree(true, false));
  await show(root, tree(false, false));
  assert.equal(calls, 1, "shown with good data: zero network");
  root.unmount();
});

test("H2 runtime: useVisitedTabs accumulates only the tabs actually opened", async () => {
  let latest;
  function Probe({ active }) {
    latest = useVisitedTabs(active);
    return null;
  }
  const root = createRoot(container);
  await show(root, h(Probe, { active: "sales" }));
  assert.deepEqual([...latest].sort(), ["sales"], "the landing tab counts as visited");
  await show(root, h(Probe, { active: "operations" }));
  assert.deepEqual([...latest].sort(), ["operations", "sales"]);
  await show(root, h(Probe, { active: null }));
  assert.deepEqual([...latest].sort(), ["operations", "sales"], "a blocked view adds nothing");
  root.unmount();
});
