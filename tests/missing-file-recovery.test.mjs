// What happens when a page file does not arrive (src/lib/missing-file.ts). The files the
// site has are a small build of its own here: pay needs shared, and has nothing to do with me.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register("./tests/_alias-loader.mjs", pathToFileURL("./"));

const O = "https://erp.test";
const PAY = "/assets/pay-AbCd1_-9.js";
const SHARED = "/assets/shared-Zz_-1234.js";
const failed = (file) => new TypeError(`Failed to fetch dynamically imported module: ${O}${file}`);
const nameless = new TypeError("Importing a module script failed."); // iPhone Safari

let page; // what this test's browser and site do
const set = (k, value) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
const file = (text = "") => new Response(text, { headers: { "content-type": "application/javascript" } });
const gone = () => new Response("<!doctype html>", { status: 404, headers: { "content-type": "text/html" } });
const dropped = () => { throw new TypeError("Failed to fetch"); };
const cut = () =>
  new Response(new ReadableStream({ start: (c) => { c.enqueue(new Uint8Array(8)); setTimeout(() => c.error(new TypeError("network error")), 5); } }), {
    headers: { "content-type": "application/javascript" },
  });

set("window", { location: { pathname: "/worker/pay", reload: () => page.did.push("reload") }, addEventListener() {} });
set("location", { origin: O, pathname: "/worker/pay" });
set("navigator", { get onLine() { return page.onLine; }, serviceWorker: { controller: undefined, getRegistrations: async () => [{ unregister: async () => page.did.push("unregister") }] } });
set("caches", { keys: async () => ["hookka-assets"], delete: async (k) => page.did.push(`delete ${k}`) });
set("sessionStorage", { getItem: (k) => (page.blocked ? dropped() : (page.store[k] ?? null)), setItem: (k, v) => { page.store[k] = v; }, removeItem() {} });
set("localStorage", { getItem: () => null, setItem() {}, removeItem() {} });
set("document", { querySelector: () => ({ src: `${O}/assets/index-old12345.js` }) });
performance.getEntriesByType = () => page.timing;
set("fetch", async (url, init) => {
  if (url === "/api/fe-rum/event") { page.sent.push(...JSON.parse(init.body).events); return file(); }
  if (url.startsWith("/?v=")) return page.site();
  page.asked.push(init.cache ? `${url} ${init.cache}` : url);
  return page.files[url]?.(init) ?? gone();
});

const serving = (start) => () => new Response(`<script src="/assets/${start}"></script>`);
const open = (files = {}, o = {}) => {
  page = {
    onLine: true, site: serving("index-old12345.js"), store: {}, did: [], asked: [], sent: [], timing: [],
    files: { [PAY]: () => file(`import{a}from"./shared-Zz_-1234.js";import"./shared-Zz_-1234.js"`), [SHARED]: () => file(), ...files }, ...o,
  };
};
open();
const m = await import("../src/lib/missing-file.ts");
const { saveStarted, saveEnded } = await import("../src/lib/saves-in-flight.ts");
const here = () => true;

test("the file is there: one reload, nothing deleted", async () => {
  open();
  assert.equal(await m.lookForPage(failed(PAY), here), "reloading");
  assert.deepEqual(page.did, ["reload"]);
  assert.deepEqual(page.asked, [PAY, SHARED], "the file and what it needs, once each, and no other");
});

test("the same file fails again after that reload: no second one by itself, a tap does it", async () => {
  open();
  await m.lookForPage(failed(PAY), here);
  assert.equal(await m.lookForPage(failed(PAY), here), "stuck");
  assert.deepEqual(page.did, ["reload"]);
  assert.equal(await m.reloadByHand(failed(PAY), here, true), true);
  assert.deepEqual(page.did, ["reload", "unregister", "delete hookka-assets", "reload"], "a damaged saved copy goes");
});

