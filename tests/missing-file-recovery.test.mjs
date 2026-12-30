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

set("window", { dispatchEvent: (e) => page.told.push(e.detail), location: { pathname: "/worker/scan", reload: () => page.did.push("reload") } });
set("location", { origin: O });
set("navigator", { get onLine() { return page.onLine; }, serviceWorker: { getRegistrations: async () => [{ unregister: async () => page.did.push("unregister") }] } });
set("caches", { keys: async () => ["hookka-shell-1"], delete: async (k) => page.did.push(`delete ${k}`) });
set("sessionStorage", { getItem: (k) => page.store[k] ?? null, setItem: (k, v) => { page.store[k] = String(v); }, removeItem: (k) => { delete page.store[k]; } });
set("localStorage", { getItem: () => null, setItem() {}, removeItem() {} });
set("document", { querySelector: () => ({ src: `${O}/assets/index-old1234.js` }), querySelectorAll: () => (page.links ?? []).map((href) => ({ href })) });
set("setTimeout", (f, ms, ...a) => {
  // The limits: 8 s for an answer (and for refetchMissingFiles), 10 s without a byte.
  if (ms === 8000) return realSetTimeout(f, page.short ? 300 : ms, ...a).unref();
  if (ms === 10000) return realSetTimeout(f, page.short ? 200 : ms, ...a);
  page.waits.push(ms);
  page.onWait?.();
  return realSetTimeout(f, 0, ...a);
});
set("fetch", async (url, init) => {
  if (url === "/api/fe-rum/event") {
    if (!page.net) throw new TypeError("Failed to fetch");
    const [e] = JSON.parse(init.body).events;
    page.sent.push(e);
    page.onReport?.(e.msg);
    return reply(200, "application/json");
  }
  if (!page.net) throw new TypeError("Failed to fetch");
  if (!url.startsWith("/?v=") && init?.cache !== "reload") page.onRefetch?.();
  if (url.startsWith("/?v=")) return reply(200, "text/html", `<script src="/assets/${page.serving}"></script>`);
  page.asked.push([url, init?.cache]);
  if (url.includes("/vendor-")) return page.vendor.length > 1 ? page.vendor.shift()(init?.signal) : page.vendor[0](init?.signal);
  if (url.includes("/index-")) return reply(200, "application/javascript");
  return page.file.length > 1 ? page.file.shift()(init?.signal) : page.file[0](init?.signal);
});

const there = () => reply(200, "application/javascript");
const gone = () => reply(404, "text/html", "<!doctype html>");
/** The headers come at once, then a piece every 30 ms; `end` is what comes after the last one. */
const body = (pieces, end) => (signal) => {
  let n = 0;
  return new Response(new ReadableStream({
    start: (c) => signal?.addEventListener("abort", () => { try { c.error(signal.reason); } catch { /* over */ } }),
    pull: async (c) => {
      await new Promise((r) => realSetTimeout(r, 30));
      if (n++ < pieces) c.enqueue(new Uint8Array(8));
      else if (end === "whole") c.close();
      else if (end === "breaks off") c.error(new TypeError("network error"));
      else await new Promise(() => {}); // stops
    },
  }), { status: 200, headers: { "content-type": "application/javascript" } });
};
const cut = body(2, "breaks off");
const stalled = body(2, "stops");
const slow = body(16, "whole"); // about 500 ms, with `short` limits of 300 and 200
let left = () => {}; // the error screen that waits for the file goes away
const open = (o = {}) => {
  left();
  left = o.noScreen ? () => {} : m.screenWaiting();
  page = { onLine: true, net: true, serving: "index-old1234.js", file: [there], store: {}, did: [], waits: [], asked: [], sent: [], told: [], ...o };
};

