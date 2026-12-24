// A body over the localStorage quota (the /production history is 76 MB) used to be turned into
// a string only for the write to fail, ~0.4 s of frozen page. It must go straight to memory.
// Renders the real hook with react-dom in node, like production-poll-skip-inflight.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";

globalThis.__BUILD_ID__ = "test-build";
globalThis.BroadcastChannel = undefined;
const noop = () => {};
const doc = { nodeType: 9, addEventListener: noop, removeEventListener: noop, activeElement: null, body: {} };
const store = new Map();
const writes = [];
const QUOTA = 5 * 1024 * 1024; // characters, Chrome's limit for one site
globalThis.document = doc;
globalThis.window = {
  HTMLIFrameElement: class {}, document: doc, addEventListener: noop, removeEventListener: noop,
  localStorage: {
    get length() { return store.size; },
    key: (i) => [...store.keys()][i] ?? null,
    getItem: (k) => store.get(k) ?? null,
    removeItem: (k) => store.delete(k),
    setItem: (k, v) => {
      writes.push(v.length);
      if (v.length > QUOTA) throw new DOMException("full", "QuotaExceededError");
      store.set(k, v);
    },
  },
};
const container = {
  nodeType: 1, tagName: "DIV", nodeName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml",
  ownerDocument: doc, addEventListener: noop, removeEventListener: noop,
};
const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { useCachedJson, peekCache } = await import("../src/lib/cached-fetch.ts");

async function load(url, body) {
  const text = JSON.stringify(body);
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => text, json: async () => JSON.parse(text) });
  writes.length = 0;
  let data = null;
  function Page() {
    data = useCachedJson(url, 300, { reuseUnchanged: true }).data;
    return null;
  }
  const root = createRoot(container);
  root.render(React.createElement(Page));
  for (let i = 0; i < 100 && data?.data?.length !== body.data.length; i++) await new Promise((r) => setTimeout(r, 20));
  root.unmount();
  return data;
}

test("a small body is written to localStorage as before", async () => {
  await load("/api/x?a", { success: true, data: "small" });
  assert.equal(writes.length, 1);
  assert.equal(JSON.parse([...store.values()][0]).data.data, "small");
});

test("a body over the quota is kept in memory without a write, and the old saved copy goes", async () => {
  await load("/api/x?b", { success: true, data: "old" });
  assert.equal([...store.keys()].filter((k) => k.endsWith("/api/x?b")).length, 1);
  const big = { success: true, data: "x".repeat(QUOTA + 1) };
  assert.equal((await load("/api/x?b", big)).data.length, QUOTA + 1);
  assert.deepEqual(writes, [], "no attempt to store a body that cannot fit");
  assert.equal([...store.keys()].filter((k) => k.endsWith("/api/x?b")).length, 0, "the old copy must not come back after a reload");
  assert.equal(peekCache("/api/x?b").data.length, QUOTA + 1);
});