for (const [what, answer, say] of [["not found", gone, "gone"], ["dropped before an answer", dropped, "weak"], ["broken off half-way", cut, "weak"]]) {
  for (const [which, path] of [["the page's file", PAY], ["a file it needs", SHARED]]) {
    test(`${which} ${what}: no reload until it is there`, async () => {
      open({ [path]: answer });
      assert.equal(await m.lookForPage(failed(PAY), here), say);
      assert.deepEqual(page.did, []);
      page.files[path] = () => file();
      assert.equal(await m.lookForPage(failed(PAY), here), "reloading");
      assert.deepEqual(page.did, ["reload"]);
    });
  }
}

test("a file that stops coming counts as a weak signal after 20 s without a byte; a slow one does not", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let more;
  open({ [PAY]: ({ signal }) => new Response(new ReadableStream({
    start: (c) => { more = c; signal.addEventListener("abort", () => c.error(signal.reason)); },
  }), { headers: { "content-type": "application/javascript" } }) });
  const turn = () => new Promise((r) => setImmediate(r));
  let said;
  void m.bring(PAY).then((x) => { said = x; });
  for (let i = 0; i < 5; i++) { await turn(); t.mock.timers.tick(15_000); more.enqueue(new Uint8Array(1)); }
  await turn();
  t.mock.timers.tick(19_000);
  await turn();
  assert.equal(page.asked.length, 1);
  t.mock.timers.tick(2_000);
  await turn(); await turn();
  assert.equal(page.asked.length, 2, "asked once more");
  t.mock.timers.tick(21_000);
  await turn(); await turn();
  assert.equal(said, "weak");
});

test("a file that is dropped once comes the second time", async () => {
  let n = 0;
  open({ [SHARED]: () => (n++ ? file() : dropped()) });
  assert.equal(await m.bring(PAY), null);
});

test("a 'not found' the browser remembers is asked for anew", async () => {
  open({ [PAY]: (init) => (init?.cache === "reload" ? file() : gone()) });
  assert.equal(await m.lookForPage(failed(PAY), here), "reloading");
  assert.deepEqual(page.asked, [PAY, `${PAY} reload`]);
});

test("gone, and a newer release is out: one reload, once that release's files are there", async () => {
  open({ [PAY]: gone }, { site: serving("index-new12345.js") });
  assert.equal(await m.lookForPage(failed(PAY), here), "gone", "its start file is not there yet");
  assert.deepEqual(page.did, []);
  page.files["/assets/index-new12345.js"] = () => file();
  assert.equal(await m.lookForPage(failed(PAY), here), "reloading");
  assert.deepEqual(page.did, ["reload"]);
});

for (const [who, err] of [["Chrome", failed(PAY)], ["an iPhone, which names no file", nameless]]) {
  test(`the reload brought the old page again: three tries, 20 s apart, then the honest text (${who})`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
    const NEW = "/assets/index-new12345.js";
    open({ [PAY]: gone, [NEW]: () => file() }, { site: serving("index-new12345.js") });
    const look = () => m.lookForPage(err, here);
    for (const n of [1, 2, 3]) {
      assert.equal(await look(), "reloading", `try ${n}`);
      assert.equal(page.did.length, n);
      if (n === 3) break;
      t.mock.timers.tick(19_000);
      page.asked = [];
      assert.equal(await look(), "gone", "too soon: it says that it opens by itself, and it will");
      assert.deepEqual(page.asked, [], "the file that is gone is not asked for meanwhile");
      t.mock.timers.tick(1_000);
      // The site must still answer with the new release, and have its files.
      page.files[NEW] = gone;
      assert.equal(await look(), "gone");
      page.files[NEW] = () => file();
    }
    for (let i = 0; i < 5; i++) {
      assert.equal(await look(), "stuck");
      t.mock.timers.tick(60_000);
    }
    assert.equal(page.did.length, 3);
    // Yet another release is a new chance.
    page.site = serving("index-newer123.js");
    page.files["/assets/index-newer123.js"] = () => file();
    assert.equal(await look(), "reloading");
  });
}

