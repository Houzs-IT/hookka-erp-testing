// A build file missing at boot (right after a deploy) must reload the page.
// src/main.tsx cannot do it: when one of its own imports 404s, it never runs.
// Runs the real inline script from index.html. BUG-2026-12-25-920.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";

const html = readFileSync(resolve(process.cwd(), "index.html"), "utf8");
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map((m) => m[1])
  .find((s) => s.includes("hookka-boot-attempts"));

const ENTRY = { tagName: "SCRIPT", src: "https://erp.test/assets/index-abc.js" };

/** One page load. `store` is the tab's sessionStorage, so it survives reloads. */
function openPage(store, duringWait = () => {}) {
  assert.ok(script, "index.html has no boot recovery script");
  const listeners = {};
  const page = { delays: [], reloads: 0, message: "", told: [] };
  const location = { origin: "https://erp.test", pathname: "/sales", reload: () => page.reloads++ };
  vm.runInNewContext(script, {
    location,
    fetch: async (url, init) => { page.told.push([url, JSON.parse(init.body).events[0]]); },
    sessionStorage: {
      getItem: (k) => store[k] ?? null,
      setItem: (k, v) => { store[k] = String(v); },
      removeItem: (k) => { delete store[k]; },
    },
    document: { getElementById: (id) => html.includes(`id="${id}"`) ? { set textContent(v) { page.message = v; } } : null },
    setTimeout: (fn, ms) => { page.delays.push(ms); duringWait(); fn(); },
    addEventListener: (type, fn, capture) => {
      if (type === "error") assert.equal(capture, true, "a tag's error event does not bubble");
      listeners[type] = fn;
    },
    removeEventListener: (type, fn) => { if (listeners[type] === fn) delete listeners[type]; },
  });
  page.fail = (target) => listeners.error?.({ target });
  page.load = () => listeners.load?.();
  return page;
}

test("a missing entry chunk reloads the page once, even when several files miss", () => {
  const page = openPage({});
  page.fail(ENTRY);
  page.fail({ tagName: "LINK", rel: "stylesheet", href: "https://erp.test/assets/index-abc.css" });
  assert.equal(page.reloads, 1);
});

test("a second miss straight after the reload is retried too, waiting longer", () => {
  const store = {};
  const first = openPage(store);
  first.fail(ENTRY);
  const second = openPage(store);
  second.fail(ENTRY);
  assert.equal(second.reloads, 1);
  assert.ok(second.delays[0] > first.delays[0]);
});

test("a file Cloudflare keeps as missing for 3 minutes is waited out; one that never appears stops and tells the user", () => {
  const store = {};
  let waited = 0;
  let page;
  for (let i = 0; i < 100; i++) {
    page = openPage(store);
    page.fail(ENTRY);
    if (!page.reloads) break;
    waited += page.delays[0];
  }
  assert.equal(page.reloads, 0, "never stops reloading");
  assert.ok(waited >= 200_000, `gave up after ${waited} ms`);
  assert.match(page.message, /refresh/i);

  const refreshed = openPage(store);
  refreshed.fail(ENTRY);
  assert.equal(refreshed.reloads, 1, "a manual refresh starts a fresh count");
});

test("main.tsx clearing the count during the wait does not restart it from zero", () => {
  const store = { "hookka-boot-attempts": "5" };
  openPage(store, () => { delete store["hookka-boot-attempts"]; }).fail(ENTRY);
  assert.equal(store["hookka-boot-attempts"], "6");
});

test("a failed preload hint, font or image does not reload", () => {
  const page = openPage({});
  page.fail({ tagName: "LINK", rel: "modulepreload", href: "https://erp.test/assets/a.js" });
  page.fail({ tagName: "LINK", rel: "stylesheet", href: "https://fonts.googleapis.com/css2" });
  page.fail({ tagName: "IMG", src: "https://erp.test/assets/a.png" });
  assert.equal(page.reloads, 0);
});

test("after the page has loaded, main.tsx owns recovery", () => {
  const page = openPage({});
  page.load();
  page.fail(ENTRY);
  assert.equal(page.reloads, 0);
});

test("a run that stays up 10 s gives the next deploy a fresh count", () => {
  const main = readFileSync(resolve(process.cwd(), "src/main.tsx"), "utf8");
  assert.match(main, /setTimeout\(\(\)\s*=>\s*\{[\s\S]*?removeItem\('hookka-boot-attempts'\)[\s\S]*?\}, *10_000\)/);
});

test("System Health is told at the first miss and when the page gives up, not at every reload", () => {
  const store = {};
  const told = [];
  for (let i = 0; i < 40; i++) {
    const page = openPage(store);
    page.fail(ENTRY);
    told.push(...page.told);
    if (!page.reloads) break;
  }
  assert.deepEqual(told.map(([url, e]) => [url, e.kind, e.route, e.msg, e.stack]), [
    ["/api/fe-rum/event", "error", "/sales", "A page file is missing at the start", ENTRY.src],
    ["/api/fe-rum/event", "error", "/sales", "The app could not load", ENTRY.src],
  ]);
});