page = { store: {}, did: [], waits: [] };
const m = await import("../src/lib/missing-file.ts");
const { sendKeptReport } = await import("../src/lib/fe-rum.ts");
const { holdReload, loadAhead, loadUnasked, reloadDue } = await import("../src/lib/reload-hold.ts");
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
  open({ file: [gone], noScreen: true });
  await loadAhead(async () => m.onPreloadError(new TypeError(NAME)));
  await new Promise((r) => realSetTimeout(r, 10));
  assert.deepEqual(page.did, []);
  assert.deepEqual(page.asked, []);
  assert.deepEqual(page.sent.map((e) => e.msg), ["A page file did not load ahead of time: camera-reader.js"]);
  assert.deepEqual(page.told, []);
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

for (const [when, hook] of [["the report is sent", "onReport"], ["the files are fetched again", "onRefetch"]]) {
  for (const [what, hold] of [["a save", () => { saveStarted(); return saveEnded; }], ["a scan", holdReload]]) {
    test(`${what} that starts while ${when}: nothing is deleted or reloaded until it is over`, async () => {
      open({ file: [gone], links: [`${O}/assets/other-AbCd1234.js`] });
      let release;
      let looks = 0;
      const early = []; // done while it was still going on
      page[hook] = (msg) => {
        if (release || (hook === "onReport" ? !/reload 1/.test(msg) : !page.sent.some((e) => /reload 1/.test(e.msg)))) return;
        release = hold();
        page.onWait = () => { early.push(...page.did); if (++looks === 3) release(); };
      };
      await m.recoverMissingFile(new TypeError(NAME));
      if (looks < 3) release();
      assert.deepEqual([looks, early], [3, []]);
      assert.deepEqual(page.did, ["unregister", "delete hookka-shell-1", "reload"]);
    });
  }
}

test("a save that starts while the saved shell is removed: the reload waits for it", async () => {
  open({ file: [gone] });
  let looks = 0;
  const push = page.did.push.bind(page.did);
  page.did.push = (d) => {
    if (d.startsWith("delete")) { saveStarted(); page.onWait = () => { if (++looks === 2) saveEnded(); }; }
    return push(d);
  };
  await m.recoverMissingFile(new TypeError(NAME));
  if (looks < 2) saveEnded();
  assert.equal(looks, 2);
  assert.equal(page.did.at(-1), "reload");
});

test("the named file is there but one it needs is not: that one is waited for and named", async () => {
  const links = [`${O}/assets/vendor-AbCd1234.js`];
  // Each look asks twice: once as the browser has it, once anew; then once more for the answer.
  open({ links, vendor: [gone] });
  await m.recoverMissingFile(new TypeError(NAME));
  const waited = page.waits.reduce((a, b) => a + b, 0);
  assert.ok(waited >= 60_000 && waited <= 90_000, `waited ${waited}`);
  assert.deepEqual(page.did, ["unregister", "delete hookka-shell-1", "reload"]);
  assert.equal(page.sent.at(-1).msg, "A page file is missing, reload 1: vendor.js (gone, 404)");
  assert.match(page.sent.at(-1).stack, /^\/assets\/vendor-AbCd1234\.js answer=404 /);

  open({ links, vendor: [gone, gone, gone, there] });
  await m.recoverMissingFile(new TypeError(NAME));
  assert.deepEqual(page.waits, [3000]);
  assert.deepEqual(page.did, ["reload"], "it came: the saved shell stays");
  assert.match(page.sent.at(-1).msg, /vendor\.js \(came after a wait\)$/);
});

test("the error screen is left during the waits: no reload of the page the person went to", async () => {
  open({ file: [gone] });
  page.onWait = () => left();
  await m.recoverMissingFile(new TypeError(NAME));
  assert.deepEqual(page.did, []);
  assert.equal(page.store[m.ATTEMPTS_KEY], undefined);
  assert.equal(reloadDue(), false, "the site still does not have it: a reload would not help");

  open();
  page.onReport = (msg) => { if (/reload 1/.test(msg)) left(); };
  await m.recoverMissingFile(new TypeError(NAME));
  assert.deepEqual(page.did, []);
});

