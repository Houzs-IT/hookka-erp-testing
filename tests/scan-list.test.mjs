// The phone's side of "Scan many": nothing scanned is lost, a resend with no
// answer says so, and the list is still there after the app is closed.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { createScanList } from "../src/pages/worker/scan-list.ts";
import { retryingLoad } from "../src/pages/worker/scan-hits.ts";

const memory = () => {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) };
};
const line = (key) => ({ key, poId: `po-${key}`, label: key, route: "scan-complete", body: {} });
const answer = (init, ok = true) => {
  const data = JSON.parse(init.body).stickers.map((s) => ({ key: s.key, ok }));
  return { json: async () => ({ success: true, data }) };
};
const down = async () => {
  throw new TypeError("Failed to fetch");
};
const keys = (list) => list.lines().map((x) => [x.key, x.answer?.ok ?? null]);

test("a line added while the list is being sent stays in the list", async () => {
  const list = createScanList(memory(), "w1");
  list.add(line("a"));
  await list.complete(async (_url, init) => {
    list.add(line("b"));
    return answer(init);
  });
  assert.deepEqual(keys(list), [["a", true], ["b", null]]);
});

test("Complete tapped again with the line down reports no answer and drops the old refusal", async () => {
  const list = createScanList(memory(), "w1");
  list.add(line("a"));
  await list.complete(async (_url, init) => answer(init, false));
  assert.deepEqual(keys(list), [["a", false]]);
  const out = await list.complete(down);
  assert.equal(out.notSent, true);
  assert.deepEqual(keys(list), [["a", null]]);
});

test("a refused line gives its place to the row's other sticker; an open or saved one does not", async () => {
  const list = createScanList(memory(), "w1");
  const sticker = (label) => ({ ...line("row"), label });
  list.add(sticker("piece 1"));
  assert.equal(list.has("row"), true, "waiting for Complete");
  await list.complete(async (_url, init) => answer(init, false));
  assert.equal(list.has("row"), false, "refused: the other sticker may come");
  list.add(sticker("piece 2"));
  assert.deepEqual(list.lines().map((x) => [x.label, x.answer]), [["piece 2", undefined]]);
  await list.complete(async (_url, init) => answer(init));
  assert.equal(list.has("row"), true, "saved");
  assert.equal(list.has("another row"), false);
});

test("the list comes back after the app is closed; only completed lines are resent", async () => {
  const store = memory();
  const first = createScanList(store, "w1");
  first.add(line("a"));
  await first.complete(down);
  first.add(line("b"));
  first.keep("sticker-x");
  const again = createScanList(store, "w1");
  assert.deepEqual(keys(again), [["a", null], ["b", null]]);
  assert.deepEqual(again.waiting().map((w) => w.raw), ["sticker-x"]);
  assert.deepEqual(createScanList(store, "w2").lines(), []);
  const sent = [];
  await again.resend(async (_url, init) => {
    sent.push(...JSON.parse(init.body).stickers.map((s) => s.key));
    return answer(init);
  });
  assert.deepEqual(sent, ["a"]);
  assert.deepEqual(keys(createScanList(store, "w1")), [["b", null]]);
});

test("a failed jsQR download is tried again after a pause, one at a time", async () => {
  let now = 0;
  let calls = 0;
  const load = retryingLoad(async () => {
    if (++calls === 1) throw new Error("weak WiFi");
  }, 1000, () => now);
  await Promise.all([load(), load()]);
  assert.equal(calls, 1);
  await load();
  assert.equal(calls, 1, "pause");
  now = 1000;
  await load();
  await load();
  assert.equal(calls, 2);
});

test("the precache cap holds the HTML's assets and the worker's", async () => {
  const names = (p, n) => Array.from({ length: n }, (_, i) => `/assets/${p}${i}.js`);
  const html = names("h", 60).map((u) => `<script src="${u}"></script>`).join("");
  const added = [];
  const cache = { add: async (u) => added.push(u), keys: async () => [] };
  const on = {};
  let done;
  vm.runInNewContext(readFileSync("public/sw.js", "utf8"), {
    self: { location: { href: "http://x/sw.js" }, addEventListener: (k, f) => (on[k] = f) },
    caches: { open: async () => cache },
    fetch: async (u) => ({ ok: true, text: async () => html, json: async () => (u === "/worker-assets.json" ? names("w", 40) : u === "/m-assets.json" ? names("m", 400) : []) }),
    URL,
    setTimeout: () => 0,
  });
  on.message({ data: "PRECACHE_ASSETS", waitUntil: (p) => (done = p) });
  await done;
  assert.equal(added.length, 100, "not on /m: the office phone's list is left alone");
  assert.ok(!added.some((u) => u.startsWith("/assets/m")));

  const mobile = [];
  const m = {};
  vm.runInNewContext(readFileSync("public/sw.js", "utf8"), {
    self: { location: { href: "http://x/sw.js" }, addEventListener: (k, f) => (m[k] = f) },
    caches: { open: async () => ({ add: async (u) => mobile.push(u), keys: async () => [] }) },
    fetch: async (u) => ({ ok: true, text: async () => html, json: async () => names(u === "/m-assets.json" ? "m" : "w", u === "/m-assets.json" ? 400 : 40) }),
    URL,
    setTimeout: () => 0,
  });
  m.message({ data: "PRECACHE_ASSETS", source: { url: "http://x/m/sales" }, waitUntil: (p) => (done = p) });
  await done;
  assert.equal(mobile.length, 250);
  assert.ok(mobile.includes("/assets/m0.js") && mobile.includes("/assets/w39.js"));
});

test("a read sticker buzzes before any request, and jsQR is asked for again", () => {
  const scan = readFileSync("src/pages/worker/scan.tsx", "utf8");
  const onHit = scan.slice(scan.indexOf("const onHit = "), scan.indexOf("const considerHit = "));
  assert.ok(onHit.indexOf("scanFeedback()") > 0 && onHit.indexOf("scanFeedback()") < onHit.indexOf("deliverHit("));
  assert.match(scan, /if \(!jsqr\.read\) void loadJsQR\(\);/);
});
