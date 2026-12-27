// The phone opened a sales order by asking for it twice, one after the other: the
// gate read it, and the page drawn behind the gate read it again (0.5 s each).
import test from "node:test";
import assert from "node:assert/strict";

globalThis.BroadcastChannel = undefined;
const noop = () => {};
const doc = { nodeType: 9, addEventListener: noop, removeEventListener: noop, activeElement: null, body: {} };
globalThis.document = doc;
const kept = new Map();
globalThis.window = {
  HTMLIFrameElement: class {},
  document: doc,
  addEventListener: noop,
  removeEventListener: noop,
  localStorage: {
    get length() { return kept.size; },
    getItem: (k) => kept.get(k) ?? null,
    setItem: (k, v) => void kept.set(k, v),
    removeItem: (k) => void kept.delete(k),
    key: (i) => [...kept.keys()][i] ?? null,
  },
};
const box = () => ({
  nodeType: 1, tagName: "DIV", nodeName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml",
  ownerDocument: doc, addEventListener: noop, removeEventListener: noop,
});

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { useCachedJson, invalidateCache } = await import("../src/lib/cached-fetch.ts");
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (ok) => { for (let i = 0; i < 500 && !ok(); i++) await wait(10); };

let asked = 0;
globalThis.fetch = async () => {
  asked++;
  const body = JSON.stringify({ success: true, data: { v: asked } });
  return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
};

const seen = {};
let refresh;
function Page({ url, name }) {
  const r = useCachedJson(url);
  React.useEffect(() => { seen[name] = r.data?.data?.v; refresh = r.refresh; });
  return null;
}
function Gate({ url }) {
  const { data } = useCachedJson(url);
  return data ? React.createElement(Page, { url, name: "page" }) : null;
}
const open = (el) => { const root = createRoot(box()); root.render(el); return root; };

test("a page drawn behind a gate uses the gate's answer", async () => {
  asked = 0;
  const root = open(React.createElement(Gate, { url: "/api/orders/1" }));
  await until(() => seen.page === 1);
  await wait(60);
  assert.equal(seen.page, 1);
  assert.equal(asked, 1);
  refresh();
  await until(() => seen.page === 2);
  assert.equal(asked, 2, "refresh always asks");
  root.unmount();
});

test("after a save the next page asks, however soon", async () => {
  asked = 0;
  const url = "/api/orders/2";
  open(React.createElement(Page, { url, name: "a" }));
  await until(() => seen.a === 1);
  assert.equal(asked, 1);
  kept.clear();
  invalidateCache(url);
  await until(() => seen.a === 2);
  assert.equal(asked, 2, "the open page reads again");
  assert.equal(seen.a, 2);
});

test("a page opened later asks again", async () => {
  asked = 0;
  const url = "/api/orders/3";
  open(React.createElement(Page, { url, name: "a" })).unmount();
  open(React.createElement(Page, { url, name: "a" }));
  await wait(1100);
  const before = asked;
  open(React.createElement(Page, { url, name: "b" }));
  await until(() => asked > before && seen.b === asked);
  assert.equal(asked, before + 1);
});
