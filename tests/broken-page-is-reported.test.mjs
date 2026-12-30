// On 29 Dec 2026 pages stood on "Something went wrong" for hours and System Health showed no error: React
// catches such a crash, so the browser never fires its "error" event, which was all fe-rum.ts listened to.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));

const sent = [];
const noop = () => {};
globalThis.fetch = async (url, init) => {
  sent.push({ url, keepalive: init.keepalive, events: JSON.parse(init.body).events });
  return { ok: true };
};
globalThis.window = { location: { pathname: "/sales/so-1" }, addEventListener: noop, removeEventListener: noop };
globalThis.sessionStorage = { getItem: () => null, setItem: noop, removeItem: noop };
globalThis.localStorage = { length: 0, key: () => null, getItem: () => null, setItem: noop, removeItem: noop };

const { reportPageBroken } = await import("../src/lib/fe-rum.ts");
const { ErrorBoundary } = await import("../src/components/ui/error-boundary.tsx");

test("a crash behind 'Something went wrong' is sent at once, with the page and the reason", () => {
  const was = console.error;
  console.error = noop;
  const boundary = new ErrorBoundary({ children: null });
  boundary.setState = noop;
  boundary.componentDidCatch(new TypeError("x is not a function"), { componentStack: "" });
  console.error = was;
  assert.equal(sent.length, 1);
  const [{ url, keepalive, events: [e] }] = sent;
  assert.equal(url, "/api/fe-rum/event");
  assert.equal(keepalive, true, "a reload may follow");
  assert.equal(e.kind, "error");
  assert.equal(e.route, "/sales/so-1");
  assert.equal(e.msg, "Something went wrong: x is not a function");
  assert.match(e.stack, /TypeError/);
  assert.ok(e.stack.length <= 400);
});

test("something that is not an Error, and a missing file, are sent too", () => {
  sent.length = 0;
  reportPageBroken("A page file is missing, reload 1");
  reportPageBroken("Something went wrong", "text");
  assert.deepEqual(sent.map((s) => s.events[0].msg), ["A page file is missing, reload 1", "Something went wrong"]);
});

test("a page the browser has translated says so: that is a known way to break a screen", () => {
  sent.length = 0;
  const was = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { value: { documentElement: { className: "translated-ltr" } }, configurable: true });
  reportPageBroken("Something went wrong", new Error("insertBefore"));
  if (was) Object.defineProperty(globalThis, "document", was); else delete globalThis.document;
  assert.deepEqual(sent.map((s) => s.events[0].msg), ["[page translated] Something went wrong: insertBefore"]);
});

test("the frame around the pages and the reload for a missing file report as well", () => {
  const router = readFileSync("src/router.tsx", "utf8");
  assert.equal((router.match(/errorElement: <FrameBroken \/>/g) ?? []).length, (router.match(/errorElement:/g) ?? []).length);
  assert.match(router, /function FrameBroken\(\)[\s\S]*?useRouteError\(\)[\s\S]*?reportPageBroken\(/);
  const main = readFileSync("src/main.tsx", "utf8");
  const recover = main.slice(main.indexOf("function recoverFromStaleChunk"));
  assert.ok(recover.indexOf("reportPageBroken(") < recover.indexOf("window.location.reload()"), "before the reload");
});
