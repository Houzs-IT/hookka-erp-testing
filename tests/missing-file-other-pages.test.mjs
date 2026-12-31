// One missing page file kept every other page of the worker app and the phone app (/m)
// on its error screen: they keep one error boundary for all their pages.
// Real src/router.tsx and real error screen; only the layouts and pages are stand-ins.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));
// What router.tsx itself imports from layouts and pages becomes globalThis.stub(<name>).
register(`data:text/javascript,${encodeURIComponent(`
  export const resolve = (s, c, next) =>
    c.parentURL?.split("?")[0].endsWith("/src/router.tsx") && /^\\.\\/(layouts|pages|components\\/RequireAuth|dashboard-routes)/.test(s)
      ? { url: "stub:" + s, shortCircuit: true } : next(s, c);
  export const load = async (u, c, next) => u.split("?")[0].endsWith("/error-boundary.tsx")
    ? next(u, c).then((m) => ({ ...m, source: "import.meta.env = {};" + m.source })) // Vite's
    : u.startsWith("stub:")
    ? { format: "module", shortCircuit: true, source: "const part = globalThis.stub(" + JSON.stringify(u.slice(7)) + "); export default part; export const MeetingBook = part;" }
    : next(u, c);
`)}`);

// ── As much of a browser as React and the router ask for ──
const noop = () => {};
class Node {
  constructor(name, type = 1) {
    Object.assign(this, { nodeName: name.toUpperCase(), tagName: name.toUpperCase(), nodeType: type, childNodes: [], style: {}, attrs: {}, parentNode: null });
    this.namespaceURI = "http://www.w3.org/1999/xhtml";
    this.ownerDocument = globalThis.document;
  }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes.at(-1) ?? null; }
  get nextSibling() { const all = this.parentNode?.childNodes ?? []; return all[all.indexOf(this) + 1] ?? null; }
  insertBefore(node, before) {
    node.parentNode?.removeChild(node);
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, node);
    node.parentNode = this;
    return node;
  }
  appendChild(node) { return this.insertBefore(node, null); }
  removeChild(node) { this.childNodes.splice(this.childNodes.indexOf(node), 1); node.parentNode = null; return node; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  removeAttribute(k) { delete this.attrs[k]; }
  set textContent(v) { this.childNodes = []; if (v) this.appendChild(Object.assign(new Node("#text", 3), { nodeValue: v })); }
  get text() { return this.style.display === "none" ? "" : (this.nodeValue ?? this.childNodes.map((c) => c.text).join(" ")); }
  addEventListener() {}
  removeEventListener() {}
  links() { return [...(this.nodeName === "A" ? [this.attrs.href] : []), ...this.childNodes.flatMap((c) => c.links())]; }
}
const set = (k, value) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
const doc = new Node("#document", 9);
Object.assign(doc, {
  createElement: (n) => new Node(n), createElementNS: (_, n) => new Node(n), createComment: () => new Node("#comment", 8),
  createTextNode: (t) => Object.assign(new Node("#text", 3), { nodeValue: t }),
  querySelector: () => null, querySelectorAll: () => [], activeElement: null, hidden: false,
});
set("document", doc);
doc.body = new Node("body");
doc.documentElement = new Node("html");
const storage = { length: 0, key: () => null, getItem: () => null, setItem: noop, removeItem: noop };
let reloads = 0;
const location = { pathname: "/worker/history", search: "", hash: "", origin: "https://erp.test", href: "https://erp.test/worker/history", reload: () => { reloads++; } };
const go = (state, _title, url) => { history.state = state; if (url) Object.assign(location, { pathname: new URL(url, location.origin).pathname, search: new URL(url, location.origin).search }); };
const history = { state: null, pushState: go, replaceState: go, go: noop };
const listeners = {};
const win = { document: doc, location, history, HTMLIFrameElement: class {}, addEventListener: (k, f) => { listeners[k] = f; }, removeEventListener: noop, dispatchEvent: noop, localStorage: storage, sessionStorage: storage, scrollTo: noop };
doc.defaultView = win;
set("window", win);
set("location", location);
set("history", history);
set("localStorage", storage);
set("sessionStorage", storage);
set("navigator", { onLine: true, userAgent: "" });

