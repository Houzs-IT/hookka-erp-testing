// Every release emptied the saved lists of every phone and PC and made them download the program
// again (BUG-2026-12-26-202245). A copy now stays until the server answers, a big sheet stays on the
// device, and none of it may reach the next person or keep a screen from opening.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import vm from "node:vm";
import { tables } from "./_idb.mjs";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));

const store = new Map();
const noop = () => {};
const doc = { nodeType: 9, addEventListener: noop, removeEventListener: noop, activeElement: null, body: {} };
const localStorage = {
  get length() { return store.size; },
  key: (i) => [...store.keys()][i] ?? null,
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => void store.set(k, String(v)),
  removeItem: (k) => void store.delete(k),
};
globalThis.BroadcastChannel = undefined;
globalThis.localStorage = localStorage;
globalThis.document = doc;
globalThis.window = {
  HTMLIFrameElement: class {}, document: doc, addEventListener: noop, removeEventListener: noop, localStorage,
};
const container = () => ({
  nodeType: 1, tagName: "DIV", nodeName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml",
  ownerDocument: doc, addEventListener: noop, removeEventListener: noop,
});

const DAY = 24 * 60 * 60 * 1000;
const saved = (data, age = 0) => `{"data":${JSON.stringify(data)},"fetchedAt":${Date.now() - age}}`;
// What the previous release left on the device.
store.set("hookka-cache:mk3x9a:/api/orders", saved({ data: ["old name"] }));
store.set("hookka-cache:s1:/api/orders", saved({ data: ["kept"] }, DAY));
store.set("hookka-cache:s1:/api/holiday", saved({ data: ["too old"] }, 5 * DAY));
store.set("hookka-cache:m-scan-so-made:v1", "[]");
store.set("datagrid-cols", "mine");

const React = await import("react");
globalThis.React = React;
const { createRoot } = await import("react-dom/client");
const { useCachedJson, peekCache, cachedAt, invalidateCachePrefix } = await import("../src/lib/cached-fetch.ts");
const { forgetApiCache, dropCopiesAfterCrash } = await import("../src/lib/local-store.ts");
const { readBigCopy, saveBigCopy } = await import("../src/lib/big-copies.ts");

const until = async (ok) => {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(ok(), "never happened");
};
const answer = (text, extra = {}) => ({ ok: true, status: 200, text: async () => text, headers: new Headers(extra) });
/** Draw a page that shows `url`; `seen` is every object it was given. */
function open(url, { hook = useCachedJson, options, wrap = (el) => el } = {}) {
  const page = { seen: [], root: createRoot(container(), { onCaughtError: noop, onUncaughtError: noop }) };
  function Page() {
    page.hook = hook(url, 300, options);
    if (page.hook.data !== null && page.seen.at(-1) !== page.hook.data) page.seen.push(page.hook.data);
    page.draw?.(page.hook.data);
    return null;
  }
  page.start = () => page.root.render(wrap(React.createElement(Page)));
  return page;
}

test("a release keeps the saved lists and the phone's own records", () => {
  assert.deepEqual([...store.keys()].sort(), [
    "datagrid-cols", "hookka-cache:m-scan-so-made:v1", "hookka-cache:s1:/api/holiday", "hookka-cache:s1:/api/orders",
  ]);
  assert.deepEqual(peekCache("/api/orders"), { data: ["kept"] });
  assert.equal(peekCache("/api/holiday"), null, "older than four days: not shown");
  assert.doesNotMatch(readFileSync("src/lib/cached-fetch.ts", "utf8"), /__BUILD_ID__/);
});

test("an answer that is the saved copy leaves the page's data alone, a different one replaces it", async () => {
  let text = '{"data":["kept"]}';
  globalThis.fetch = async () => answer(text);
  const before = cachedAt("/api/orders");
  const page = open("/api/orders");
  page.start();
  await until(() => cachedAt("/api/orders") > before); // the caption says it is of this minute
  await until(() => !page.hook.isFetching());
  assert.equal(page.seen.length, 1, "one object: nothing is worked out twice");
  page.hook.refresh();
  await until(() => page.seen.length === 2);
  assert.deepEqual(page.seen[1], page.seen[0], "a refresh somebody asked for hands over a new object, as before");
  text = '{"data":["kept","new"]}';
  page.hook.refresh();
  await until(() => page.hook.data.data.length === 2);
  page.root.unmount();
});

const sheet = "/api/production-orders?fields=minimal&dept=FAB_CUT";
const rows = JSON.stringify({ data: [{ id: "po-1", note: "x".repeat(600_000) }] });

test("a big sheet is there when the app opens again, and is not downloaded again when nothing changed", async () => {
  globalThis.fetch = async () => answer(rows, { ETag: 'W/"v1"' });
  const first = open(sheet, { options: { reuseUnchanged: true } });
  first.start();
  await until(() => tables.get("rows")?.has(sheet));
  first.root.unmount();
  assert.ok(![...store.keys()].some((k) => k.endsWith(sheet)), "too big for localStorage");

  const reopened = await import("../src/lib/cached-fetch.ts?reopened");
  const asked = [];
  let reply;
  globalThis.fetch = (url) => {
    asked.push(url);
    return new Promise((resolve) => (reply = () => resolve(answer('{"success":true,"unchanged":true,"version":"v1"}'))));
  };
  const again = open(sheet, { hook: reopened.useCachedJson, options: { reuseUnchanged: true } });
  again.start();
  await until(() => again.hook?.data);
  assert.equal(again.hook.data.data[0].id, "po-1", "shown before the server answered");
  assert.equal(again.hook.loading, false);
  assert.equal(reopened.isRevalidating(), true, "with the Updating hint");
  assert.deepEqual(asked, [`${sheet}&ifVersion=v1`]);
  reply();
  await until(() => !again.hook.isFetching());
  assert.equal(again.seen.length, 1, "the same rows, drawn once");
  assert.equal(reopened.isRevalidating(), false);
  again.root.unmount();
});

