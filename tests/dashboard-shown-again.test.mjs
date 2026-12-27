// a dashboard tab kept behind the others and shown again reads
// figures older than five minutes again, quietly. Real hook, real KeepAlive.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

globalThis.BroadcastChannel = undefined;
const noop = () => {};
const doc = { nodeType: 9, addEventListener: noop, removeEventListener: noop, activeElement: null, body: {} };
globalThis.document = doc;
globalThis.window = {
  HTMLIFrameElement: class {}, document: doc, addEventListener: noop, removeEventListener: noop,
  localStorage: { length: 0, getItem: () => null, setItem: noop, removeItem: noop, key: () => null },
};
const node = (tag) => ({
  nodeType: 1, tagName: tag.toUpperCase(), nodeName: tag.toUpperCase(), namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument: doc, style: {}, childNodes: [],
  addEventListener: noop, removeEventListener: noop, appendChild: noop, insertBefore: noop, removeChild: noop, setAttribute: noop, removeAttribute: noop,
});
doc.createElement = node;
const React = await import("react");
globalThis.React = React; // tsx compiles .tsx to React.createElement here
const { createRoot } = await import("react-dom/client");
const { useCachedJson, invalidateCachePrefix } = await import("../src/lib/cached-fetch.ts");
const { KeepAlive } = await import("../src/pages/dashboards/KeepAlive.tsx");
const { useShownAgainTick } = await import("../src/lib/shown-again.ts");
const h = React.createElement;

const realNow = Date.now;
let ahead = 0;
Date.now = () => realNow() + ahead;
const MIN = 60_000;
const until = async (ok, what) => {
  for (let i = 0; i < 500; i++) { if (ok()) return; await new Promise((r) => setTimeout(r, 10)); }
  assert.fail(what);
};
const settle = () => new Promise((r) => setTimeout(r, 60));

function rig(url) {
  const s = { calls: 0, answer: () => ({ status: 200, body: { success: true, v: s.calls } }), draws: [], ticks: [] };
  globalThis.fetch = async () => {
    s.calls++;
    const { status, body } = s.answer();
    const text = JSON.stringify(body);
    return { ok: status < 400, status, headers: new Headers(), text: async () => text, json: async () => body };
  };
  function Card() {
    const r = useCachedJson(url, 300);
    s.draws.push({ v: r.data?.v ?? null, loading: r.loading, error: r.error });
    const t = useShownAgainTick("k");
    s.ticks.push(t);
    return null;
  }
  const root = createRoot(node("div"));
  s.show = async (active) => { root.render(h(KeepAlive, { active }, h(Card))); await settle(); };
  s.last = () => s.draws.at(-1);
  s.end = () => { root.unmount(); ahead = 0; };
  return s;
}

test("younger than five minutes: shown at once, nothing is read", async () => {
  const s = rig("/api/test/young");
  await s.show(true);
  await until(() => s.last()?.v === 1, "first read");
  await s.show(false);
  ahead += 4 * MIN;
  await s.show(true);
  assert.equal(s.calls, 1);
  assert.equal(s.ticks.at(-1), 0);
  s.end();
});

test("older than five minutes: read again behind the old figures, no loading state", async () => {
  const s = rig("/api/test/old");
  await s.show(true);
  await until(() => s.last()?.v === 1, "first read");
  await s.show(false);
  ahead += 6 * MIN;
  await settle();
  assert.equal(s.calls, 1, "nothing is read while hidden");
  const from = s.draws.length;
  await s.show(true);
  await until(() => s.last().v === 2, "the new figures arrive");
  assert.equal(s.calls, 2, "one read");
  assert.ok(s.draws.slice(from).every((d) => d.v !== null && !d.loading), "the old figures stay until the new ones are here");
  assert.equal(s.ticks.at(-1), 1, "a read made in an effect is told too");
  s.end();
});

test("a quiet read that fails leaves the figures alone and is tried at the next show", async () => {
  const s = rig("/api/test/fails");
  await s.show(true);
  await until(() => s.last()?.v === 1, "first read");
  s.answer = () => ({ status: 500, body: { success: false, error: "down" } });
  await s.show(false);
  ahead += 6 * MIN;
  await s.show(true);
  await until(() => s.calls >= 2, "asked again");
  await settle();
  assert.deepEqual(s.last(), { v: 1, loading: false, error: null });
  const n = s.calls;
  s.answer = () => ({ status: 200, body: { success: true, v: 99 } });
  await s.show(false);
  await s.show(true);
  await until(() => s.last().v === 99, "the next show asks again");
  assert.ok(s.calls > n);
  s.end();
});

test("a clear that reaches a hidden tab is read when the tab is shown, not before", async () => {
  const s = rig("/api/test/cleared");
  await s.show(true);
  await until(() => s.last()?.v === 1, "first read");
  invalidateCachePrefix("/api/test/");
  await until(() => s.last().v === 2, "on screen: read at once");
  await s.show(false);
  invalidateCachePrefix("/api/test/");
  invalidateCachePrefix("/api/test/");
  await settle();
  assert.equal(s.calls, 2, "hidden: nothing is read");
  const from = s.draws.length;
  // The read fails: the old figures stay, and the next show asks again however young they are.
  s.answer = () => ({ status: 500, body: { success: false, error: "down" } });
  await s.show(true);
  await until(() => s.calls >= 3, "asked when shown");
  await settle();
  assert.deepEqual(s.last(), { v: 2, loading: false, error: null });
  s.answer = () => ({ status: 200, body: { success: true, v: 77 } });
  await s.show(false);
  await s.show(true);
  await until(() => s.last().v === 77, "the next show asks again");
  assert.ok(s.draws.slice(from).every((d) => d.v !== null && !d.loading), "never a loading state");
  s.end();
});

test("the phone Home keeps its views the way the desktop does", () => {
  const read = (p) => readFileSync(new URL(`../src/pages/${p}`, import.meta.url), "utf8");
  const home = read("m/screens/dashboard/HomeDashboard.tsx");
  assert.match(home, /const visited = useVisitedTabs<DashView>\(opened\);/);
  for (const v of ["sales", "operations", "people", "finance"]) {
    assert.ok(home.includes(`{shows("${v}") ? (\n        <KeepAlive active={opened === "${v}"}>`), v);
  }
  assert.match(home, /base\.view \|\| opsView \|\| peopleView \|\| onShared \? SUMMARY_FEED_URL : null/, "the months stay while Finance is on screen, or the way back shows a loading state");
  // Nothing of a kept view may act on the page while another is on screen.
  assert.match(read("m/screens/dashboard/FloorLivePhone.tsx"), /pastDay \|\| tabHidden \? null : REFRESH_MS/);
  assert.match(read("m/components/Sheet.tsx"), /const open = wanted && !tabHidden;/);
  assert.match(read("m/screens/finance/FinanceTabs.tsx"), /setFinStepper\(showStep && !hidden \?/);
  assert.match(home, /el\.offsetParent === null\) return false;/, "a tile does not scroll to a card that is hidden");
  // The tiles and the month list above the tabs follow the same five minutes.
  for (const f of [home, read("dashboards/dashboard-prototype.tsx")]) assert.match(f, /useSummaryRefresh\(view\);/);
});
