// ---------------------------------------------------------------------------
// worker-weaknet-hardening.test.mjs — owner 2026-12-26 stuck-board
// (37×15s+ stalls on /worker/scan, ~100 across the worker portal).
// 1) Sticker QRs deep-link into /worker/* with no home visit, so every worker
//    chunk is fetched AT BOOT, scan first, with no weak-link gate — the open
//    moment is the best connection the phone will get.
// 2) Every worker "Loading…" over 8s grows plain words + a Retry button that
//    re-runs the page's own loader (never a full reload).
// ---------------------------------------------------------------------------
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");

test("worker shell preloads at boot on /worker paths, scan chunk first", () => {
  const pre = read("src/lib/prefetch-routes.ts");
  const fn = pre.slice(pre.indexOf("export function prefetchWorkerShell"));
  assert.ok(fn.includes('import("@/pages/worker/scan")'), "scan chunk is in the shell preload");
  assert.ok(
    fn.indexOf('worker/scan') < fn.indexOf('worker/pay'),
    "scan loads before the rest",
  );
  const shellBody = fn.slice(0, fn.indexOf("export function prefetchRoutesWhenIdle"));
  assert.ok(!shellBody.includes("linkTooWeak()"),
    "the worker shell preload must NOT skip weak links — that is exactly when it matters");
  const router = read("src/router.tsx");
  assert.match(router, /startsWith\('\/worker'\)/);
  assert.match(router, /prefetchWorkerShell\(\)/);
});

test("the 8s slow-load watchdog exists and offers Retry in the worker's words", () => {
  const c = read("src/components/worker/slow-load.tsx");
  assert.match(c, /8_000/);
  assert.match(c, /t\("load\.slow"\)/);
  assert.match(c, /t\("load\.retry"\)/);
  for (const lang of ["ms", "zh", "my"]) {
    assert.ok(read(`src/lib/worker-lang-${lang}.json`).includes('"load.slow"'), `load.slow translated (${lang})`);
  }
});

test("home, pay and history show the watchdog instead of a bare loading line", () => {
  for (const [p, retry] of [
    ["src/pages/worker/index.tsx", "refreshToday"],
    ["src/pages/worker/pay.tsx", "onRetry={again}"],
    ["src/pages/worker/history.tsx", "onRetry={again}"],
  ]) {
    const s = read(p);
    assert.ok(s.includes("WorkerSlowLoad"), `${p} uses the watchdog`);
    assert.ok(s.includes(retry), `${p} retries via ${retry}`);
  }
  // `again` asks once more (tests/worker-saved-copies.test.mjs), and another month asks by itself.
  assert.match(read("src/pages/worker/use-worker-answer.ts"), /\[path, turn, read, url\]/);
});

test("the bare pages.dev host folds onto the custom domain (stickers resolve on one host)", () => {
  const w = readFileSync(new URL("../src/api/worker.ts", import.meta.url), "utf8");
  assert.ok(w.includes('u.hostname === "hookka-erp-testing.pages.dev"'), "exact bare-domain match only");
  assert.ok(w.includes('!u.pathname.startsWith("/api/")'), "the fold spares /api/* — crons post to the bare host");
  assert.ok(w.includes('u.hostname = "erp.hookka.com"'), "redirect target is the custom domain");
  assert.match(w, /redirect\(u\.toString\(\), 308\)/);
});

test("stuck rows carry the worker's name when no dashboard user exists", () => {
  const cli = read("src/lib/fe-rum.ts");
  assert.match(cli, /who: workerWho\(\)/);
  assert.match(cli, /hookka\.worker\.me/);
  const srv = read("src/api/routes/fe-rum.ts");
  assert.ok(srv.includes('(userId || String(s.who ?? "")).slice(0, 64)'), "server falls back to the worker name");
});