const later = globalThis.setTimeout;
let speed = 1;
set("setTimeout", (f, ms, ...a) => (ms >= 3_000 ? later(f, ms / speed, ...a).unref() : later(f, ms / speed, ...a))); // later looks do not hold the run
AbortSignal.timeout = (ms) => { const c = new AbortController(); setTimeout(() => c.abort(new Error("timeout")), ms); return c.signal; };
const seconds = (n) => new Promise((r) => later(r, (n * 1000) / speed)); // of the page's own time
const reloaded = async () => { for (const end = Date.now() + 10_000; Date.now() < end && !reloads;) await new Promise((r) => later(r, 5)); assert.ok(reloads > 0); }; // a busy computer is given time
Object.assign(win, { setTimeout: globalThis.setTimeout, clearTimeout, setInterval: (f, ms) => setInterval(f, ms).unref(), clearInterval });
let signal = true;
let stalls = null; // these addresses get no answer
let there = false;
set("fetch", async (url, init) => {
  if (stalls?.test(String(url))) return new Promise((_, no) => init.signal.addEventListener("abort", () => no(init.signal.reason)));
  if (there && String(url).startsWith("/assets/")) return new Response("", { headers: { "content-type": "application/javascript" } });
  if (!signal) throw new TypeError("Failed to fetch");
  if (String(url).startsWith("/assets/")) return new Response("", { status: 404, headers: { "content-type": "text/html" } });
  return new Response("", { status: 200 });
});

const React = await import("react");
set("React", React);
const h = React.createElement;
const { createRoot } = await import("react-dom/client");
const { Outlet, Route, RouterProvider, Routes, useSearchParams } = await import("react-router-dom");
const missing = (name) => new TypeError(`Failed to fetch dynamically imported module: https://erp.test/assets/${name}-AbCd1234.js`);
const Employees = React.lazy(async () => { throw missing("EmployeesRoute"); });
// The phone's home keeps its views in the query.
const Home = () => (useSearchParams()[0].get("view") === "service" ? h(Employees) : h("p", null, "phone page"));
let opened = 0;
const Rewrites = () => {
  const [, rewrite] = useSearchParams();
  const [broken, setBroken] = React.useState(false);
  React.useEffect(() => { opened++; const n = String(opened); setBroken(true); later(() => rewrite({ n }, { replace: true }), 20); }, []);
  if (broken) throw missing("rewrites");
  return null;
};
const Say = (text) => () => h("p", null, text);
set("stub", (name) => {
  if (name.endsWith("/worker/pay")) throw missing("pay");
  if (name.endsWith("Layout") && !name.includes("/m/")) return () => h(Outlet);
  if (name.endsWith("RequireAuth")) return ({ children }) => children;
  if (name.endsWith("MobileLayout")) {
    return () => h(Routes, null,
      h(Route, { path: "employees", element: h(React.Suspense, { fallback: "Loading" }, h(Employees)) }),
      h(Route, { path: "rewrites", element: h(Rewrites) }),
      h(Route, { path: "*", element: h(React.Suspense, { fallback: "Loading" }, h(Home)) }));
  }
  return Say(`page ${name.split("/").pop()}`);
});
const { router } = await import("../src/router.tsx");
console.error = noop;
console.warn = noop;

const box = new Node("div");
createRoot(box, { onCaughtError: noop }).render(h(RouterProvider, { router }));
const shows = async (what) => {
  for (const end = Date.now() + 3_000; Date.now() < end && !what.test(box.text);) await new Promise((r) => setTimeout(r, 5));
  assert.match(box.text, what);
};

for (const [app, bad, loaded, page, home] of [
  ["the worker app", "/worker/pay", "/worker/history", /^page history$/, "/worker"],
  ["the phone app", "/m/employees", "/m/more", /^phone page$/, "/m"],
]) {
  for (const [what, on, words] of [["the file is missing", true, /This page is being updated/], ["no signal", false, /The signal is weak/]]) {
    test(`${app}, ${what}: the screen has a way out, and a page that is loaded opens at once`, async () => {
      signal = on;
      await router.navigate(loaded);
      await shows(page);
      await router.navigate(bad);
      await shows(words);
      assert.match(box.text, /Try Again/);
      assert.deepEqual(box.links(), [home], "the home of this app, not the office's");
      await router.navigate(loaded);
      await new Promise((r) => setTimeout(r, 50));
      assert.match(box.text, page);
      // The file that did not come is still said to be missing on its own page.
      await router.navigate(bad);
      await shows(words);
    });
  }
}