test("a tapped PDF or a camera reader: no reload under the person's hands, one at the next page change", async () => {
  open({ noScreen: true });
  const error = new TypeError(NAME);
  m.onPreloadError(error);
  await m.recoverMissingFile(error); // the look that is already running
  assert.deepEqual(page.did, []);
  assert.equal(m.recovering(), false);
  assert.deepEqual(page.asked[0], ["/assets/camera-reader-AbCd1_-9.js", "reload"]);
  assert.equal(page.sent.at(-1).msg, "A page file is missing, no reload now: camera-reader.js (there when asked again)");
  assert.equal(reloadDue(), true);
  // Not then either while it would lose something, or without a signal.
  saveStarted();
  assert.equal(reloadDue(), false);
  saveEnded();
  const release = holdReload();
  assert.equal(reloadDue(), false);
  release();
  page.onLine = false;
  assert.equal(reloadDue(), false);
  // The camera asks every 1.5 s: not a look and two reports each time.
  open({ noScreen: true });
  m.onPreloadError(error);
  assert.equal(m.recovering(), false);
  // An error screen for the same file is dealt with at once.
  open();
  await m.recoverMissingFile(error);
  assert.deepEqual(page.did, ["reload"]);
});

const named = (name) => new TypeError(`Failed to fetch dynamically imported module: ${O}/assets/${name}-AbCd1_-9.js`);
const over = async () => { while (m.recovering()) await new Promise((r) => realSetTimeout(r, 1)); };

test("a tapped PDF that did not open says so, soon, and again at the next tap; the next page change reloads", async () => {
  open({ file: [gone], noScreen: true });
  const pdf = named("generate-so-pdf");
  m.onPreloadError(pdf);
  await over();
  assert.deepEqual(page.told, [m.DID_NOT_OPEN]);
  assert.match(page.told[0], /did not open.*another page.*tap it again/s);
  assert.deepEqual(page.waits, [3000], "not after 70 s");
  assert.deepEqual(page.did, []);
  assert.equal(reloadDue(), true, "else the browser still answers from memory and the advice is wrong");
  m.onPreloadError(pdf);
  assert.equal(m.recovering(), false);
  assert.equal(page.told.length, 2);
});

test("a tapped PDF without a signal: other words, and the next tap looks again", async () => {
  open({ net: false, noScreen: true });
  const pdf = named("generate-do-pdf");
  m.onPreloadError(pdf);
  await over();
  assert.deepEqual(page.told, [m.WEAK_SIGNAL]);
  page.net = true;
  m.onPreloadError(pdf);
  await over();
  assert.deepEqual(page.told, [m.WEAK_SIGNAL, m.DID_NOT_OPEN]);
  assert.deepEqual(page.did, []);
});

for (const [what, file] of [["breaks off half-way", cut], ["stops half-way", stalled]]) {
  test(`a download that ${what} is a weak signal: no reload, and Try Again works once it comes whole`, async () => {
    open({ file: [file], short: true });
    await m.recoverMissingFile(new TypeError(NAME));
    assert.deepEqual(page.did, []);
    assert.equal(m.recovery(), "offline");
    assert.equal(page.store[m.ATTEMPTS_KEY], undefined);
    assert.equal(page.sent.at(-1).msg, "A page file did not come, weak signal: camera-reader.js");
    page.file = [there];
    await m.recoverMissingFile(new TypeError(NAME), true);
    assert.deepEqual(page.did, ["reload"]);
  });

  test(`the same for a file the named one needs (${what})`, async () => {
    for (const name of [NAME, "Importing a module script failed."]) {
      open({ links: [`${O}/assets/vendor-AbCd1234.js`], vendor: [file], short: true });
      await m.recoverMissingFile(new TypeError(name));
      assert.deepEqual(page.did, []);
      assert.equal(m.recovery(), "offline");
      assert.equal(page.sent.at(-1).msg, "A page file did not come, weak signal: vendor.js");
    }
  });

  test(`a tapped PDF whose download ${what}: the weak-signal words`, async () => {
    open({ file: [file], noScreen: true, short: true });
    m.onPreloadError(named(`pdf-${what.split(" ")[0]}`));
    await over();
    assert.deepEqual(page.told, [m.WEAK_SIGNAL]);
    assert.deepEqual(page.did, []);
  });
}

