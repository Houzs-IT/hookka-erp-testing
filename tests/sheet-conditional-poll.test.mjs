// The production sheet polls every 8 s. It now says which body it holds
// (?ifVersion=) and an unchanged list answers {unchanged:true} with no rows.
// That answer must never reach the screen as an empty sheet.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

globalThis.__BUILD_ID__ = "test-build";
globalThis.BroadcastChannel = undefined;
const noop = () => {};
const doc = { nodeType: 9, addEventListener: noop, removeEventListener: noop, activeElement: null, body: {} };
globalThis.document = doc;
globalThis.window = {
  HTMLIFrameElement: class {}, document: doc, addEventListener: noop, removeEventListener: noop,
  localStorage: { length: 0, key: () => null, getItem: () => null, setItem: noop, removeItem: noop },
};
const container = {
  nodeType: 1, tagName: "DIV", nodeName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml",
  ownerDocument: doc, addEventListener: noop, removeEventListener: noop,
};
const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { useCachedJson } = await import("../src/lib/cached-fetch.ts");
const { poListBodyHash, poListBodyResponse } = await import("../src/api/routes/production-orders/_helpers.ts");

// The "server": the real response helper over whatever the list holds now.
let list = JSON.stringify({ success: true, data: [{ id: "po-1" }], total: 1 });
const asked = [];
const replies = [];
globalThis.fetch = async (url) => {
  asked.push(url);
  const ifVersion = new URL(url, "http://x").searchParams.get("ifVersion") ?? undefined;
  const res = poListBodyResponse(undefined, list, await poListBodyHash(list), "HIT", ifVersion);
  replies.push(await res.clone().text());
  return res;
};

const until = async (ok) => {
  for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 20));
};

test("an unchanged poll keeps the rows; a changed list comes back whole", async () => {
  const url = "/api/production-orders?fields=minimal&dept=FAB_CUT";
  let hook;
  function Page() {
    hook = useCachedJson(url, 300, { reuseUnchanged: true });
    return null;
  }
  const root = createRoot(container);
  root.render(React.createElement(Page));
  await until(() => hook?.data);
  const first = hook.data;
  assert.equal(asked[0], url, "nothing held yet: no ifVersion");
  assert.equal(first.data.length, 1);

  const poll = async () => {
    const n = replies.length;
    hook.refresh();
    await until(() => replies.length > n && !hook.isFetching());
    await new Promise((r) => setTimeout(r, 50));
  };

  await poll();
  assert.match(asked[1], /&ifVersion=[0-9a-f]{40}$/);
  assert.equal(JSON.parse(replies[1]).unchanged, true);
  assert.equal(JSON.parse(replies[1]).data, undefined, "the short reply carries no rows");
  assert.equal(hook.data, first, "same object: the rows are left exactly as they were");

  list = JSON.stringify({ success: true, data: [{ id: "po-1" }, { id: "po-2" }], total: 2 });
  await poll();
  assert.equal(replies[2], list, "a version miss returns the full body");
  assert.equal(hook.data.data.length, 2);

  await poll();
  assert.equal(JSON.parse(replies[3]).unchanged, true, "the new version is the one held now");
  assert.equal(hook.data.data.length, 2);
  root.unmount();
});

test("no hash (scoped user, old cache entry) never answers unchanged", async () => {
  const res = poListBodyResponse(undefined, list, undefined, "HIT", "anything");
  assert.equal(await res.text(), list);
});

test("ifVersion is kept out of every cache key of the route", () => {
  const src = readFileSync("src/api/routes/production-orders.ts", "utf8");
  assert.match(src, /keyUrl\.searchParams\.delete\("ifVersion"\)/);
  assert.match(src, /buildPoListBodyKey\(orgId, keyUrl\)/);
  assert.match(src, /buildPoListCacheKey\(orgId, version, keyUrl\)/);
  assert.match(src, /keyUrl\.searchParams\.toString\(\)/);
});

test("the badge polls start in their own slots, then run every minute", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  Object.assign(window, { setTimeout, setInterval, clearTimeout, clearInterval });
  const { BADGE_OFFSET_MS, everyMinute } = await import("../src/lib/badge-schedule.ts");
  const offsets = Object.values(BADGE_OFFSET_MS);
  assert.equal(new Set(offsets).size, offsets.length);
  let runs = 0;
  const stop = everyMinute(12_000, () => runs++);
  t.mock.timers.tick(12_000);
  t.mock.timers.tick(59_999);
  assert.equal(runs, 0);
  t.mock.timers.tick(1);
  assert.equal(runs, 1);
  t.mock.timers.tick(60_000);
  assert.equal(runs, 2);
  stop();
  t.mock.timers.tick(120_000);
  assert.equal(runs, 2);
});

test("the health page does not show the sheet poll size or count as a time", () => {
  const page = readFileSync("src/pages/admin/health.tsx", "utf8");
  assert.match(page, /sheet_poll_kb: "KB",\s*sheet_poll_unchanged: "",/);
  assert.match(page, /\{r\.p50\}\{unit\}/);
  assert.match(page, /unit !== "ms" \? 'text-\[#5A5550\]'[^`]*`\}>\{r\.p95\}\{unit\}/);
  assert.match(page, /sheet_poll_kb: "Size of one full production sheet reply \(KB\)"/);
});