test("the tries for a release are used up, and the page's own file is there after all: one reload for that", async () => {
  open({}, { site: serving("index-new12345.js"), store: { "hookka-reloaded-for:/assets/index-new12345.js": "1 2 3" } });
  assert.equal(await m.lookForPage(failed(PAY), here), "reloading");
  assert.equal(await m.lookForPage(failed(PAY), here), "stuck");
  page.files[PAY] = dropped;
  assert.equal(await m.lookForPage(failed(PAY), here), "weak");
  assert.deepEqual(page.did, ["reload"]);
});

test("the site does not answer: no reload, also not on a tap", async () => {
  open({}, { site: dropped });
  assert.equal(await m.lookForPage(failed(PAY), here), "weak");
  assert.equal(await m.reloadByHand(failed(PAY), here), false);
  assert.deepEqual(page.did, []);
});

const PAGE_KEY = "hookka-reloaded-for:/worker/pay /assets/index-old12345.js";
const ago = (...seconds) => seconds.map((n) => Date.now() - n * 1000).join(" ");

test("an iPhone names no file: three reloads, 20 s apart, then a tap, and the saved copy stays", async () => {
  open();
  assert.equal(await m.lookForPage(nameless, here), "reloading");
  assert.equal(await m.lookForPage(nameless, here), "weak", "it says it opens by itself, and it will");
  assert.deepEqual(page.did, ["reload"]);
  page.store[PAGE_KEY] = ago(21);
  assert.equal(await m.lookForPage(nameless, here), "reloading");
  page.store[PAGE_KEY] = ago(65, 43, 21);
  assert.equal(await m.lookForPage(nameless, here), "stuck");
  assert.deepEqual(page.did, ["reload", "reload"]);
  assert.deepEqual(page.asked, []);
});

test("a reload from earlier in the day does not use up the one for now", async () => {
  open({}, { store: { [PAGE_KEY]: ago(3605, 3603, 3601), [`hookka-reloaded-for:${PAY}`]: ago(3600) } });
  assert.equal(await m.lookForPage(nameless, here), "reloading");
  assert.equal(await m.lookForPage(failed(PAY), here), "reloading");
  assert.equal(await m.lookForPage(failed(PAY), here), "stuck");
});

test("a browser that cannot remember the reload never reloads by itself", async () => {
  open({}, { blocked: true });
  assert.equal(await m.lookForPage(failed(PAY), here), "stuck");
  assert.deepEqual(page.did, []);
});

test("a save on its way is waited for, also one that starts while the files are asked for", async () => {
  open({ [SHARED]: () => { saveStarted(); return file(); } });
  const look = m.lookForPage(failed(PAY), here);
  await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual(page.did, []);
  saveEnded();
  await look;
  assert.deepEqual(page.did, ["reload"]);

  open();
  saveStarted();
  const tap = m.reloadByHand(failed(PAY), here);
  await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual(page.did, []);
  saveEnded();
  await tap;
  assert.deepEqual(page.did, ["reload"]);
});

test("the person went to another page in the meantime: no reload, and the one try is not used up", async () => {
  open();
  await m.lookForPage(failed(PAY), () => false);
  assert.deepEqual([page.did, page.store], [[], {}]);
});

test("a tap whose person went on to something else meanwhile: no reload, and the saved copy stays", async () => {
  let still = true;
  open({ [SHARED]: () => { still = false; return file(); } });
  await m.reloadByHand(failed(PAY), () => still, true);
  assert.deepEqual(page.did, []);

  // Also when they leave while a save is waited for.
  open();
  still = true;
  saveStarted();
  const tap = m.reloadByHand(failed(PAY), () => still);
  await new Promise((r) => setTimeout(r, 400));
  still = false;
  saveEnded();
  await tap;
  assert.deepEqual(page.did, []);
});

