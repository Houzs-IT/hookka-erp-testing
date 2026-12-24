// The page work after "Load all history" on the /production Overview (2026-12-25).
// Overview shows orders, not department rows, so it must not pay for the department sheet:
// no copy of the list to the row worker, no QR stickers. The page needs a real browser to
// render, so the worker effect is cut out of index.tsx and RUN here with fakes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { sharedFabCutCards } from "../src/pages/production/utils.ts";

const page = readFileSync(new URL("../src/pages/production/index.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");

const post = page.match(/useEffect\(\(\) => \{\n(    const worker = baserowsWorkerRef\.current;[\s\S]*?)\n  \}, (\[[^\n]*\])\);/);
function runPost(activeTab, { mode = "full", reqId = 4, dirty = ["po-1"] } = {}) {
  const s = { posts: [], pending: [], req: { current: reqId }, dirty: { current: new Set(dirty) } };
  new Function(
    "baserowsWorkerRef", "baserowsReqRef", "pendingDirtyPoIdsRef", "setBaserowsPending", "todayYmdMY", "filteredOrders", "mode", "activeTab",
    post[1],
  )({ current: { postMessage: (m) => s.posts.push(m) } }, s.req, s.dirty, (v) => s.pending.push(v), () => "2026-12-25", [], mode, activeTab);
  return s;
}
const postDeps = (activeTab, mode = "full") =>
  new Function("orders", "filteredOrders", "mode", "activeTab", `return ${post[2]};`)(1, 2, mode, activeTab);

test("Overview never copies the order list to the department row worker", () => {
  const s = runPost("ALL");
  assert.equal(s.posts.length, 0);
  assert.deepEqual([...s.dirty.current], ["po-1"], "the edited order must wait for the next department tab");
  assert.deepEqual(s.pending, [], "nothing was posted, so nothing may be marked as pending");
  assert.equal(s.req.current, 4, "a reply already on its way must still be accepted, or the pending mark never clears");
});

test("a department tab opened from Overview posts the list with the waiting edits", () => {
  const s = runPost("FAB_CUT");
  assert.deepEqual(s.posts[0].dirtyPoIds, ["po-1"]);
  assert.equal(s.posts[0].reqId, 5);
  assert.deepEqual(s.pending, [true]);
  assert.notDeepEqual(postDeps("ALL"), postDeps("FAB_CUT"), "leaving Overview must re-run the post");
  assert.deepEqual(postDeps("FAB_CUT"), postDeps("FAB_SEW"), "full mode builds every department at once");
});

test("Overview builds no QR stickers; a department tab still builds one per sheet row", () => {
  const body = page.match(/const onScreenStickers = useMemo<JobCardSticker\[\]>\(\(\) => \{\n([\s\S]*?)\n  \}, \[/)[1];
  const js = ts.transpileModule(`function f() {\n${body}\n}`, { compilerOptions: { target: "ESNext" } }).outputText;
  const order = { id: "po-1", poNo: "SO-1-01", quantity: 2, jobCards: [{ id: "jc-1", departmentCode: "FAB_SEW" }] };
  const run = (activeTab) =>
    new Function("activeTab", "filteredOrders", "deptRows", "gridFilteredDeptRows", "wipNameFor", "generateStickerData", "stickersForDeptRows", `${js}\nreturn f();`)(
      activeTab, [order], [{ id: "row-1", poId: "po-1" }], null, () => "", () => "", (rows, poNoById, dept) => rows.map((r) => [poNoById.get(r.poId), dept]),
    );
  assert.deepEqual(run("ALL"), []);
  assert.deepEqual(run("FAB_SEW"), [["SO-1-01", "FAB_SEW"]]);
});

// The real URL lines of the page, run for one state of the screen.
function ordersUrl(state) {
  const src = page.slice(page.indexOf("  const serverSearch = fltSearch"), page.indexOf("  const ordersUrl: string | null"));
  const js = ts.transpileModule(`function f() {\n${src}\nreturn baseUrl;\n}`, { compilerOptions: { target: "ESNext" } }).outputText;
  const s = { mode: "overview", deptCode: undefined, activeTab: "ALL", loadHistory: false, fltSearch: "", dueQueryFrag: "", serverCatFrag: "", ...state };
  return new Function("useState", ...Object.keys(s), `${js}\nreturn f();`)((v) => [v, () => {}], ...Object.values(s));
}

test("only the Overview's whole-history request asks for the short cards", () => {
  assert.equal(ordersUrl({ loadHistory: true }), "/api/production-orders?fields=minimal&cards=overview");
  assert.equal(
    ordersUrl({ loadHistory: true, dueQueryFrag: "&dueFrom=2026-12-01", serverCatFrag: "&category=SOFA" }),
    "/api/production-orders?fields=minimal&dueFrom=2026-12-01&category=SOFA&cards=overview",
  );
});

test("every other request keeps the URL it had, and a department screen never gets short cards", () => {
  assert.equal(ordersUrl({}), "/api/production-orders?fields=minimal&excludeCompleted=true");
  assert.equal(ordersUrl({ loadHistory: true, fltSearch: "SO-26" }), "/api/production-orders?fields=minimal&q=SO-26");
  assert.equal(ordersUrl({ mode: "dept", deptCode: "FAB_CUT", activeTab: "FAB_CUT", loadHistory: true }), "/api/production-orders?fields=minimal&dept=FAB_CUT");
  // The frame before the layout effect moves the tab: still a department request.
  assert.equal(ordersUrl({ mode: "dept", deptCode: "FAB_CUT", loadHistory: true }), "/api/production-orders?fields=minimal&dept=FAB_CUT");
  // "full" has tabs that share one list, so a tab opened from its Overview would draw the list already on screen.
  for (const activeTab of ["ALL", "FAB_CUT"])
    assert.equal(ordersUrl({ mode: "full", activeTab, loadHistory: true }), "/api/production-orders?fields=minimal");
});

test("Overview and departments are separate screens, so the short list dies with Overview", () => {
  const routes = readFileSync(new URL("../src/dashboard-routes.tsx", import.meta.url), "utf8");
  assert.match(routes, /path: '\/production', element: <S><ProductionOverview \/>/);
  for (const [, el] of routes.matchAll(/path: '\/production\/(?:fab-|foam|wood|framing|webbing|fibre|uphol|packing)[^']*', element: <S><(\w+)/g))
    assert.equal(el, "ProductionDeptPage");
  assert.match(readFileSync(new URL("../src/pages/production/overview.tsx", import.meta.url), "utf8"), /<ProductionPage mode="overview" \/>/);
  // The in-page tabs, the only other way to leave "ALL", are drawn in full mode only.
  const tabs = page.match(/\{mode === "full" && \([\s\S]*?\n      \)\}/)[0];
  assert.equal(page.match(/\bsetActiveTab\(/g).length, 2);
  assert.equal(tabs.match(/\bsetActiveTab\(/g).length, 2);
});

test("finding a sofa set's shared Fab Cut card does not re-read the whole list for every order", () => {
  let reads = 0;
  const orders = Array.from({ length: 600 }, (_, i) => ({
    id: `po-${i}`,
    get companySOId() { reads++; return `SO-${Math.floor(i / 3)}`; },
    itemCategory: "SOFA", productCode: `M1-${i % 3}S`, fabricCode: "F1",
    jobCards: i % 3 === 0 ? [{ id: `fc-${i}`, departmentCode: "FAB_CUT" }] : [],
  }));
  for (const o of orders) sharedFabCutCards(o, orders);
  assert.ok(reads < 600 * 5, `${reads} reads for 600 orders`);
});

test("the shared Fab Cut card is still the first match in list order", () => {
  const fc = (id) => ({ id, departmentCode: "FAB_CUT" });
  const o = (id, so, productCode, fabricCode, jobCards, extra) => ({ id, companySOId: so, itemCategory: "SOFA", productCode, fabricCode, jobCards, ...extra });
  const bare = o("me", "SO-1", "M1-1S", "F1", []);
  const list = [
    o("other-so", "SO-2", "M1-2S", "F1", [fc("a")]),
    o("other-fabric", "SO-1", "M1-2S", "F2", [fc("b")]),
    o("other-model", "SO-1", "M2-2S", "F1", [fc("c")]),
    o("no-card", "SO-1", "M1-3S", "F1", []),
    bare,
    o("first", "SO-1", "M1-2S", "F1", [fc("d1"), fc("d2")]),
    o("second", "SO-1", "M1-2S", "F1", [fc("e")]),
    o("bed-1", "", "BF-1", "F9", [], { companyCOId: "CO-1", itemCategory: "BEDFRAME" }),
    o("bed-2", "", "BF-2", "F8", [fc("g")], { companyCOId: "CO-1", itemCategory: "BEDFRAME" }),
    o("no-group", "", "M1-1S", "F1", []),
  ];
  const ids = (x, l = list) => sharedFabCutCards(x, l).map((c) => c.id);
  assert.deepEqual(ids(bare), ["d1", "d2"]);
  assert.deepEqual(ids(list[7]), ["g"]);
  assert.deepEqual(ids(list[5]), [], "an order with its own card borrows nothing");
  assert.deepEqual(ids(list[9]), []);
  // The order need not be in the list, and a new list is read afresh.
  assert.deepEqual(ids({ ...bare, id: "elsewhere" }), ["d1", "d2"]);
  assert.deepEqual(ids(bare, list.filter((x) => x.id !== "first")), ["e"]);
});
