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