test("the phone's home itself did not come: its menu is offered", async () => {
  const { ErrorFallback } = await import("../src/components/ui/error-boundary.tsx");
  const { MemoryRouter } = await import("react-router-dom");
  const root = new Node("div");
  createRoot(root).render(h(MemoryRouter, { initialEntries: ["/m"] }, h(ErrorFallback, { error: null })));
  for (const end = Date.now() + 3_000; Date.now() < end && !root.text;) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(root.links(), ["/m/more"]);
});

const button = (words, from) => [from, ...from.childNodes.flatMap(function all(c) { return [c, ...c.childNodes.flatMap(all)]; })].find((n) => n.nodeName === "BUTTON" && n.text.trim() === words);
const tap = (words, from = box) => { const b = button(words, from); b[Object.keys(b).find((k) => k.startsWith("__reactProps"))].onClick(); };

test("another view of the phone's home, which is only another query, opens again", async () => {
  await router.navigate("/m");
  await shows(/^phone page$/);
  await router.navigate("/m?view=service");
  await shows(/being updated|signal is weak/);
  await router.navigate("/m");
  await shows(/^phone page$/);
});

test("a page that rewrites its own query does not open again and again", async () => {
  await router.navigate("/m/rewrites");
  await shows(/being updated|signal is weak/);
  await new Promise((r) => later(r, 100));
  assert.equal(opened, 1);
  await router.navigate("/worker/history");
});

test("Try Again before the first look has ended: the page still opens by itself later", async () => {
  speed = 20;
  stalls = /./;
  reloads = 0;
  await router.navigate("/worker/pay");
  await shows(/One moment/);
  tap("Try Again");
  await seconds(60);
  assert.equal(reloads, 0);
  stalls = null;
  there = signal = true;
  await reloaded();
  await router.navigate("/worker/history");
  there = false;
  speed = 1;
});

test("Try Again on a stalled file, then another page: that page is not reloaded", async () => {
  speed = 20;
  signal = true;
  await router.navigate("/worker/pay");
  await shows(/being updated/);
  stalls = /assets/;
  reloads = 0;
  tap("Try Again");
  await seconds(2);
  await router.navigate("/worker/history");
  await seconds(60);
  assert.equal(reloads, 0);
  assert.match(box.text, /page history/);
  stalls = null;
  speed = 1;
});

test("a tapped PDF: asks, shows that it waits, and Cancel or another page ends the wait", async () => {
  const { DidNotLoad } = await import("../src/components/missing-page.tsx");
  const root = new Node("div");
  createRoot(root).render(h(DidNotLoad));
  const says = async (what) => {
    for (const end = Date.now() + 3_000; Date.now() < end && !what.test(root.text);) await new Promise((r) => later(r, 5));
    assert.match(root.text, what);
  };
  await seconds(0.05);
  const fail = () => listeners["vite:preloadError"]({ payload: missing("generate-so-pdf") });
  speed = 20;
  reloads = 0;
  stalls = /assets/;
  for (const end of [() => tap("Cancel", root), () => { location.pathname = "/worker/issue"; }]) {
    fail();
    await says(/This did not load/);
    tap("Reload page", root);
    await says(/One moment.*Cancel/);
    end();
    await says(/^$/);
    await seconds(60);
    assert.equal(reloads, 0);
  }
  // Nobody ends it: it reloads.
  fail();
  await says(/This did not load/);
  tap("Reload page", root);
  await seconds(40);
  assert.equal(reloads, 1);
  tap("Cancel", root);
  // The site does not answer.
  stalls = null;
  signal = false;
  await says(/^$/);
  fail();
  await says(/This did not load/);
  tap("Reload page", root);
  await says(/No signal/);
  assert.equal(reloads, 1);
  speed = 1;
});