test("a newer release is out: its files are asked for at once, the missing one not again", async () => {
  open({ [PAY]: gone, "/assets/index-new12345.js": () => file() }, { site: serving("index-new12345.js") });
  assert.equal(await m.lookForPage(failed(PAY), here), "reloading");
  assert.deepEqual(page.asked, ["/assets/index-new12345.js"]);
});

test("the service worker has asked again about a 'not found' already: once is enough", async () => {
  open({ [PAY]: gone });
  navigator.serviceWorker.controller = {};
  assert.equal(await m.bring(PAY), "gone");
  delete navigator.serviceWorker.controller;
  assert.deepEqual(page.asked, [PAY]);
});

test("a load nobody waits for is marked before the message would show; a tapped one is not", async () => {
  const err = failed(PAY);
  await assert.rejects(m.quietly(Promise.reject(err)), err);
  assert.equal(m.isQuiet(err), true);
  assert.equal(m.isQuiet(failed(PAY)), false);
  const page = await import("../src/components/missing-page.tsx");
  assert.ok(page.DidNotLoad);
});

test("the report names the file and the reason", () => {
  const at = (f, responseStatus) => ({ name: O + f, responseStatus });
  for (const [err, timing, o, msg] of [
    [failed("/assets/a-AbCd1234.js"), [at("/assets/a-AbCd1234.js", 404)], {}, "A page file is missing: a.js (answer 404)"],
    [failed("/assets/b-AbCd1234.js"), [at("/assets/b-AbCd1234.js", 0)], {}, "A page file is missing: b.js (connection dropped)"],
    [failed("/assets/c-AbCd1234.js"), [at("/assets/c-AbCd1234.js", 0)], { onLine: false }, "A page file is missing: c.js (no signal)"],
    [failed("/assets/d-AbCd1234.js"), [at("/assets/d-AbCd1234.js", 200)], {}, "A page file is missing: d.js (broke off, or a file it needs did)"],
    [failed("/assets/e-AbCd1234.js"), [at("/assets/e-AbCd1234.js", 200), at("/assets/needed-AbCd1234.js", 404)], {}, "A page file is missing: needed.js (answer 404)"],
    [failed("/assets/f-AbCd1234.js"), [], {}, "A page file is missing: f.js (reason not known)"],
    [nameless, [], {}, "A page file is missing: name not known (reason not known)"],
  ]) {
    open({}, { timing, ...o });
    m.reportMissingFile(err);
    m.reportMissingFile(err);
    assert.deepEqual(page.sent.map((e) => e.msg), [msg], "once");
  }
  assert.match(page.sent[0].stack, /build \/assets\/index-old12345\.js$/);
});

// Goal of the whole file: one place reloads by itself, and only for the screen of a missing page.
test("nothing else reloads for a missing file", () => {
  const main = readFileSync("src/main.tsx", "utf8");
  assert.match(main, /addEventListener\('vite:preloadError', \(event\) => reportMissingFile\(event\.payload\)\)/);
  assert.doesNotMatch(main, /\.reload\(|purge/);
  assert.doesNotMatch(readFileSync("src/components/ui/error-boundary.tsx", "utf8"), /\.reload\(|location\.replace/);
  const screen = readFileSync("src/components/missing-page.tsx", "utf8");
  assert.equal(screen.match(/await lookForPage\(/g).length, 1);
  assert.equal(readFileSync("src/lib/missing-file.ts", "utf8").match(/\.reload\(/g).length, 1, "one place");
  assert.doesNotMatch(screen, /\.reload\(/);
});

test("every page and part React loads later is loaded with lazyPage, so its failure is not told twice", async () => {
  const { execFileSync } = await import("node:child_process");
  const files = execFileSync("git", ["grep", "-lE", "lazy(<[^>]*>)?\\(", "--", "src/*.tsx", "src/*.ts"], { encoding: "utf8" }).trim().split("\n");
  const own = files.filter((f) => /import (React, )?\{[^}]*\blazy\b[^}]*\} from ['"]react['"]/.test(readFileSync(f, "utf8")));
  assert.deepEqual(own, []);
});
