// BUG-2026-12-25-960: a tab tapped while the search box was still waiting to save itself was undone.
// Runs the real hook under the real React and react-router on a bare-bones window (no DOM library here).
import test from "node:test";
import assert from "node:assert/strict";

const noop = () => {};
const loc = new URL("https://erp.test/m/delivery");
const go = (state, _t, url) => { win.history.state = state; if (url) loc.href = new URL(url, loc).href; };
const doc = { nodeType: 9, addEventListener: noop, removeEventListener: noop, activeElement: null };
const win = {
  document: doc, location: loc, addEventListener: noop, removeEventListener: noop,
  history: { state: null, replaceState: go, pushState: go }, setTimeout, clearTimeout,
  HTMLIFrameElement: class {},
};
doc.defaultView = win;
doc.documentElement = { nodeType: 1, namespaceURI: "http://www.w3.org/1999/xhtml" };
Object.assign(globalThis, { window: win, document: doc });

const { createElement: h, lazy, Suspense, useEffect } = await import("react");
const { createRoot } = await import("react-dom/client");
const { createBrowserRouter, RouterProvider, useNavigate, useSearchParams } = await import("react-router-dom");
const { useUrlViewState } = await import("../src/pages/m/lib/use-url-view-state.ts");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Mount a screen at `search`; it holds a search box, a chip and a tab that lives in the URL. */
async function screen(t, search) {
  loc.href = `https://erp.test/m/delivery${search}`;
  const ui = {};
  function Screen() {
    const [params, setParams] = useSearchParams();
    [ui.q, ui.setQ] = useUrlViewState("q", "", 40);
    [ui.chip, ui.setChip] = useUrlViewState("chip", "all", 40);
    ui.tab = params.get("tab");
    ui.go = useNavigate();
    ui.tapTab = (tab) => setParams((prev) => { const p = new URLSearchParams(prev); p.set("tab", tab); return p; }, { replace: true });
    useEffect(() => { ui.open = true; }, []);
    return null;
  }
  const root = createRoot({ nodeType: 1, nodeName: "DIV", tagName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument: doc, addEventListener: noop, removeEventListener: noop, textContent: "" });
  const Detail = lazy(() => new Promise(noop)); // still downloading, so the list stays mounted behind it
  const router = createBrowserRouter([
    { path: "/m/delivery", element: h(Screen) },
    { path: "/m/delivery/:id", element: h(Detail) },
  ], { window: win });
  root.render(h(Suspense, { fallback: null }, h(RouterProvider, { router })));
  t.after(() => { root.unmount(); router.dispose(); });
  while (!ui.open) await wait(1);
  return ui;
}

test("a tab tapped as the screen opens stays open", async (t) => {
  const ui = await screen(t, "");
  ui.tapTab("pending_delivery");
  await wait(120);
  assert.equal(ui.tab, "pending_delivery");
  assert.equal(loc.search, "?tab=pending_delivery");
});

test("typing a search and then tapping a tab keeps both", async (t) => {
  const ui = await screen(t, "");
  await wait(80);
  ui.setQ("sofa");
  await wait(10);
  ui.tapTab("pending_delivery");
  await wait(120);
  assert.equal(loc.search, "?tab=pending_delivery&q=sofa");
});

test("a search and a chip changed together are both saved, and clearing drops the param", async (t) => {
  const ui = await screen(t, "?tab=planning");
  await wait(80);
  ui.setQ("sofa");
  ui.setChip("late");
  await wait(120);
  assert.equal(loc.search, "?tab=planning&q=sofa&chip=late");
  ui.setQ("");
  await wait(120);
  assert.equal(loc.search, "?tab=planning&chip=late");
});

test("a card tapped right after typing a search still opens", async (t) => {
  const ui = await screen(t, "");
  await wait(80);
  ui.setQ("sofa");
  await wait(10);
  ui.go("/m/delivery/do1");
  await wait(120);
  assert.equal(loc.pathname + loc.search, "/m/delivery/do1");
});

test("the search is not put on the next page's address when the screen draws it late", async (t) => {
  const ui = await screen(t, "");
  await wait(80);
  ui.setQ("sofa");
  ui.go("/m/delivery/do1"); // before React has drawn the search
  await wait(120);
  assert.equal(loc.pathname + loc.search, "/m/delivery/do1");
});
