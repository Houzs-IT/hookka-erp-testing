// A busy server is asked again gently. With every database connection taken,
// each open screen used to ask three times within a second, which kept them
// taken. Now: a read somebody waits for is retried after 0.6-1.2 s and again
// after 2.5-4 s (or when the server says so), and a read that a timer makes is
// not retried at all. Real hook, real api-client, faked clock.
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

globalThis.BroadcastChannel = undefined;
const noop = () => {};
const doc = { nodeType: 9, hidden: false, cookie: "", activeElement: null, body: {}, addEventListener: noop, removeEventListener: noop };
globalThis.document = doc;
let answer;
const asked = [];
globalThis.window = {
  HTMLIFrameElement: class {}, document: doc, addEventListener: noop, removeEventListener: noop, dispatchEvent: noop,
  location: { origin: "https://erp.example", href: "https://erp.example/x", pathname: "/x", search: "" },
  fetch: (url, init) => { asked.push(Date.now()); return answer(url, init); },
  localStorage: { length: 0, getItem: () => null, setItem: noop, removeItem: noop, key: () => null },
};
const container = {
  nodeType: 1, tagName: "DIV", nodeName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml",
  ownerDocument: doc, addEventListener: noop, removeEventListener: noop,
};

const React = await import("react");
const { createRoot } = await import("react-dom/client");
await import("../src/lib/api-client.ts");
globalThis.fetch = (...a) => window.fetch(...a);
const { cachedFetchJson, invalidateCachePrefix, retryWaitMs, useCachedJson } = await import("../src/lib/cached-fetch.ts");
const { clearLoadFailures, hasLoadFailures } = await import("../src/lib/load-failures.ts");

const reply = (status, body = {}, headers = {}) => async () => new Response(JSON.stringify(body), { status, headers });
const good = (v) => reply(200, { success: true, v });
const busy = reply(503, { success: false });
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)); };
/** In steps of 100 ms, so that answers and effects land in between. */
const wait = async (ms) => { for (let t = 0; t < ms; t += 100) { mock.timers.tick(100); await settle(); } };

let n = 0;
async function rig(run) {
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.UTC(2026, 11, 27, 1) });
  asked.length = 0;
  clearLoadFailures();
  const url = `/api/gentle/${++n}`;
  const page = {};
  let root;
  const open = async () => {
    root = createRoot(container);
    root.render(React.createElement(function Page() { Object.assign(page, useCachedJson(url)); return null; }));
    await settle();
  };
  try {
    await run({ url, page, open, close: () => root.unmount() });
  } finally {
    root?.unmount();
    await settle();
    mock.timers.reset();
  }
}

function withRandom(value, fn) {
  const real = Math.random;
  Math.random = () => value;
  try { return fn(); } finally { Math.random = real; }
}
const ALMOST_ONE = 1 - 1e-9;

test("the waits: 0.6-1.2 s, then 2.5-4 s, spread at random", () => {
  assert.equal(withRandom(0, () => retryWaitMs(1, null)), 600);
  assert.equal(Math.round(withRandom(ALMOST_ONE, () => retryWaitMs(1, null))), 1_200);
  assert.equal(withRandom(0, () => retryWaitMs(2, undefined)), 2_500);
  assert.equal(Math.round(withRandom(ALMOST_ONE, () => retryWaitMs(2, ""))), 4_000);
  assert.ok(new Set(Array.from({ length: 50 }, () => retryWaitMs(1, null))).size > 40);
});

test("Retry-After in seconds or as a date is waited for, 15 s at most, and never all at once", () => {
  mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 11, 27, 1) });
  try {
    const inSeconds = (s) => new Date(Date.now() + s * 1_000).toUTCString();
    for (const said of ["5", inSeconds(5)]) {
      assert.equal(withRandom(0, () => retryWaitMs(1, said)), 5_000, said);
      assert.equal(Math.round(withRandom(ALMOST_ONE, () => retryWaitMs(1, said))), 5_600, said);
    }
    for (const said of ["15", "120", inSeconds(3_600)]) {
      assert.equal(withRandom(0, () => retryWaitMs(1, said)), 15_000, said);
      assert.equal(Math.round(withRandom(ALMOST_ONE, () => retryWaitMs(1, said))), 15_600, said);
    }
    // Nothing to go by, or sooner than our own wait: our own.
    for (const said of ["0", "soon", "-3", inSeconds(-60)]) {
      assert.equal(withRandom(0, () => retryWaitMs(2, said)), 2_500, said);
    }
  } finally {
    mock.timers.reset();
  }
});

test("a page that opens on a busy server: asked again after the two waits, then an error", () => rig(async ({ page, open }) => {
  answer = busy;
  await open();
  await wait(500);
  assert.equal(asked.length, 1, "not within half a second");
  await wait(900);
  assert.equal(asked.length, 2);
  await wait(1_600);
  assert.equal(asked.length, 2);
  assert.equal(hasLoadFailures(), false, "still trying: no line at the top of the page yet");
  assert.equal(page.loading, true);
  await wait(2_600);
  assert.equal(asked.length, 3);
  assert.equal(page.failure?.status, 503);
  assert.equal(hasLoadFailures(), true);
  await wait(20_000);
  assert.equal(asked.length, 3, "then it stops");
}));