test("an edit drops the big copy; it is written again when the editing has stopped", async (t) => {
  assert.ok(await readBigCopy(sheet));
  invalidateCachePrefix("/api/production-orders");
  assert.equal(await readBigCopy(sheet), null);
  const copy = { text: rows, fetchedAt: Date.now() };
  assert.equal(saveBigCopy(sheet, copy), false, "not after each edit");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 31_000 });
  assert.equal(saveBigCopy(sheet, copy), true);
  assert.equal(saveBigCopy(sheet, copy), false, "at most once every two minutes");
});

test("nobody is shown the copies of the person before", async () => {
  await until(() => tables.get("rows").has(sheet));
  const left = ["rows", "sizes"].map((name) => [name, structuredClone(tables.get(name).get(sheet))]);
  forgetApiCache(); // sign-out, sign-in
  assert.equal(await readBigCopy(sheet), null);
  assert.equal(peekCache("/api/orders"), null);
  assert.ok(![...store.keys()].some((k) => k.startsWith("hookka-cache:")));
  // The browser was closed before the rows themselves were gone.
  await until(() => !tables.get("rows").has(sheet));
  for (const [name, row] of left) tables.get(name).set(sheet, row);
  assert.equal(await readBigCopy(sheet), null);
  saveBigCopy("/api/other", { text: "[]", fetchedAt: Date.now() });
  await until(() => tables.get("rows").has("/api/other"));
  assert.equal(await readBigCopy(sheet), null, "the next person's own copies do not open it either");
  await until(() => !tables.get("rows").has(sheet));
});

test("a list this person may no longer read, or a record that is gone, does not open on the old copy", async () => {
  for (const status of [403, 404]) {
    const url = `/api/closed/${status}`;
    store.set(`hookka-cache:s1:${url}`, saved({ data: ["was allowed"] }));
    globalThis.fetch = async () => ({ ok: false, status });
    const page = open(url);
    page.start();
    await until(() => page.hook?.failure);
    page.root.unmount();
    assert.equal(peekCache(url), null);
  }
});

test("a screen that cannot draw an older copy gets one more try without it", async () => {
  const { ErrorBoundary } = await import("../src/components/ui/error-boundary.tsx");
  store.set("hookka-cache:s1:/api/shape", saved({ data: { rows: [] } })); // an older release's shape
  globalThis.fetch = async () => answer('{"data":[1,2]}');
  const Fallback = () => null;
  const page = open("/api/shape", {
    wrap: (el) => React.createElement(ErrorBoundary, { fallback: React.createElement(Fallback) }, el),
  });
  let crashes = 0;
  let drawn = null;
  page.draw = (data) => {
    if (!data) return;
    if (!Array.isArray(data.data)) {
      crashes++;
      throw new Error("rows.map is not a function");
    }
    drawn = data.data;
  };
  const log = console.error;
  console.error = noop;
  page.start();
  await until(() => drawn);
  console.error = log;
  assert.deepEqual(drawn, [1, 2]);
  assert.ok(crashes > 0);
  assert.equal(dropCopiesAfterCrash(), false, "a screen that is really broken shows its error");
  assert.equal(dropCopiesAfterCrash(Date.now() + 61_000), true);
  page.root.unmount();
});

test("the phone keeps the program files a release did not change", async () => {
  const files = (names) => new Map(names.map((n) => [`http://x${n}`, true]));
  const boxes = new Map([
    ["hookka-shell-index-old.js", files(["/worker"])],
    ["hookka-pdf-preview", files(["/pdf-preview/a.pdf"])],
    ["hookka-assets", files([...Array.from({ length: 700 }, (_, i) => `/assets/old${i}.js`), "/assets/react-core-a.js"])],
  ]);
  const cache = (map) => ({
    add: async (u) => void map.set(`http://x${u}`, true),
    keys: async () => [...map.keys()].map((url) => ({ url })),
    delete: async (r) => map.delete(r.url),
  });
  const asked = [];
  const on = {};
  const waits = [];
  vm.runInNewContext(readFileSync("public/sw.js", "utf8"), {
    self: {
      location: { href: "http://x/sw.js?v=index-new.js" },
      addEventListener: (k, f) => (on[k] = f),
      clients: { claim: async () => {} },
    },
    caches: {
      open: async (n) => cache(boxes.get(n) ?? boxes.set(n, new Map()).get(n)),
      keys: async () => [...boxes.keys()],
      delete: async (n) => boxes.delete(n),
    },
    fetch: async (u) => {
      asked.push(u);
      return {
        ok: true,
        text: async () => '<script src="/assets/index-new.js"></script><link href="/assets/react-core-a.js">',
        json: async () => ["/assets/old0.js", "/assets/scan-new.js"],
      };
    },
    URL,
    setTimeout: () => 0,
  });
  on.activate({ waitUntil: (p) => waits.push(p) });
  await Promise.all(waits);
  assert.deepEqual([...boxes.keys()].sort(), ["hookka-assets", "hookka-pdf-preview"], "only the old page goes");
  on.message({ data: "PRECACHE_ASSETS", waitUntil: (p) => waits.push(p) });
  await Promise.all(waits);
  const kept = [...boxes.get("hookka-assets").keys()].map((u) => u.slice("http://x/assets/".length));
  assert.equal(kept.length, 700, "no more than a whole app's worth");
  assert.ok(["index-new.js", "scan-new.js", "react-core-a.js", "old0.js"].every((n) => kept.includes(n)), "all the current build names stay");
  assert.ok(!kept.includes("old1.js"), "the oldest that it does not name goes first");
});