test("a slow download that keeps coming is not a weak signal, however long it takes", async () => {
  for (const o of [{ file: [slow] }, { links: [`${O}/assets/vendor-AbCd1234.js`], vendor: [slow] }]) {
    for (const tapped of [false, true]) {
      open({ ...o, short: true });
      await m.recoverMissingFile(new TypeError(NAME), tapped);
      assert.deepEqual(page.did, ["reload"]);
      assert.match(page.sent.at(-1).msg, /\(there when asked again\)$/);
    }
  }
});

test("a needed file whose connection drops before any answer: weak signal too", async () => {
  open({ links: [`${O}/assets/vendor-AbCd1234.js`], vendor: [() => { throw new TypeError("Failed to fetch"); }] });
  await m.recoverMissingFile(new TypeError(NAME));
  assert.deepEqual(page.did, []);
  assert.equal(m.recovery(), "offline");
});

test("nobody is told about the camera reader, a page, or a page left in the meantime", async () => {
  for (const file of [[there], [gone]]) {
    open({ file, noScreen: true });
    const reader = named(file[0] === there ? "jsQR" : "zxing");
    const load = () => loadUnasked(async () => m.onPreloadError(reader));
    await load();
    await over();
    await load();
    assert.deepEqual(page.told, []);
  }
  assert.match(readFileSync("src/lib/scan/camera-reader.ts", "utf8"), /loadUnasked\(\(\) => import\("jsqr"\)\)[\s\S]*loadUnasked\(\(\) => import\("@zxing\/library"\)\)/);
  // A page: the browser's event comes first, then its error screen, which may be left again.
  open({ file: [gone], noScreen: true });
  m.onPreloadError(named("pay"));
  const leave = m.screenWaiting();
  page.onWait = () => { if (page.waits.length === 2) leave(); };
  await over();
  assert.deepEqual(page.waits, [3000, 7000, 15000, 20000, 25000], "a page is still waited for");
  assert.deepEqual(page.told, []);
  assert.deepEqual(page.did, []);
});

test("the notice is a message on the computer and on the phone", () => {
  const toast = readFileSync("src/components/ui/toast.tsx", "utf8");
  assert.match(toast, /addEventListener\("hookka:did-not-open", onDidNotOpen\)/);
  for (const shell of ["src/layouts/DashboardLayout.tsx", "src/pages/m/MobileLayout.tsx"]) {
    assert.match(readFileSync(shell, "utf8"), /<ToastProvider/);
  }
});

test("the screens use it: calm words first, Try Again reloads, the signal coming back looks again", () => {
  const boundary = readFileSync("src/components/ui/error-boundary.tsx", "utf8");
  assert.match(boundary, /Updating, one moment/);
  assert.match(boundary, /recoverMissingFile\(error, true\)/);
  assert.match(boundary, /addEventListener\("online", look\)/);
  assert.match(boundary, /const left = screenWaiting\(\);[\s\S]*?return \(\) => \{\s*left\(\);/);
  assert.doesNotMatch(boundary, /location\.(reload|replace)|purgeServiceWorkerAndCaches/);
  const main = readFileSync("src/main.tsx", "utf8");
  assert.doesNotMatch(main, /\.preventDefault\(|location\.reload/);
  assert.match(readFileSync("src/pages/worker/scan.tsx", "utf8"), /inTheMiddle \? holdReload\(\)/);
});
