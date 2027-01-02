// Owner, 2 Jan 2027: on 31 December, and after the year turned, the dashboard could not
// be moved on with Next. A screen left open over midnight kept yesterday's last day, and
// Next on the Monthly Report did nothing from the 31st. The pages are mounted here (not
// drawn once) and the clock runs from 31 Dec 23:59 to 1 Jan, Malaysia time.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
// The phone screens import their stylesheets.
register(`data:text/javascript,export async function load(u, c, next) { return u.endsWith(".css") ? { format: "module", source: "", shortCircuit: true } : next(u, c); }`);

mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.parse("2026-12-31T23:59:00+08:00") });

// --- just enough of a page for React to draw into ---------------------------
const heard = new Map();
const listen = (name, fn) => void heard.set(name, new Set([...(heard.get(name) ?? []), fn]));
const unlisten = (name, fn) => void heard.get(name)?.delete(fn);
const tell = (name) => [...(heard.get(name) ?? [])].forEach((fn) => fn({ type: name }));
class El {
  constructor(tag, text) {
    Object.assign(this, { nodeType: text === undefined ? 1 : 3, tagName: tag.toUpperCase(), nodeName: tag.toUpperCase(), localName: tag, namespaceURI: "http://www.w3.org/1999/xhtml", nodeValue: text, kids: [], attrs: {}, parentNode: null, ownerDocument: doc, options: [], offsetHeight: 0, offsetWidth: 800, clientWidth: 800, value: "" });
    this.style = new Proxy({ setProperty() {}, removeProperty() {} }, { set: () => true });
  }
  get childNodes() { return this.kids; }
  get firstChild() { return this.kids[0] ?? null; }
  get lastChild() { return this.kids.at(-1) ?? null; }
  get nextSibling() { return this.parentNode?.kids[this.parentNode.kids.indexOf(this) + 1] ?? null; }
  get parentElement() { return this.parentNode; }
  insertBefore(el, before) {
    el.parentNode?.removeChild(el);
    this.kids.splice(before ? this.kids.indexOf(before) : this.kids.length, 0, el);
    el.parentNode = this;
    return el;
  }
  appendChild(el) { return this.insertBefore(el, null); }
  removeChild(el) { this.kids = this.kids.filter((k) => k !== el); el.parentNode = null; return el; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  setAttributeNS(_n, k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  hasAttribute(k) { return k in this.attrs; }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener() {}
  removeEventListener() {}
  getBoundingClientRect() { return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 800, height: 300 }; }
  contains() { return false; }
  closest() { return null; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  scrollIntoView() {}
  get textContent() { return this.nodeType === 3 ? this.nodeValue : this.kids.map((k) => k.textContent).join(" "); }
  set textContent(v) { this.kids = []; if (v) this.appendChild(new El("#text", String(v))); }
  all() { return this.kids.flatMap((k) => [k, ...k.all()]); }
}
const store = new Map();
const storage = {
  get length() { return store.size; }, key: (i) => [...store.keys()][i] ?? null,
  getItem: (k) => store.get(k) ?? null, removeItem: (k) => store.delete(k), setItem: (k, v) => store.set(k, v),
};
const noop = () => {};
const doc = { nodeType: 9, hidden: false, visibilityState: "visible", activeElement: null, addEventListener: listen, removeEventListener: unlisten, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] };
Object.assign(doc, { createElement: (t) => new El(t), createElementNS: (_n, t) => new El(t), createTextNode: (t) => new El("#text", t), createComment: () => new El("#comment", "") });
Object.assign(doc, { body: new El("body"), head: new El("head"), documentElement: new El("html") });
doc.defaultView = globalThis;
class Observer { observe() {} unobserve() {} disconnect() {} }
Object.assign(globalThis, {
  document: doc, window: globalThis, localStorage: storage, sessionStorage: storage, addEventListener: listen, removeEventListener: unlisten, dispatchEvent: noop,
  matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }), ResizeObserver: Observer, IntersectionObserver: Observer, MutationObserver: Observer,
  HTMLElement: El, Element: El, HTMLIFrameElement: class {}, Node: El, innerWidth: 1280, innerHeight: 800, scrollTo: noop, scrollY: 0,
  requestAnimationFrame: () => 0, cancelAnimationFrame: noop, getComputedStyle: () => ({ getPropertyValue: () => "" }),
  location: { pathname: "/", search: "", href: "http://localhost/", origin: "http://localhost" },
});

