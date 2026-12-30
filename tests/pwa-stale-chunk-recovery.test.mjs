// ---------------------------------------------------------------------------
// pwa-stale-chunk-recovery.test.mjs — the boot-time stale-chunk recovery in
// main.tsx (fix 2026-08-01; the steps moved to src/lib/missing-file.ts). main.tsx
// is the ONLY recovery path that runs when the failing chunk is one the error
// screens never see.
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const main = readFileSync(resolve(process.cwd(), "src/main.tsx"), "utf8");
const sw = readFileSync(resolve(process.cwd(), "public/sw.js"), "utf8");
const boundary = readFileSync(
  resolve(process.cwd(), "src/components/ui/error-boundary.tsx"),
  "utf8",
);

// What the recovery does is run for real in missing-file-recovery.test.mjs.
test("main.tsx hands every failed load to the shared recovery", () => {
  assert.match(main, /addEventListener\('vite:preloadError'[\s\S]*?onPreloadError\(event\.payload\)/);
});

test("the recovery budget is cleared where a SUCCESSFUL run can observe it", () => {
  // It used to be cleared inside ErrorFallback via `if (!error) removeItem(...)`
  // — a component only ever mounted BY a crash, so `error` is never null and the
  // effect never fired. The budget only incremented, and after two recoveries in
  // one session every later stale chunk went straight to "Something went wrong"
  // (owner hit exactly that on the second deploy of 2026-08-01).
  assert.doesNotMatch(
    boundary,
    /if \(!error\)\s*\{?\s*sessionStorage\.removeItem/,
    "ErrorFallback cannot clear the budget — it only renders when there IS an error",
  );
  // main.tsx clears both keys once the app has been alive long enough that a
  // stale chunk (which fails at boot or at a lazy route load) would have fired,
  // and not while one is still being waited for.
  assert.match(main, /setTimeout\(\(\)\s*=>\s*\{[\s\S]*?!recovering\(\)[\s\S]*?removeItem\(ATTEMPTS_KEY\)[\s\S]*?removeItem\(RELOADED_AT_KEY\)[\s\S]*?\}, *10_000\)/);
});

// ── The precache must never compete with the boot (2026-08-02) ──────────────
//
// Every deploy looked like a multi-minute outage: the SW installed, fired 60
// parallel asset downloads, and skipWaiting handed the still-booting page to
// it — so the app's own entry chunks queued behind the precache and arrived
// minutes late. No failed request, no console error, just a splash that hung
// and then, once the precache drained, worked perfectly. Both halves are
// pinned here because either one alone brings the stall back.
test("the SW does not start the heavy precache during install", () => {
  const install = sw.slice(sw.indexOf("addEventListener('install'"));
  const body = install.slice(0, install.indexOf("addEventListener('activate'"));
  assert.doesNotMatch(
    body,
    /precacheBuildAssets\(/,
    "install must not kick off the precache — it runs while a page is booting",
  );
});

test("the precache is client-triggered and concurrency-limited", () => {
  assert.match(sw, /PRECACHE_ASSETS/, "no client trigger");
  assert.match(sw, /const PARALLEL = \d+/, "no concurrency cap");
  const cap = Number(/const PARALLEL = (\d+)/.exec(sw)[1]);
  assert.ok(cap > 0 && cap <= 6, `concurrency ${cap} is not a cap`);
  assert.doesNotMatch(
    sw,
    /Promise\.allSettled\(\s*list\.map/,
    "the all-at-once precache is back",
  );
});

test("the app asks for the precache only after it has been running", () => {
  assert.match(main, /postMessage\('PRECACHE_ASSETS'\)/);
  // It must sit inside the delayed block, not at module scope.
  const idx = main.indexOf("PRECACHE_ASSETS");
  const delayed = main.lastIndexOf("setTimeout(", idx);
  assert.ok(delayed > 0 && idx - delayed < 1200, "precache trigger is not deferred");
});
