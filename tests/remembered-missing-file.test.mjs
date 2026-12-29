// 29 Dec 2026: in the seconds of a release the host answered "not found" for one
// shared file and let browsers keep that for four hours. Every page that uses the
// file stayed on "Something went wrong", also after a reload.
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { refetchMissingFiles } from "../src/lib/stale-chunk-recovery.ts";

const O = "https://erp.test";
const page = () => new Response("<!DOCTYPE html>Not found", { status: 404, headers: { "content-type": "text/html" } });
const file = () => new Response("export{}", { headers: { "content-type": "application/javascript" } });

/** A browser that remembers "not found" for `bad` until it is asked anew. */
function browser(bad) {
  const remembered = new Set([bad]);
  const asked = [];
  return {
    asked,
    fetch: async (u, init) => {
      const url = typeof u === "string" ? u : u.url;
      asked.push([url, init?.cache ?? "default"]);
      if (init?.cache === "reload") remembered.delete(url);
      return remembered.has(url) ? page() : file();
    },
  };
}

test("a file remembered as missing is fetched anew before the reload; the others are left alone", async (t) => {
  const b = browser(`${O}/assets/input-a.js`);
  const old = { fetch: globalThis.fetch, document: globalThis.document, location: globalThis.location, get: performance.getEntriesByType };
  t.after(() => {
    globalThis.fetch = old.fetch;
    globalThis.document = old.document;
    globalThis.location = old.location;
    performance.getEntriesByType = old.get;
  });
  globalThis.fetch = b.fetch;
  globalThis.location = { origin: O };
  globalThis.document = { querySelectorAll: () => [{ src: `${O}/assets/index-a.js` }, { href: `${O}/assets/sales-a.js` }, { href: "https://fonts.test/x.css" }] };
  performance.getEntriesByType = () => [{ name: `${O}/assets/input-a.js` }, { name: `${O}/api/health` }];
  await refetchMissingFiles();
  assert.deepEqual(b.asked.filter((a) => a[1] === "reload"), [[`${O}/assets/input-a.js`, "reload"]]);
  assert.equal(b.asked.some(([u]) => !u.startsWith(`${O}/assets/`)), false, "only build files");
  assert.equal((await b.fetch(`${O}/assets/input-a.js`)).status, 200);
});

test("the service worker never hands a page a remembered 'not found', and never stores one", async () => {
  const url = `${O}/assets/input-a.js`;
  const b = browser(url);
  const stored = [];
  const on = {};
  const caches = { match: async () => undefined, open: async () => ({ put: async (r, res) => stored.push(res.status) }), keys: async () => [] };
  vm.runInNewContext(readFileSync("public/sw.js", "utf8"), {
    self: { location: { href: `${O}/sw.js?v=1`, origin: O }, addEventListener: (n, f) => (on[n] = f) },
    caches, fetch: b.fetch, URL, Response, Set, Promise, console,
  });
  const ask = async () => {
    let answer;
    on.fetch({ request: { method: "GET", url, mode: "cors" }, respondWith: (p) => (answer = p) });
    return answer;
  };
  assert.equal((await ask()).status, 200);
  assert.deepEqual(b.asked.map((a) => a[1]), ["default", "reload"]);
  assert.equal((await ask()).status, 200);
  assert.deepEqual(stored, [200, 200]);
});

test("Cloudflare itself remembers a file as missing: the service worker gets it under another name and keeps it under its own", async () => {
  const url = `${O}/assets/index-a.js`;
  const asked = [];
  const stored = [];
  const on = {};
  const fetch = async (u) => {
    const at = typeof u === "string" ? u : u.url;
    asked.push(at.replace(/\d+$/, "N"));
    return at.includes("?again=") ? file() : page();
  };
  const caches = { match: async () => undefined, open: async () => ({ put: async (r, res) => stored.push([r.url, res.status, res.url]) }), keys: async () => [] };
  vm.runInNewContext(readFileSync("public/sw.js", "utf8"), {
    self: { location: { href: `${O}/sw.js?v=1`, origin: O }, addEventListener: (n, f) => (on[n] = f) },
    caches, fetch, URL, Response, Set, Promise, console, Date, setTimeout,
  });
  let answer;
  on.fetch({ request: { method: "GET", url, mode: "cors" }, respondWith: (p) => (answer = p) });
  const res = await answer;
  assert.deepEqual([res.status, res.headers.get("content-type"), await res.text()], [200, "application/javascript", "export{}"]);
  assert.deepEqual(asked, [url, url, `${url}?again=N`]);
  assert.deepEqual(stored, [[url, 200, ""]]);
});

test("a first visit that meets such a file starts the service worker before it reloads", async () => {
  const html = readFileSync("index.html", "utf8");
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((s) => s.includes("hookka-boot-attempts"));
  const url = `${O}/assets/index-a.js`;
  const visit = async (sw) => {
    const did = [];
    let fail;
    vm.runInNewContext(script, {
      location: { origin: O, reload: () => did.push("reload") },
      sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      document: { querySelectorAll: () => [{ src: url }], getElementById: () => null },
      setTimeout: (f, ms) => { if (ms < 8000) f(); },
      addEventListener: (n, f) => { if (n === "error") fail = f; },
      removeEventListener() {}, fetch: async () => page(), Promise,
      navigator: sw && { serviceWorker: { ...sw, addEventListener: (n, f) => { did.push(n); sw.takesOver = f; }, register: async (u) => { did.push(u); if (sw.refuses) throw new Error("no"); } } },
    });
    fail({ target: { tagName: "SCRIPT", src: url } });
    await new Promise((r) => setTimeout(r, 20));
    return did;
  };
  const first = { controller: null };
  assert.deepEqual(await visit(first), ["controllerchange", "/sw.js?v=start"], "waits for it");
  first.takesOver();
  assert.deepEqual(await visit({ controller: {} }), ["reload"]);
  assert.deepEqual(await visit({ controller: null, refuses: true }), ["controllerchange", "/sw.js?v=start", "reload"]);
  assert.deepEqual(await visit(undefined), ["reload"], "a browser without one");
});

test("the start page fetches its own remembered file anew, then reloads once", async () => {
  const html = readFileSync("index.html", "utf8");
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).find((s) => s.includes("hookka-boot-attempts"));
  const url = `${O}/assets/react-a.js`;
  const b = browser(url);
  let fail, reloaded;
  let reloads = 0;
  const done = new Promise((r) => (reloaded = r));
  vm.runInNewContext(script, {
    location: { origin: O, reload: () => { reloads++; reloaded(); } },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: { querySelectorAll: () => [{ src: `${O}/assets/index-a.js` }, { href: url }], getElementById: () => null },
    setTimeout: (f, ms) => { if (ms < 8000) f(); },
    addEventListener: (n, f) => { if (n === "error") fail = f; },
    removeEventListener() {}, fetch: b.fetch, Promise,
  });
  fail({ target: { tagName: "SCRIPT", src: `${O}/assets/index-a.js` } });
  await done;
  assert.equal(reloads, 1);
  assert.deepEqual(b.asked.filter((a) => a[1] === "reload"), [[url, "reload"]]);
});
