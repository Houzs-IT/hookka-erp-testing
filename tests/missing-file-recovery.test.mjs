// What happens when a page file does not arrive (src/lib/missing-file.ts): no
// signal deletes and reloads nothing, a file the site still has costs one plain
// reload, a "not found" is asked again before the saved shell is removed, and
// nothing reloads during a save or in the middle of a scan.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));

const O = "https://erp.test";
const NAME = "Failed to fetch dynamically imported module: " + O + "/assets/camera-reader-AbCd1_-9.js";
const realSetTimeout = globalThis.setTimeout;

let page; // what this test's browser and site do
const set = (k, value) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
const reply = (status, type, body = "") => new Response(body, { status, headers: { "content-type": type } });

set("window", { location: { pathname: "/worker/scan", reload: () => page.did.push("reload") } });
set("location", { origin: O });
set("navigator", { get onLine() { return page.onLine; }, serviceWorker: { getRegistrations: async () => [{ unregister: async () => page.did.push("unregister") }] } });
set("caches", { keys: async () => ["hookka-shell-1"], delete: async (k) => page.did.push(`delete ${k}`) });
set("sessionStorage", { getItem: (k) => page.store[k] ?? null, setItem: (k, v) => { page.store[k] = String(v); }, removeItem: (k) => { delete page.store[k]; } });
set("localStorage", { getItem: () => null, setItem() {}, removeItem() {} });
set("document", { querySelector: () => ({ src: `${O}/assets/index-old1234.js` }), querySelectorAll: () => [] });
set("setTimeout", (f, ms, ...a) => {
  if (ms === 8000) return realSetTimeout(f, ms, ...a).unref(); // refetchMissingFiles' own limit
  page.waits.push(ms);
  page.onWait?.();
  return realSetTimeout(f, 0, ...a);
});
set("fetch", async (url, init) => {
  if (url === "/api/fe-rum/event") {
    if (!page.net) throw new TypeError("Failed to fetch");
    const [e] = JSON.parse(init.body).events;
    page.sent.push(e);
    return reply(200, "application/json");
  }
  if (!page.net) throw new TypeError("Failed to fetch");
  if (url.startsWith("/?v=")) return reply(200, "text/html", `<script src="/assets/${page.serving}"></script>`);
  page.asked.push([url, init?.cache]);
  if (url.includes("/index-")) return reply(200, "application/javascript");
  return page.file.length > 1 ? page.file.shift()() : page.file[0]();
});

const there = () => reply(200, "application/javascript");
const gone = () => reply(404, "text/html", "<!doctype html>");
const open = (o = {}) => (page = { onLine: true, net: true, serving: "index-old1234.js", file: [there], store: {}, did: [], waits: [], asked: [], sent: [], ...o });

open();
const m = await import("../src/lib/missing-file.ts");
const { sendKeptReport } = await import("../src/lib/fe-rum.ts");
const { holdReload, loadAhead } = await import("../src/lib/reload-hold.ts");
const { saveStarted, saveEnded } = await import("../src/lib/saves-in-flight.ts");
console.warn = () => {};

const purged = () => page.did.includes("unregister") || page.did.some((d) => d.startsWith("delete"));

for (const [what, o] of [["the phone says it is offline", { onLine: false, net: false }], ["the site does not answer", { net: false }]]) {
  test(`${what}: nothing is deleted or reloaded, no attempt is used, and the report is sent later`, async () => {
    open(o);
    await m.recoverMissingFile(new TypeError(NAME));
    assert.deepEqual(page.did, []);
    assert.equal(m.recovery(), "offline");
    assert.equal(page.store[m.ATTEMPTS_KEY], undefined);
    page.net = true;
    await sendKeptReport();
    assert.deepEqual(page.sent.map((e) => e.msg), ["A page file did not come, weak signal: camera-reader.js"]);
    assert.match(page.sent[0].stack, /^\/assets\/camera-reader-AbCd1_-9\.js answer=none online=(true|false) minutes=\d+ build=index-old1234\.js$/);
    await sendKeptReport();
    assert.equal(page.sent.length, 1, "once");
  });
}

test("a file the site still has: one plain reload, the saved shell stays", async () => {
  open();
  await m.recoverMissingFile(new TypeError(NAME));
  assert.deepEqual(page.did, ["reload"]);
  assert.deepEqual(page.asked[0], ["/assets/camera-reader-AbCd1_-9.js", "reload"]);
  assert.deepEqual(page.sent.map((e) => e.msg), [
    "A page file is missing: camera-reader.js",
    "A page file is missing, reload 1: camera-reader.js (there when asked again)",
  ]);
});