const SALES_MONTHS = ["2026-11", "2026-12"];
const live = { live: true };
const feed = {
  success: true,
  meta: { monthsWithSales: SALES_MONTHS, months: SALES_MONTHS },
  availability: { sales: live, employee: live, service: live, production: live, summary: live },
  summary: { latestDay: "2026-12-31" },
  sales: { orders: [], byDay: [], byStateCategory: [] }, employee: { workers: [], attendance: [], performance: { byDay: [], byWorker: [] } },
  service: { cases: [], shipped: [] }, production: {}, delivery: {}, purchase: {}, inventory: {}, lim: {},
};
const asked = [];
globalThis.fetch = async (url) => {
  asked.push(String(url));
  if (!String(url).includes("/api/dashboard/prototype")) return new Promise(() => {});
  return new Response(JSON.stringify(feed), { status: 200, headers: { "Content-Type": "application/json" } });
};

const React = (await import("react")).default;
globalThis.React = React;
const { createRoot } = await import("react-dom/client");
const { MemoryRouter, useLocation } = await import("react-router-dom");
const { keepAnswer } = await import("../src/lib/cached-fetch.ts");
const urls = await import("../src/lib/dashboard-feed-urls.ts");
const lib = await import("../src/pages/dashboards/dashboard-shared-lib.ts");
const DashboardPage = (await import("../src/pages/dashboards/dashboard-prototype.tsx")).default;
const { HomeDashboard } = await import("../src/pages/m/screens/dashboard/HomeDashboard.tsx");
const DailyReportPage = (await import("../src/pages/daily-report.tsx")).default;
const { PeriodStepper } = await import("../src/components/finance/report-shell.tsx");
const { monthOptions } = await import("../src/lib/finance-reports.ts");
const { useMonthChoice, useTodayMY } = await import("../src/lib/use-today.ts");
const { stepReportAnchor } = await import("../src/pages/daily-report-period.ts");

storage.setItem("hookka_auth", JSON.stringify({ user: { id: "u1", role: "SUPER_ADMIN", displayName: "T" } }));
const settle = async () => { for (let i = 0; i < 60; i++) await new Promise((r) => setImmediate(r)); };
const clock = (iso) => mock.timers.setTime(Date.parse(iso));
/** The clock runs on, with nobody touching the screen. */
const pass = async (ms) => { mock.timers.tick(ms); await settle(); };

async function open(Page, url, props = {}) {
  for (const [name, u] of Object.entries(urls)) if (name.endsWith("_URL")) keepAnswer(u, feed);
  keepAnswer("/api/auth/me/permissions", { success: true, permissions: ["*"] });
  const box = new El("div");
  const at = { search: "" };
  const Where = () => { at.search = useLocation().search; return null; };
  const root = createRoot(box, { onUncaughtError: (e) => { at.error = e; } });
  root.render(React.createElement(MemoryRouter, { initialEntries: [url] }, React.createElement(Where), React.createElement(Page, props)));
  await settle();
  assert.equal(at.error, undefined);
  return {
    at,
    text: () => { assert.equal(at.error, undefined, at.error?.stack); return box.textContent; },
    press: async (el) => { el[Object.keys(el).find((k) => k.startsWith("__reactProps"))].onClick({}); await settle(); },
    el: (ok) => box.all().find(ok),
    button: (label) => box.all().find((e) => e.attrs["aria-label"] === label),
    close: () => root.unmount(),
  };
}
const off = (el) => { assert.ok(el, "the button is on the screen"); return el.disabled === true || "disabled" in el.attrs || el.attrs["aria-disabled"] === "true"; };

