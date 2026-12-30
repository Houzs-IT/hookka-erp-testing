// The page frame shows at once: real title and labels, grey bars only where figures go, and a
// saved copy is shown with "Updating…" instead of a skeleton (owner 2026-12-25).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));

const React = await import("react");
globalThis.React = React; // tsx compiles these components with the classic JSX transform
const { renderToStaticMarkup } = await import("react-dom/server");
const { MemoryRouter } = await import("react-router-dom");
const { RouteLoading } = await import("../src/components/layout/route-loading.tsx");

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("while a page's code downloads its name is real text, not a grey bar", () => {
  const html = renderToStaticMarkup(
    React.createElement(MemoryRouter, { initialEntries: ["/sales"] }, React.createElement(RouteLoading)),
  );
  assert.match(html, /<h1[^>]*>[^<]*Sales[^<]*<\/h1>/);
  assert.match(html, /Loading…/);
});

test("each page component has its own boundary, so the loading frame shows on the click", () => {
  const src = read("src/dashboard-routes.tsx");
  assert.match(src, /<ErrorBoundary key=\{pageKey\(children\)\}>/);
  assert.doesNotMatch(src, /PageSkeleton/);
});

test("Purchase Orders draws its frame while loading, with dashes for the figures", () => {
  const src = read("src/pages/procurement/index.tsx");
  assert.doesNotMatch(src, /PageSkeleton/);
  assert.match(src, /figureOrDash\(loading, poTotalCount\)/);
});

test("Dashboard names its tiles while the figures load", () => {
  const src = read("src/pages/dashboard-b/index.tsx");
  assert.doesNotMatch(src, /SkeletonDashboard/);
  assert.match(src, /const KPI_NAMES = \["Sales", "Invoices", "Made, Not Yet Delivered", "Outstanding"\]/);
  assert.match(src, /KPI_NAMES\.map/);
});

test("the hint is on only while a saved copy is being re-read", async (t) => {
  const noop = () => {};
  const doc = { nodeType: 9, addEventListener: noop, removeEventListener: noop, activeElement: null, body: {} };
  const store = new Map();
  globalThis.BroadcastChannel = undefined;
  globalThis.document = doc;
  globalThis.window = {
    HTMLIFrameElement: class {}, document: doc, addEventListener: noop, removeEventListener: noop,
    localStorage: {
      get length() { return store.size; }, key: (i) => [...store.keys()][i] ?? null,
      getItem: (k) => store.get(k) ?? null, removeItem: (k) => store.delete(k), setItem: (k, v) => store.set(k, v),
    },
  };
  const container = {
    nodeType: 1, tagName: "DIV", nodeName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: doc, addEventListener: noop, removeEventListener: noop,
  };
  const { createRoot } = await import("react-dom/client");
  const { useCachedJson, isRevalidating, subscribeRevalidating } = await import("../src/lib/cached-fetch.ts");
  const seen = [];
  subscribeRevalidating(() => seen.push(isRevalidating()));
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => '{"success":true,"data":[1]}' });
  async function visit() {
    let done = false;
    function Page() {
      const r = useCachedJson("/api/x?hint");
      done = r.data !== null && !r.isFetching();
      return null;
    }
    const root = createRoot(container);
    root.render(React.createElement(Page));
    for (let i = 0; i < 100 && !(done && !isRevalidating()); i++) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 30));
    root.unmount();
  }
  await visit();
  assert.deepEqual(seen, [], "a first visit has nothing saved, so no hint");
  // Within the same second the answer is still fresh and nothing is asked.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 2_000 });
  await visit();
  assert.deepEqual(seen, [true, false]);
});
