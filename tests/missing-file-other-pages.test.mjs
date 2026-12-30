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
const location = { pathname: "/worker/history", search: "", hash: "", origin: "https://erp.test", href: "https://erp.test/worker/history", reload: () => assert.fail("reloaded") };
const go = (state, _title, url) => { history.state = state; if (url) location.pathname = new URL(url, location.origin).pathname; };
const history = { state: null, pushState: go, replaceState: go, go: noop };
const win = { document: doc, location, history, HTMLIFrameElement: class {}, addEventListener: noop, removeEventListener: noop, dispatchEvent: noop, localStorage: storage, sessionStorage: storage, scrollTo: noop };
doc.defaultView = win;
set("window", win);
set("location", location);
set("history", history);
set("localStorage", storage);
set("sessionStorage", storage);
set("navigator", { onLine: true, userAgent: "" });

const later = globalThis.setTimeout;
set("setTimeout", (f, ms, ...a) => (ms >= 3_000 ? later(f, ms, ...a).unref() : later(f, ms, ...a))); // later looks do not hold the run
Object.assign(win, { setTimeout: globalThis.setTimeout, clearTimeout, setInterval: (f, ms) => setInterval(f, ms).unref(), clearInterval });
let signal = true;
set("fetch", async (url) => {
  if (!signal) throw new TypeError("Failed to fetch");
  if (String(url).startsWith("/assets/")) return new Response("", { status: 404, headers: { "content-type": "text/html" } });
  return new Response("", { status: 200 });
});

const React = await import("react");
set("React", React);
const h = React.createElement;
const { createRoot } = await import("react-dom/client");
const { Outlet, Route, RouterProvider, Routes } = await import("react-router-dom");
const missing = (name) => new TypeError(`Failed to fetch dynamically imported module: https://erp.test/assets/${name}-AbCd1234.js`);
const Employees = React.lazy(async () => { throw missing("EmployeesRoute"); });
const Say = (text) => () => h("p", null, text);
set("stub", (name) => {
  if (name.endsWith("/worker/pay")) throw missing("pay");
  if (name.endsWith("Layout") && !name.includes("/m/")) return () => h(Outlet);
  if (name.endsWith("RequireAuth")) return ({ children }) => children;
  if (name.endsWith("MobileLayout")) {
    return () => h(Routes, null,
      h(Route, { path: "employees", element: h(React.Suspense, { fallback: "Loading" }, h(Employees)) }),
      h(Route, { path: "*", element: h("p", null, "phone page") }));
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