test("the server's Retry-After is what the page waits", () => rig(async ({ page, open }) => {
  answer = reply(503, {}, { "Retry-After": "7" });
  await open();
  await wait(6_900);
  assert.equal(asked.length, 1);
  answer = good(1);
  await wait(900);
  assert.equal(asked.length, 2);
  assert.equal(page.data.v, 1);
}));

test("leaving the page during a wait ends it at once", () => rig(async ({ open, close }) => {
  answer = busy;
  await open();
  close();
  await wait(20_000);
  assert.equal(asked.length, 1);
}));

test("a timer's read is asked once, and a miss leaves the page as it was", () => rig(async ({ page, open }) => {
  answer = good(1);
  await open();
  answer = busy;
  page.poll();
  await wait(20_000);
  assert.equal(asked.length, 2, "one question, no retry");
  assert.equal(page.data.v, 1);
  assert.equal(page.error, null);
  assert.equal(page.failure, null);
  assert.equal(page.loading, false);
  assert.ok(page.failedAt() > 0);
  assert.equal(hasLoadFailures(), false, "one missed tick is not worth a line");
  page.poll();
  await settle();
  assert.equal(hasLoadFailures(), true, "two in a row are");
  assert.equal(page.data.v, 1);
  answer = good(2);
  await wait(100); // the answer must be younger than the miss
  page.poll();
  await settle();
  assert.equal(page.data.v, 2);
  assert.equal(page.failedAt(), 0);
  assert.equal(asked.length, 4);
}));

test("a page that never got its figures keeps its error and is asked once a tick", () => rig(async ({ page, open }) => {
  answer = busy;
  await open();
  await wait(6_000);
  assert.equal(asked.length, 3);
  page.poll();
  await wait(6_000);
  assert.equal(asked.length, 4);
  assert.equal(page.failure?.status, 503);
  answer = good(1);
  page.poll();
  await settle();
  assert.equal(page.data.v, 1);
  assert.equal(page.failure, null);
}));

test("a tick while somebody's own read waits for its retry does not take the retry away", () => rig(async ({ url, page, open }) => {
  answer = busy;
  await open();
  page.poll();
  await settle();
  assert.equal(asked.length, 1, "the running read is left alone");
  invalidateCachePrefix(url, { byTimer: true }); // a clock that clears the lists does cut it off
  await settle();
  assert.equal(asked.length, 2);
  answer = good(1);
  await wait(1_300);
  assert.equal(asked.length, 3, "and the new one is retried");
  assert.equal(page.data.v, 1);
}));

test("a person's Refresh, or a save's clearing, is retried; in the same moment as a tick too", () => rig(async ({ url, page, open }) => {
  for (const act of [(p) => p.refresh(), () => invalidateCachePrefix(url), (p) => { p.poll(); p.refresh(); }]) {
    answer = good(1);
    if (asked.length === 0) await open();
    answer = busy;
    const before = asked.length;
    act(page);
    await settle();
    answer = good(2);
    await wait(1_300);
    assert.equal(asked.length, before + 2);
    assert.equal(page.data.v, 2);
  }
}));

test("clearing the lists by a timer is a timer's read", () => rig(async ({ url, page, open }) => {
  answer = good(1);
  await open();
  answer = busy;
  invalidateCachePrefix(url, { byTimer: true });
  await wait(6_000);
  assert.equal(asked.length, 2);
  assert.equal(page.data.v, 1);
  assert.equal(page.failure, null);
}));

test("somebody who joins a timer's running read gets the retries", () => rig(async ({ url, page, open }) => {
  answer = good(1);
  await open();
  let release;
  answer = () => new Promise((r) => { release = () => r(new Response("{}", { status: 503 })); });
  page.poll();
  await settle();
  const joined = cachedFetchJson(url);
  answer = good(2);
  release();
  await wait(1_300);
  assert.equal((await joined).v, 2);
  assert.equal(asked.length, 3);
}));

test("every timer that reads through the shared cache is a poll", () => {
  const read = (p) => readFileSync(new URL(`../src/pages/${p}`, import.meta.url), "utf8");
  const sheet = read("production/index.tsx");
  const timers = sheet.slice(sheet.indexOf("const POLL_INTERVAL_MS = 8_000;"), sheet.indexOf("[pollOrders, ordersFetching, fullHistory]);\n\n  // Sync cached".replaceAll("\n", sheet.includes("\r\n") ? "\r\n" : "\n")));
  assert.ok(timers.length > 500);
  assert.equal(timers.match(/pollOrders\(\);/g)?.length, 2, "the 8 s tick and coming back to the window");
  assert.doesNotMatch(timers, /fetchOrders\(\)/);
  assert.match(read("production/use-overdue-counts.ts"), /if \(Date\.now\(\) >= dueAt\.current\) poll\(\);/);
  assert.match(read("dashboards/dashboard-prototype.tsx"), /invalidateCachePrefix\("\/api\/dashboard\/", \{ byTimer: true \}\);\s+poll\(\);/);
  for (const f of ["dashboards/FloorLiveView.tsx", "m/screens/dashboard/FloorLivePhone.tsx"]) {
    assert.match(read(f), /useInterval\(\(\) => \{ poll\(\); completed\.poll\(\); \}/);
  }
});