for (const [surface, Page, next, open31] of [
  ["computer", DashboardPage, "Next month", "/dashboard?tab=sales"],
  ["phone", HomeDashboard, "Next period", "/?view=sales"],
]) {
  test(`${surface}: a dashboard left open over New Year moves on to January`, async () => {
    clock("2026-12-31T23:59:00+08:00");
    const now = await open(Page, open31);
    const old = await open(Page, `${open31}&month=2026-11`);
    assert.match(now.text(), /Dec 2026/);
    assert.equal(off(now.button(next)), true, "nothing after December yet");
    asked.length = 0;
    await pass(2 * 60_000);
    assert.match(now.text(), /Jan 2027/, "it moved on by itself");
    assert.ok(asked.some((u) => u.includes("/api/dashboard/")), "today's figures are asked for");
    assert.match(old.text(), /Nov 2026/, "a month somebody picked stays");
    now.close(); old.close();

    clock("2026-12-31T23:59:00+08:00");
    const picked = await open(Page, `${open31}&month=2026-12`);
    await pass(2 * 60_000);
    assert.match(picked.at.search, /month=2027-01/, "on this month, it follows");
    picked.close();
  });
}

test("the Monthly Report on 1 January: back to December, then Next opens January", async () => {
  clock("2027-01-01T09:00:00+08:00");
  asked.length = 0;
  const page = await open(DailyReportPage, "/daily-report?edition=monthly&date=2026-12-31");
  const last = () => asked.filter((u) => u.includes("operations.json")).at(-1);
  const nextButton = page.el((e) => e.tagName === "BUTTON" && /Next|›|→/.test(`${e.textContent} ${e.attrs.title ?? ""}`));
  assert.match(last(), /date=2026-12-31/);
  assert.equal(off(nextButton), false);
  await page.press(nextButton);
  assert.match(last(), /date=2027-01-01/, "Next was on, and did nothing");
  assert.equal(off(nextButton), true, "January is the newest");
  page.close();
});

test("report steps: no month is skipped, and the last step lands on today", () => {
  const go = (...a) => stepReportAnchor(...a);
  assert.equal(go("monthly", "2026-12-31", 1, "2027-01-02"), "2027-01-02");
  assert.equal(go("monthly", "2027-01-31", 1, "2027-03-15"), "2027-02-01", "31 Jan + 1 month is February");
  assert.equal(go("monthly", "2027-03-31", -1, "2027-03-31"), "2027-02-01");
  assert.equal(go("monthly", "2027-01-02", -1, "2027-01-02"), "2026-12-01");
  assert.equal(go("monthly", "2027-01-02", 1, "2027-01-02"), null);
  assert.equal(go("weekly", "2026-12-28", 1, "2027-01-02"), "2027-01-02", "this week, not 4 January");
  assert.equal(go("weekly", "2026-12-20", 1, "2027-01-02"), "2026-12-27");
  assert.equal(go("weekly", "2027-01-02", 1, "2027-01-02"), null);
});

test("who moves on when the day turns, and who stays", () => {
  const roll = (p) => lib.rollPeriod(p, "2026-12-31", "2027-01-01");
  assert.deepEqual(roll({ mode: "monthly", month: "2026-12", day: "2026-12-31" }), { mode: "monthly", month: "2027-01", day: "2027-01-01" });
  assert.deepEqual(roll({ mode: "monthly", month: "2026-12" }), { mode: "monthly", month: "2027-01" });
  assert.deepEqual(roll({ mode: "ytd", month: "2026-12" }), { mode: "ytd", month: "2027-01" });
  assert.equal(lib.quarterOfPeriod(roll(lib.quarterPeriod("2026-Q4", "2026-12-31"))), "2027-Q1");
  for (const p of [
    { mode: "monthly", month: "2026-12", day: "2026-12-30" }, { mode: "monthly", month: "2026-11" }, { mode: "ytd", month: "2025-12" },
    { mode: "monthly", month: "" }, lib.quarterPeriod("2026-Q3", "2026-12-31"), { mode: "range", month: "2026-12", from: "2026-12-25", to: "2026-12-31" },
  ]) assert.equal(roll(p), p, JSON.stringify(p));
  const mid = { mode: "monthly", month: "2026-12" };
  assert.equal(lib.rollPeriod(mid, "2026-12-30", "2026-12-31"), mid);
});

