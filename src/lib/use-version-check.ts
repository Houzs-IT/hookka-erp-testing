// useVersionCheck — detect when a new deploy lands while the SPA is open.
//
// How it works:
//   1. On mount, remember the "signature" of the current page: the `src`
//      hash of the first bundled <script> tag inside index.html. Vite
//      fingerprints every chunk, so any deploy with real changes produces
//      a new hash.
//   2. Every `intervalMs`, refetch `/` (forced past the CDN with a
//      cache-buster) and parse its first script hash.
//   3. When the hash differs from the one we remembered, call `onNewVersion`
//      for each new build. Callers should use `useAutoUpdateOnNavigate` (below),
//      which reloads at a moment that disturbs nobody.
//
// Why script hash instead of a dedicated /api/version endpoint? No new
// route to deploy, works with any static-host CDN, and is self-calibrating:
// the hash is only different when the build is actually different. Vite
// guarantees stable hashing across identical builds.

import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { busy, busyAfterMove, lastUsedAt, screenIs, touchCount, watchPerson } from "./busy";
import { savesInFlight } from "./saves-in-flight";

const CHECK_EVERY_MS = 2 * 60_000;
/** Put away for this long: the app reloads as it comes back. */
const AWAY_MS = 2 * 60_000;
/** Not used for this long: the app reloads where it is. */
const IDLE_MS = 10 * 60_000;
/** No reload by itself while the page has been loaded for less than this. */
const MIN_LOAD_AGE_MS = 2 * 60 * 60_000;
/** The version already reloaded for in this tab. */
const TRIED_KEY = "hookka-version-tried";

/** The start file of the newest build seen; "" = none newer than this page. */
let newer = "";

function extractFirstScriptHash(html: string): string | null {
  // Matches <script src="/assets/index-<hash>.js"> — both the entry and
  // any preloaded module (whichever comes first).
  const m = html.match(/<script[^>]+src="[^"]*\/assets\/([^"]+)"/);
  return m ? m[1] : null;
}

export function useVersionCheck({
  intervalMs = CHECK_EVERY_MS,
  onNewVersion,
}: {
  intervalMs?: number;
  onNewVersion: () => void;
}): () => void {
  const baselineRef = useRef<string | null>(null);
  const checkRef = useRef<() => void>(() => {});
  // Latest callback in a ref: callers pass an inline arrow, and having it in
  // the effect deps restarted the poll (and its first check) every render.
  const onNewVersionRef = useRef(onNewVersion);
  useEffect(() => {
    onNewVersionRef.current = onNewVersion;
  });

  useEffect(() => {
    // Capture the baseline hash from the page that's currently running.
    const existing = Array.from(
      document.querySelectorAll<HTMLScriptElement>('script[src*="/assets/"]'),
    )
      .map((s) => {
        const m = s.src.match(/\/assets\/([^"?]+)/);
        return m ? m[1] : null;
      })
      .find((v) => Boolean(v)) as string | null;
    baselineRef.current = existing;

    let stopped = false;
    let seen = "";
    const check = async () => {
      if (stopped || document.hidden) return;
      try {
        // Cache-buster query so we always hit origin through CDN revalidation.
        const res = await fetch(`/?v=${Date.now()}`, {
          cache: "no-store",
          credentials: "same-origin",
        });
        if (!res.ok) return;
        const current = extractFirstScriptHash(await res.text());
        if (!stopped && current && current !== seen && baselineRef.current && current !== baselineRef.current) {
          seen = current;
          newer = current;
          onNewVersionRef.current();
        }
      } catch {
        // Network hiccup is fine — try again next interval.
      }
    };
    checkRef.current = () => void check();

    const id = window.setInterval(check, intervalMs);
    // Also check when the tab regains focus (user came back after a while).
    const onFocus = () => { void check(); };
    const onVisible = () => {
      if (!document.hidden) void check();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      stopped = true;
      window.clearInterval(id);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [intervalMs]);

  return useCallback(() => checkRef.current(), []);
}

/** By itself only: the page is old enough and this version was not tried. Written down before the reload. */
function mayReload(version: string): boolean {
  if (Date.now() - performance.timeOrigin < MIN_LOAD_AGE_MS) return false;
  try {
    if (sessionStorage.getItem(TRIED_KEY) === version) return false;
    sessionStorage.setItem(TRIED_KEY, version);
    return true;
  } catch {
    return false; // cannot be remembered, so it could go round and round
  }
}

/**
 * Load the new version, if this is still a moment for it. "moved" = the person has just opened another page:
 * a save on its way is waited for, and the first tap or key ends the wait.
 */
function reload(moment: "moved" | "quiet" = "moved"): void {
  const touched = touchCount();
  const attempt = () => {
    if (document.hidden || touchCount() !== touched) return;
    if (moment === "moved" && savesInFlight() > 0) return void window.setTimeout(attempt, 300);
    if (moment === "moved" ? busyAfterMove() : busy()) return;
    if (mayReload(newer)) window.location.reload();
  };
  attempt();
}

/**
 * Version check that actually lands the new deploy, at a moment that disturbs nobody: the next page
 * change, coming back after 2 minutes away, or 10 minutes without use. Never over unsaved work
 * (busy.ts), and not within 2 hours of the last load. True = a newer version is waiting: show
 * <NewVersionBar>.
 * `usedAt` tells of use that is no touch, such as a request from a phone on a stand (ms since epoch).
 * BUG-2026-09-23-184: the old one-shot "Reload?" prompt, once dismissed, left
 * the tab on old code for the rest of the day — a deployed fix (e.g. a
 * pricing fix) silently didn't reach that operator.
 */
export function useAutoUpdateOnNavigate(usedAt?: () => number): boolean {
  const { pathname } = useLocation();
  const staleRef = useRef(false);
  const backAtRef = useRef(0); // came back from being put away, and nobody has touched it since
  const [ready, setReady] = useState(false);
  const check = useVersionCheck({
    onNewVersion: () => {
      staleRef.current = true;
      setReady(true);
      if (Date.now() - backAtRef.current < 10_000) reload("quiet");
    },
  });
  useEffect(() => screenIs(pathname), [pathname]);
  useEffect(() => {
    if (staleRef.current) reload();
  }, [pathname]);
  // Look on opening and on every page change.
  useEffect(() => check(), [check, pathname]);

  useEffect(() => {
    watchPerson();
    let hiddenAt = 0;
    const onVisible = () => {
      if (document.hidden) {
        hiddenAt = Date.now();
        return;
      }
      const away = hiddenAt > 0 && Date.now() - hiddenAt >= AWAY_MS;
      watchPerson(); // the idle time starts again
      if (!away) return;
      backAtRef.current = Date.now(); // the check that runs now may still find a new version
      if (staleRef.current) reload("quiet");
    };
    const onTouch = () => {
      backAtRef.current = 0;
    };
    const id = window.setInterval(() => {
      if (staleRef.current && !document.hidden && Date.now() - Math.max(lastUsedAt(), usedAt?.() ?? 0) >= IDLE_MS) reload("quiet");
    }, 60_000);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pointerdown", onTouch, true);
    window.addEventListener("keydown", onTouch, true);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pointerdown", onTouch, true);
      window.removeEventListener("keydown", onTouch, true);
    };
  }, [usedAt]);
  return ready;
}