test("'not found' in the minute of a release: asked again, then a plain reload", async () => {
  open({ file: [gone, gone, gone, there] });
  await m.recoverMissingFile(new TypeError(NAME));
  assert.deepEqual(page.waits, [3000, 7000, 15000]);
  assert.deepEqual(page.did, ["reload"]);
  assert.match(page.sent.at(-1).msg, /\(came after a wait\)$/);
});

test("still 'not found' after 60 to 90 s: then the saved shell goes and the page reloads", async () => {
  open({ file: [gone] });
  await m.recoverMissingFile(new TypeError(NAME));
  const waited = page.waits.reduce((a, b) => a + b, 0);
  assert.ok(waited >= 60_000 && waited <= 90_000, `waited ${waited}`);
  assert.deepEqual(page.did, ["unregister", "delete hookka-shell-1", "reload"]);
  assert.equal(page.sent.at(-1).msg, "A page file is missing, reload 1: camera-reader.js (gone, 404)");
});

test("'not found' while a newer release is already complete: no waiting", async () => {
  open({ file: [gone], serving: "index-new5678.js" });
  await m.recoverMissingFile(new TypeError(NAME));
  assert.deepEqual(page.waits, []);
  assert.ok(purged() && page.did.includes("reload"));
});

test("the signal drops during the waits: nothing is deleted", async () => {
  open({ file: [gone] });
  page.onWait = () => { page.net = false; };
  await m.recoverMissingFile(new TypeError(NAME));
  assert.deepEqual(page.did, []);
  assert.equal(m.recovery(), "offline");
});

test("iPhone names no file: the report says so, and a plain reload", async () => {
  open();
  await m.recoverMissingFile(new TypeError("Importing a module script failed."));
  assert.deepEqual(page.did, ["reload"]);
  assert.equal(page.sent.at(-1).msg, "A page file is missing, reload 1: name unknown (cause unknown)");
});

for (const [what, hold] of [
  ["a save is on its way", () => { saveStarted(); return saveEnded; }],
  ["a scan is open", holdReload],
]) {
  test(`${what}: the reload waits for it`, async () => {
    open();
    const release = hold();
    let looks = 0;
    page.onWait = () => { assert.deepEqual(page.did, []); if (++looks === 3) release(); };
    await m.recoverMissingFile(new TypeError(NAME));
    assert.equal(looks, 3);
    assert.deepEqual(page.did, ["reload"]);
  });
}

test("a load made ahead of time never reloads; it is only reported", async () => {
  open({ file: [gone] });
  await loadAhead(async () => m.onPreloadError(new TypeError(NAME)));
  await new Promise((r) => realSetTimeout(r, 10));
  assert.deepEqual(page.did, []);
  assert.deepEqual(page.asked, []);
  assert.deepEqual(page.sent.map((e) => e.msg), ["A page file did not load ahead of time: camera-reader.js"]);
});

test("one look at a time, and after three reloads only Try Again goes on", async () => {
  open();
  await Promise.all([m.recoverMissingFile(new TypeError(NAME)), m.recoverMissingFile(new TypeError(NAME))]);
  assert.deepEqual(page.did, ["reload"]);
  page.store[m.ATTEMPTS_KEY] = "3";
  await m.recoverMissingFile(new TypeError(NAME));
  assert.equal(m.recovery(), "failed");
  assert.deepEqual(page.did, ["reload"]);
  await m.recoverMissingFile(new TypeError(NAME), true);
  assert.deepEqual(page.did, ["reload", "reload"]);
});

test("the screens use it: calm words first, Try Again reloads, the signal coming back looks again", () => {
  const boundary = readFileSync("src/components/ui/error-boundary.tsx", "utf8");
  assert.match(boundary, /Updating, one moment/);
  assert.match(boundary, /recoverMissingFile\(error, true\)/);
  assert.match(boundary, /addEventListener\("online", look\)/);
  assert.doesNotMatch(boundary, /location\.(reload|replace)|purgeServiceWorkerAndCaches/);
  const main = readFileSync("src/main.tsx", "utf8");
  assert.doesNotMatch(main, /\.preventDefault\(|location\.reload/);
  assert.match(readFileSync("src/pages/worker/scan.tsx", "utf8"), /inTheMiddle \? holdReload\(\)/);
});
