// A new month with no sales order yet: every dashboard tab, on the computer and on the
// phone, still opens on it and offers it in the picker. The KPI month list holds each
// month once on the 31st.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
// The phone screens import their stylesheets.
register(`data:text/javascript,export async function load(u, c, next) { return u.endsWith(".css") ? { format: "module", source: "", shortCircuit: true } : next(u, c); }`);

mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-02T10:00:00+08:00") });
const store = new Map();
const storage = {
  get length() { return store.size; }, key: (i) => [...store.keys()][i] ?? null,
  getItem: (k) => store.get(k) ?? null, removeItem: (k) => store.delete(k), setItem: (k, v) => store.set(k, v),
};
globalThis.localStorage = storage;
globalThis.sessionStorage = storage;
globalThis.window = {
  localStorage: storage, sessionStorage: storage, addEventListener() {}, removeEventListener() {},
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  location: { pathname: "/", search: "", href: "http://localhost/", origin: "http://localhost" },
};

const React = (await import("react")).default;
globalThis.React = React;
const { renderToStaticMarkup } = await import("react-dom/server");
const { MemoryRouter } = await import("react-router-dom");
const { keepAnswer } = await import("../src/lib/cached-fetch.ts");
const urls = await import("../src/lib/dashboard-feed-urls.ts");
const lib = await import("../src/pages/dashboards/dashboard-shared-lib.ts");
const { DashboardPrototypePage } = await import("../src/pages/dashboards/dashboard-prototype.tsx").then((m) => ({ DashboardPrototypePage: m.default ?? Object.values(m)[0] }));
const { HomeDashboard } = await import("../src/pages/m/screens/dashboard/HomeDashboard.tsx");
const KpiPage = (await import("../src/pages/kpi/index.tsx")).default;

const SALES_MONTHS = ["2026-11", "2026-12"];
const feed = {
  success: true,
  meta: { monthsWithSales: SALES_MONTHS, months: [...SALES_MONTHS, "2027-01"] },
  availability: { sales: { live: true }, employee: { live: true }, service: { live: true }, production: { live: true }, summary: { live: true } },
  summary: { latestDay: "2027-01-02" },
  sales: { orders: [], byDay: [{ date: "2026-12-10", orders: 1, revenueSen: 100 }], byStateCategory: [] },
  employee: { workers: [], attendance: [], performance: { byDay: [], byWorker: [] } },
  service: { cases: [], shipped: [] }, production: {}, delivery: {}, purchase: {}, inventory: {}, lim: {},
};
for (const [name, url] of Object.entries(urls)) if (name.endsWith("_URL")) keepAnswer(url, feed);
keepAnswer("/api/auth/me/permissions", { success: true, permissions: ["*"] });
storage.setItem("hookka_auth", JSON.stringify({ user: { id: "u1", role: "SUPER_ADMIN", displayName: "T" } }));

const render = (Page, url) =>
  renderToStaticMarkup(React.createElement(MemoryRouter, { initialEntries: [url] }, React.createElement(Page)));
const words = (html) => html.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ");

test("the picker offers the current month before its first sales order", () => {
  const months = lib.monthsForPicker(SALES_MONTHS, "2027-01-02");
  assert.deepEqual(months, ["2026-11", "2026-12", "2027-01"]);
  assert.deepEqual(lib.monthsForPicker(months, "2027-01-02"), months, "not added twice");
  assert.deepEqual(lib.monthsForPicker([], "2027-01-02"), [], "empty still means the feed has not loaded");
  const bare = { mode: "monthly", month: "" };
  assert.equal(lib.resolvePeriod(bare, months, "2027-01-02", false).month, "2027-01");
  assert.equal(lib.resolvePeriod({ mode: "monthly", month: "2027-01" }, months, "2027-01-02").month, "2027-01", "a ?month= link");
  assert.equal(lib.resolvePeriod({ mode: "monthly", month: "2026-12" }, months, "2027-01-02").month, "2026-12", "an older link");
  assert.deepEqual(lib.yearsWithData(months), ["2026", "2027"]);
  assert.deepEqual(lib.stepPeriod({ mode: "monthly", month: "2027-01" }, months, -1), { mode: "monthly", month: "2026-12" });
  assert.deepEqual(lib.previousPeriod({ mode: "monthly", month: "2027-01" }, months), { mode: "monthly", month: "2026-12" });
});

for (const [surface, Page, urlOf] of [
  ["computer", DashboardPrototypePage, (tab) => `/dashboard?tab=${tab}`],
  ["phone", HomeDashboard, (tab) => `/?view=${tab}`],
]) {
  test(`${surface}: every tab opens on January 2027, with no broken figure`, () => {
    for (const tab of ["sales", "operations", "people", "service", "ocr"]) {
      for (const url of [urlOf(tab), `${urlOf(tab)}&month=2027-01`]) {
        const text = words(render(Page, url));
        assert.match(text, /Jan 2027/, url);
        assert.doesNotMatch(text, /Dec 2026|NaN|Infinity|undefined/, url);
      }
    }
    assert.match(words(render(Page, `${urlOf("sales")}&month=2026-12`)), /Dec 2026/, "December can still be opened");
  });
}

test("KPI month list: each of the last 12 months once, also on the 31st", () => {
  for (const [day, want] of [["2027-01-31", ["2027-01", "2026-12", "2026-11"]], ["2027-03-31", ["2027-03", "2027-02", "2027-01"]]]) {
    mock.timers.setTime(Date.parse(`${day}T10:00:00+08:00`));
    const months = [...render(KpiPage, "/kpi").matchAll(/<option value="(\d{4}-\d{2})"/g)].map((m) => m[1]);
    assert.deepEqual(months.slice(0, 3), want, day);
    assert.equal(new Set(months).size, 12, day);
  }
});