test("a finance report: the stepper reaches the new month; a sleeping tab catches up when it is back in front", async () => {
  const Report = ({ first }) => {
    const [ym, setYm] = useMonthChoice(first);
    return React.createElement(PeriodStepper, { value: ym, options: monthOptions(useTodayMY().slice(0, 7), 18), onChange: setYm });
  };
  clock("2026-12-31T23:59:00+08:00");
  const now = await open(Report, "/");
  const old = await open(Report, "/", { first: "2026-11" });
  assert.equal(off(now.button("Next period")), true);
  doc.hidden = true;
  await pass(2 * 60_000);
  assert.match(now.text(), /Dec 2026/, "nothing is drawn in a hidden tab");
  doc.hidden = false;
  tell("visibilitychange");
  await settle();
  assert.match(now.text(), /Jan 2027/);
  await now.press(now.button("Previous period"));
  assert.match(now.text(), /Dec 2026/);
  assert.equal(off(now.button("Next period")), false);
  assert.match(old.text(), /Nov 2026/);
  now.close(); old.close();
});

test("before 8 in the morning it is already the new day in Malaysia", async () => {
  clock("2026-12-31T23:59:30+08:00");
  const Day = () => useTodayMY();
  const page = await open(Day, "/");
  assert.equal(page.text().trim(), "2026-12-31");
  await pass(60_000);
  assert.equal(new Date().toISOString().slice(0, 10), "2026-12-31", "still yesterday in UTC");
  assert.equal(page.text().trim(), "2027-01-01");
  page.close();
});

test("Forecast P&L: the months ahead stay open under somebody typing over midnight, and are saved as keyed", async () => {
  const { RouterProvider, createMemoryRouter } = await import("react-router-dom");
  const { ToastProvider } = await import("../src/components/ui/toast.tsx");
  const { ConfirmProvider } = await import("../src/components/ui/confirm-dialog.tsx");
  const { forecastPnlWindow } = await import("../src/lib/pnl-forecast.ts");
  const { forecastLineGroups } = await import("../src/lib/forecast-pnl.ts");
  const ForecastPage = (await import("../src/pages/forecast.tsx")).default;
  const acc = forecastPnlWindow(undefined, forecastLineGroups([], {}, []), { override: {}, mappedAccounts: new Set(), deptAccount: () => null, accountOf: () => undefined });
  const month = (salesSen) => ({ salesSen, pct: {} });
  const answers = [
    ["/pl-monthly", { fyLabel: "FY", columns: [{ ym: "2026-12", label: "Dec 2026" }], edit: { windows: { acc, "2026-12": acc }, months: ["2026-12"] } }],
    ["/section-map", { map: {} }], ["/departments", { departments: [], mappedAccounts: [] }], ["/coa", []], ["/api/customers", []], ["/suppliers", {}],
    ["-actuals", { months: {} }], ["/api/accounting/forecast", { months: { "2026-12": month(100000), "2027-01": month(200000) } }],
  ];
  let saved;
  const was = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (init?.method === "PUT") saved = JSON.parse(init.body).months;
    return Response.json({ success: true, data: answers.find(([part]) => String(url).includes(part))?.[1] ?? null });
  };
  clock("2026-12-31T23:59:00+08:00");
  const box = new El("div");
  const page = React.createElement(ToastProvider, null, React.createElement(ConfirmProvider, null, React.createElement(ForecastPage)));
  const root = createRoot(box);
  root.render(React.createElement(RouterProvider, { router: createMemoryRouter([{ path: "*", element: page }]) }));
  await settle();
  const props = (el) => el[Object.keys(el).find((k) => k.startsWith("__reactProps"))];
  const january = () => box.all().find((e) => e.tagName === "INPUT" && /^Jan 2027/.test(e.attrs["aria-label"] ?? ""));
  const type = async (value) => { assert.ok(january(), "January's box is on the screen"); props(january()).onChange({ target: { value } }); await settle(); };
  await type("77");
  await pass(2 * 60_000);
  await type("7777");
  assert.ok(january(), "still there after the next key");
  props(box.all().find((e) => e.tagName === "BUTTON" && /^\s*Save/.test(e.textContent))).onClick({});
  await settle();
  assert.equal(saved["2027-01"].salesSen, 777700);
  assert.equal(saved["2026-12"].salesSen, 100000);
  root.unmount();
  globalThis.fetch = was;
});
