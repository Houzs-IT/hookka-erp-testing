// ---------------------------------------------------------------------------
// Stale-while-revalidate fetch cache keyed on URL, backed by localStorage.
//
// Why: every page previously did `useState + useEffect + fetch` on mount, so
// navigating between pages always showed a loading state even when the data
// hadn't changed in minutes. Users hated it — the ERP feels laggy.
//
// How: `useCachedJson(url, ttl)` returns the last-known response for that URL
// immediately (if any is stored), then kicks off a background refetch. When
// the new response lands, component state updates and the UI silently swaps
// in the fresh data. First-visit still pays the network cost; every visit
// after that feels instant.
//
// Invalidation: mutations (POST/PATCH/DELETE) must call `invalidateCache` or
// `invalidateCachePrefix` so the next read doesn't serve the stale entry
// indefinitely. The TTL is a safety net, not the primary freshness guarantee.
//
// Storage limits: localStorage is 5–10 MB per origin. A body that does not fit
// (the /production sheets are 6-12 MB) is kept in memory (memCache) and in
// IndexedDB (big-copies.ts), so it survives a reload too. Cache is an
// optimisation, not load-bearing.
// ---------------------------------------------------------------------------
import { useCallback, useEffect, useRef, useState } from "react";
import { buildTraceparent } from "./trace";
import { httpWords, humanizeError } from "./humanize-error";
import { bodyErrorText } from "./response-error";
import { NO_STALE_RUN, planStaleRetry, type StaleRun } from "./stale-refresh";
import { COPY_MAX_AGE_MS, dropBigCopies, dropBigCopy, mayHaveBigCopies, readBigCopy, saveBigCopy } from "./big-copies";
import { API_CACHE_PREFIX, dropSavedLists, onForgetApiCache } from "./local-store";
import { reportPerf } from "./fe-rum";
import { asksAgain } from "./load-failures";
import { SHOWN_AGAIN_MAX_AGE_MS, useOnShownAgain } from "./shown-again";

// Saved copies outlive a release. The name used to hold the build id, so every release emptied every
// saved list on every phone and PC, also when it changed no screen: 13 releases on 2026-12-26 meant 13
// cold starts for everybody (BUG-2026-12-26-202245). A copy is only what the screen shows until the
// server has answered. Raise the number ONLY when a new release cannot draw the old copies; a screen
// that crashes on one drops them by itself (error-boundary.tsx).
const NAMESPACE = `${API_CACHE_PREFIX}s1:`;

// Copies an older app saved under another name.
if (typeof window !== "undefined") dropSavedLists(NAMESPACE);

type CacheEntry<T> = {
  data: T;
  fetchedAt: number;
  /** The body as the server sent it, to see whether the next answer is the same. */
  text?: string;
};

function storageKey(url: string): string {
  return NAMESPACE + url;
}

/**
 * Sync read of the cached value for a URL — no network. Returns null if
 * nothing is cached. Useful for synchronous overlays (e.g. global search)
 * that need to read multiple cached lists without triggering network.
 */
export function peekCache<T>(url: string): T | null {
  return readCache<T>(url)?.data ?? null;
}

/**
 * When the saved copy of `url` was last received from the server (ms since
 * epoch), or null. A finance screen shows it as "Updated hh:mm" so an old copy
 * painted at once can never pass for today's figures. No network.
 */
export function cachedAt(url: string | null): number | null {
  return url ? readCache<unknown>(url)?.fetchedAt ?? null : null;
}

// Bodies too big for localStorage. The /production dept sheets are 6-7 MB
// decoded and the Overview ~12 MB (measured on staging 2026-10-07), over the
// ~5 MB quota, so their writes always failed and every tab switch downloaded
// them again. They are kept here instead, for the life of this browser tab
// (and in IndexedDB for the next one).
// Up to MEM_CACHE_MAX bodies are held as parsed objects, ~6 MB of heap per
// dept sheet (measured), so ~60 MB at most. Lower it if tablets run short.
const memCache = new Map<string, CacheEntry<unknown>>();
const MEM_CACHE_MAX = 9;
// Chrome allows a site about 5,000,000 characters. The lists get half of it, so
// that column, view and tab settings can always be saved. A longer body is not
// even turned into a string: it goes to memory.
const STORED_MAX_CHARS = 2_500_000;
const ENTRY_MAX_CHARS = 500_000;

// Size and age of each saved list, read once from the keys already there. The
// age sits at the end of each entry, so no body is parsed for it.
let tally: Map<string, { size: number; at: number }> | null = null;
function storedTally(): Map<string, { size: number; at: number }> {
  if (tally) return tally;
  tally = new Map();
  const ls = window.localStorage;
  for (let i = 0; i < ls.length; i++) {
    const k = ls.key(i);
    if (!k || !k.startsWith(NAMESPACE)) continue;
    const raw = ls.getItem(k) ?? "";
    const at = Number(/"fetchedAt":(\d+)\}$/.exec(raw.slice(-40))?.[1] ?? 0);
    tally.set(k, { size: raw.length, at });
  }
  return tally;
}

/** Take the saved copy of one URL off this device. */
function dropCopy(url: string): void {
  memCache.delete(url);
  forgetBig((u) => u === url);
  dropBigCopy(url);
  try {
    window.localStorage.removeItem(storageKey(url));
  } catch { /* ignore */ }
}

/** Drop the oldest saved lists until `size` more characters fit. */
function makeRoom(key: string, size: number): void {
  const saved = storedTally();
  saved.delete(key);
  let total = size;
  for (const e of saved.values()) total += e.size;
  for (const [k, e] of [...saved].sort((a, b) => a[1].at - b[1].at)) {
    if (total <= STORED_MAX_CHARS) return;
    window.localStorage.removeItem(k);
    saved.delete(k);
    total -= e.size;
  }
}

function storeEntry(key: string, text: string, at: number): boolean {
  try {
    makeRoom(key, text.length);
    try {
      window.localStorage.setItem(key, text);
    } catch {
      // Another tab filled the storage: this tab's tally cannot see its writes.
      dropSavedLists();
      storedTally().clear();
      window.localStorage.setItem(key, text);
    }
    storedTally().set(key, { size: text.length, at });
    return true;
  } catch {
    return false;
  }
}
onForgetApiCache(() => {
  memCache.clear();
  parsed.clear();
  lastBodies.clear();
  tally = null;
});

function dropMemPrefix(prefix: string): void {
  for (const k of [...memCache.keys()]) if (k.startsWith(prefix)) memCache.delete(k);
}

// One opening asks for the same copy three times (data, loading, effect). It is parsed once; after two
// seconds a new reader gets an object of its own, in case a screen changed the one it had.
const parsed = new Map<string, { raw: string; entry: CacheEntry<unknown>; at: number }>();
const PARSE_SHARED_MS = 2_000;
const DATA_START = '{"data":'.length;

function readCache<T>(url: string): CacheEntry<T> | null {
  if (typeof window === "undefined") return null;
  const mem = memCache.get(url);
  if (mem) return mem as CacheEntry<T>;
  try {
    const raw = window.localStorage.getItem(storageKey(url));
    if (!raw) return null;
    const now = Date.now();
    const seen = parsed.get(url);
    if (seen && now - seen.at < PARSE_SHARED_MS && seen.raw === raw) return seen.entry as CacheEntry<T>;
    const entry = JSON.parse(raw) as CacheEntry<T>;
    if (!entry || typeof entry.fetchedAt !== "number" || now - entry.fetchedAt > COPY_MAX_AGE_MS) return null;
    entry.text = raw.slice(DATA_START, raw.lastIndexOf(',"fetchedAt":'));
    for (const [k, p] of parsed) if (now - p.at >= PARSE_SHARED_MS) parsed.delete(k);
    parsed.set(url, { raw, entry, at: now });
    return entry;
  } catch {
    return null;
  }
}

function keepInMemory(url: string, entry: CacheEntry<unknown>): void {
  memCache.set(url, entry);
  if (memCache.size > MEM_CACHE_MAX) {
    memCache.delete(memCache.keys().next().value as string);
  }
}

function writeCache<T>(url: string, data: T): void {
  if (typeof window === "undefined") return;
  const fetchedAt = Date.now();
  justAnswered = { url, at: fetchedAt };
  memCache.delete(url);
  const last = lastBodies.get(url);
  let text = textOf(url, data);
  try {
    text ??= JSON.stringify(data);
  } catch { /* data not serialisable */ }
  if (text !== undefined && text.length <= ENTRY_MAX_CHARS
    && storeEntry(storageKey(url), `{"data":${text},"fetchedAt":${fetchedAt}}`, fetchedAt)) return;
  // Keep it in memory instead (see memCache) so a revisit still paints instantly.
  try { window.localStorage.removeItem(storageKey(url)); } catch { /* ignore */ }
  keepInMemory(url, { data, fetchedAt });
  if (last?.data === data) keepBig(url, last);
  else if (text !== undefined && text.length > ENTRY_MAX_CHARS) {
    saveBigCopy(url, { text, fetchedAt });
    bodyTexts.delete(data as object);
  }
}

/** Keep an answer, or figures worked out from answers, for the next opening (`peekCache`). */
export const keepAnswer = <T,>(url: string, data: T): void => writeCache(url, data);

/** A page's own fetch that keeps a good answer. The answer comes back as it is, a refusal too. */
export async function askAndKeep<T extends { success?: boolean }>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, init);
  const answer = (await r.json()) as T;
  if (r.ok && answer?.success) keepAnswer(url, answer);
  // No right to it any more: what was kept goes too.
  else if (r.status === 401 || r.status === 403) dropCopy(url);
  return answer;
}

/** A polled sheet: write it once per body, and catch up at a later poll when it was too soon. */
function keepBig(url: string, body: LastBody): void {
  if (body.saved || body.text.length <= ENTRY_MAX_CHARS) return;
  body.saved = saveBigCopy(url, { text: body.text, version: body.version, fetchedAt: Date.now() });
}

const bigReads = new Map<string, Promise<CacheEntry<unknown> | null>>();
/** The copy of a big list that an earlier visit left on this device, or null. */
function openBigCopy(url: string): Promise<CacheEntry<unknown> | null> {
  const held = memCache.get(url);
  if (held) return Promise.resolve(held);
  let reading = bigReads.get(url);
  if (!reading) {
    reading = readBigCopy(url)
      .then((copy) => {
        if (!copy) return null;
        const entry: CacheEntry<unknown> = { data: JSON.parse(copy.text), fetchedAt: copy.fetchedAt };
        // The server may have answered, or an edit dropped the copy, while the device was reading.
        if (bigReads.get(url) !== reading || memCache.has(url)) return memCache.get(url) ?? null;
        keepInMemory(url, entry);
        // A sheet that polls can now ask "only if it changed" instead of downloading it all again.
        if (copy.version) keepLastBody(url, { text: copy.text, data: entry.data, version: copy.version, saved: true });
        return entry;
      })
      .catch(() => null)
      .finally(() => {
        if (bigReads.get(url) === reading) bigReads.delete(url);
      });
    bigReads.set(url, reading);
  }
  return reading;
}

function forgetBig(match: (url: string) => boolean): void {
  for (const u of [...bigReads.keys()]) if (match(u)) bigReads.delete(u);
  for (const [u, body] of lastBodies) if (match(u)) body.saved = false;
}

// ---------------------------------------------------------------------------
// Cross-tab + same-tab live invalidation.
//
// Why: when the operator adds a new product / fabric / variants entry in the
// Maintenance page (often in a separate tab), the SO Create + Edit pages
// previously kept showing stale dropdowns until the user hard-refreshed.
// Recurring complaint pattern (Wei Siang May 2026 — "added new fabric in
// maintenance, not visible in SO create").
//
// Architecture:
//   1. invalidateCache / invalidateCachePrefix drop the localStorage entry
//      (existing behaviour) AND fire a notification so any mounted
//      useCachedJson hook for that URL re-fetches immediately (same tab).
//   2. They also broadcast to other tabs via BroadcastChannel — receiving
//      tabs drop their localStorage copies AND notify their hooks too.
//   3. useCachedJson subscribers register in a per-URL set; on receiving a
//      bus tick they bump their `tick` state to re-run the fetch effect.
//
// Pure additive — existing callers don't change.
// ---------------------------------------------------------------------------
/** `byTimer`: a page's own clock cleared the lists, nobody pressed or saved anything. */
type InvalidationListener = (byTimer: boolean) => void;
const invalidationListeners = new Map<string, Set<InvalidationListener>>();

function notifyInvalidation(url: string): void {
  const exact = invalidationListeners.get(url);
  if (exact) for (const cb of exact) try { cb(false); } catch { /* ignore */ }
}

function notifyInvalidationPrefix(prefix: string, byTimer: boolean): void {
  for (const [url, listeners] of invalidationListeners) {
    if (!url.startsWith(prefix)) continue;
    for (const cb of listeners) try { cb(byTimer); } catch { /* ignore */ }
  }
}

export function subscribeInvalidation(url: string, listener: InvalidationListener): () => void {
  let set = invalidationListeners.get(url);
  if (!set) {
    set = new Set();
    invalidationListeners.set(url, set);
  }
  set.add(listener);
  return () => {
    const s = invalidationListeners.get(url);
    if (!s) return;
    s.delete(listener);
    if (s.size === 0) invalidationListeners.delete(url);
  };
}

// BroadcastChannel — cross-tab notification. One name for every release: a tab
// still on the previous one must hear of an edit too.
type InvalidateMessage =
  | { kind: "url"; url: string }
  | { kind: "prefix"; prefix: string; byTimer?: boolean };

let bcast: BroadcastChannel | null = null;
if (typeof window !== "undefined" && typeof BroadcastChannel !== "undefined") {
  try {
    bcast = new BroadcastChannel("hookka-cache-bus");
    bcast.addEventListener("message", (ev) => {
      const msg = ev.data as InvalidateMessage | null;
      if (!msg || typeof msg !== "object") return;
      // Drop the localStorage entry on this tab too — sender already did it
      // on theirs. Then notify any mounted hooks on this tab to refetch.
      if (msg.kind === "url") {
        memCache.delete(msg.url);
        forgetBig((u) => u === msg.url);
        try { window.localStorage.removeItem(storageKey(msg.url)); } catch { /* ignore */ }
        notifyInvalidation(msg.url);
      } else if (msg.kind === "prefix") {
        dropMemPrefix(msg.prefix);
        forgetBig((u) => u.startsWith(msg.prefix));
        try {
          const full = storageKey(msg.prefix);
          const toRemove: string[] = [];
          for (let i = 0; i < window.localStorage.length; i++) {
            const k = window.localStorage.key(i);
            if (k && k.startsWith(full)) toRemove.push(k);
          }
          for (const k of toRemove) window.localStorage.removeItem(k);
        } catch { /* ignore */ }
        notifyInvalidationPrefix(msg.prefix, msg.byTimer === true);
      }
    });
  } catch {
    // BroadcastChannel may be blocked (rare). Same-tab path still works.
    bcast = null;
  }
}

function broadcast(msg: InvalidateMessage): void {
  if (!bcast) return;
  try { bcast.postMessage(msg); } catch { /* ignore */ }
}

export function invalidateCache(url: string): void {
  if (typeof window === "undefined") return;
  dropCopy(url);
  notifyInvalidation(url);
  broadcast({ kind: "url", url });
}

/**
 * `byTimer: true` when a clock calls this instead of a person or a save: the
 * reads it sets off are timer reads (see `poll` of useCachedJson).
 */
export function invalidateCachePrefix(prefix: string, opts?: { byTimer?: boolean }): void {
  const byTimer = opts?.byTimer === true;
  if (typeof window === "undefined") return;
  dropMemPrefix(prefix);
  forgetBig((u) => u.startsWith(prefix));
  dropBigCopies(prefix);
  try {
    const full = storageKey(prefix);
    const toRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith(full)) toRemove.push(k);
    }
    for (const k of toRemove) window.localStorage.removeItem(k);
  } catch {
    // ignore
  }
  notifyInvalidationPrefix(prefix, byTimer);
  broadcast({ kind: "prefix", prefix, byTimer });
}

// ---------------------------------------------------------------------------
// In-flight request dedup + abort.
//
// Two pages calling the same URL on the same render should NOT each fire a
// network request — they share one Promise. And when a component unmounts
// (or its URL changes) before the response lands, the old fetch should be
// cancelled, not just have its setState skipped. Without this, rapid
// route switching (e.g. /production/fab-cut → /production/fab-sew →
// /production/foam) piles slow PO queries on D1 and trips 503 throttling.
//
// Refcount semantics:
//   - First subscriber to a URL creates the entry + AbortController.
//   - Subsequent subscribers join the same Promise (refs++).
//   - Each unsubscribe decrements refs.
//   - When refs reaches 0 BEFORE the fetch resolves, we abort.
//   - Once the fetch resolves (or rejects) the entry is dropped from the
//     map regardless of refs — refcounting only governs cancellation.
// ---------------------------------------------------------------------------
type InflightEntry = {
  promise: Promise<unknown>;
  controller: AbortController;
  refs: number;
  /** Somebody is waiting for this answer, so a busy server is asked again. False: only a timer asked. */
  retries: boolean;
};
const inflight = new Map<string, InflightEntry>();

// Transient status codes worth an automatic retry. The backend returns a
// RETRIABLE 503 ("Auth service busy — please retry") when a session-verify DB
// query momentarily fails under the request burst a page fires on load — the
// dept grid alone fetches ~12 endpoints at once and, with the DB adapter's
// max:1 socket/request, one can lose the connection race (auth-middleware.ts).
// 502/504 are the CF-edge/gateway equivalents. Without a retry the server's
// documented "keep your session and retry" never happened: the fetch surfaced
// as an error and, e.g., the dept page's "due today" query 503'd every morning
// (its dueFrom=<today> snapshot key is cold on the day's first load).
const RETRIABLE_STATUS = new Set([502, 503, 504]);
// Reading and parsing a 12 MB sheet takes well under a second; a browser whose
// store hangs must not hold up the question for longer than this.
const BIG_COPY_WAIT_MS = 1_500;
let deviceTooSlow = false;
const MAX_FETCH_RETRIES = 2;
// A component that opens this soon after the answer came does not ask again. Only
// answers this open page got itself count, never a copy found on the device.
const JUST_ANSWERED_MS = 1_000;
let justAnswered = { url: "", at: 0 };
// Wait before retry 1 and 2, somewhere between the two numbers. It used to be
// 0.2-0.35 s and 0.4-0.55 s: with the database connections all taken, every open
// screen asked three times within a second and kept them taken. The wide spread
// keeps screens that failed together from coming back together.
const RETRY_WAIT_MS = [[600, 1_200], [2_500, 4_000]] as const;
// A longer Retry-After is cut to this: somebody is looking at the page.
const RETRY_AFTER_MAX_MS = 15_000;

/** The wait before retry 1 or 2. `retryAfter` is the server's header: seconds, or a date. */
export function retryWaitMs(attempt: number, retryAfter: string | null | undefined): number {
  const [least, most] = RETRY_WAIT_MS[Math.min(attempt, RETRY_WAIT_MS.length) - 1];
  const own = least + Math.random() * (most - least);
  const said = retryAfter?.trim();
  if (!said) return own;
  const asked = /^\d+$/.test(said) ? Number(said) * 1_000 : Date.parse(said) - Date.now();
  if (!(asked > own)) return own; // sooner than our own wait, in the past, or unreadable
  // The server tells everybody the same number: spread them out behind it, behind the cut too.
  return Math.min(asked, RETRY_AFTER_MAX_MS) + Math.random() * (most - least);
}

// Backoff that resolves early if the request is aborted (unmount / url change),
// so a cancelled fetch never lingers through the retry wait.
function retryDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      resolve();
    };
    const timer = globalThis.setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

// Last response body per URL, for callers that opt in with `reuseUnchanged`.
// A poll whose body is byte-identical to the previous one hands back the SAME
// parsed object, so React bails out of the re-render and every effect keyed on
// the data stays quiet. Measured on /production 2026-09-23: its 8 s poll
// re-downloaded an identical 11.8 MB body and then blocked the main thread for
// ~350 ms rebuilding rows from a "new" object that held nothing new.
// ponytail: keeps up to LAST_BODIES_MAX body strings in memory; opt-in only.
type LastBody = { text: string; data: unknown; version?: string; saved?: boolean };
const lastBodies = new Map<string, LastBody>();
const LAST_BODIES_MAX = 4;
function keepLastBody(url: string, body: LastBody): void {
  lastBodies.delete(url);
  lastBodies.set(url, body);
  if (lastBodies.size > LAST_BODIES_MAX) {
    lastBodies.delete(lastBodies.keys().next().value as string);
  }
}
// The text each body came as: saved like that instead of being built again, and
// compared with the saved copy a page opened on. A big one goes once it is saved.
const bodyTexts = new WeakMap<object, string>();
function textOf(url: string, data: unknown): string | undefined {
  const last = lastBodies.get(url);
  return last && last.data === data ? last.text : bodyTexts.get(data as object);
}
// Objects handed back unchanged — the hook skips re-writing them to
// localStorage (a full JSON.stringify for nothing; and bodies over the storage
// quota, like /production's, fail that write every time anyway).
const reusedBodies = new WeakSet<object>();
// Reported in tens: one event per 8 s poll per open tab would crowd out the
// other rows the fe-perf health page reads.
let unchangedSheetPolls = 0;

// `held` is the body whose version went out as ?ifVersion= (see joinInflight).
export async function readJsonBody<T>(r: Response, url: string, reuseUnchanged: boolean, held?: LastBody): Promise<T> {
  const text = await r.text();
  if (!reuseUnchanged) {
    const body = JSON.parse(text) as T;
    if (body && typeof body === "object") bodyTexts.set(body, text);
    return body;
  }
  const isSheet = url.startsWith("/api/production-orders?");
  // "You already have it": hand back the held body. The reply has no rows and
  // must never be shown as an empty list.
  if (held && text.length < 200 && (JSON.parse(text) as { unchanged?: unknown }).unchanged === true) {
    if (held.data && typeof held.data === "object") reusedBodies.add(held.data);
    if (isSheet && ++unchangedSheetPolls % 10 === 0) reportPerf("sheet_poll_unchanged", 10);
    return held.data as T;
  }
  if (isSheet) reportPerf("sheet_poll_kb", text.length / 1024);
  // The list's ETag is its content hash; Cloudflare may weaken it (W/).
  const version = r.headers?.get("ETag")?.replace(/^W\/|"/g, "");
  const prev = lastBodies.get(url);
  if (prev && prev.text === text) {
    if (prev.data && typeof prev.data === "object") reusedBodies.add(prev.data);
    prev.version = version;
    return prev.data as T;
  }
  const data = JSON.parse(text) as T;
  keepLastBody(url, { text, data, version });
  return data;
}

/** A read that a timer makes: never retried, the next tick asks again. */
type TimerRead = {
  /** The one before it was answered: a single miss is not worth a line at the top of the page. */
  firstMiss: boolean;
};

function joinInflight<T>(url: string, reuseUnchanged = false, extraQuery = "", timer?: TimerRead): Promise<T> {
  const existing = inflight.get(url);
  if (existing) {
    existing.refs++;
    // Somebody now waits for what a timer asked: from here on it is retried.
    if (!timer) existing.retries = true;
    return existing.promise as Promise<T>;
  }
  const controller = new AbortController();
  const entry: Omit<InflightEntry, "promise"> = { controller, refs: 1, retries: !timer };

  // Every URL routed through here is an idempotent GET (SWR reads), so an
  // automatic retry can NEVER double-apply a write — writes use raw fetch(),
  // not this path. Retry only the transient statuses above, bounded, with a
  // jittered backoff so a burst of deduped callers doesn't thunder back in
  // lockstep. Non-retriable non-2xx still throw on the first try so the caller
  // keeps its last-known-good cached data (blank-page guard, Wei Siang
  // 2026-06-04 "我的系统为什么东西空去了").
  const run = async (): Promise<T> => {
    let attempt = 0;
    const willRetry = (status: number) =>
      entry.retries && RETRIABLE_STATUS.has(status) && attempt < MAX_FETCH_RETRIES;
    asksAgain.set(controller.signal, (status) =>
      entry.retries ? willRetry(status) : timer?.firstMiss === true);
    // An earlier visit may have left this sheet on the device: with its version
    // in the question, an unchanged sheet costs 200 bytes instead of 6-12 MB.
    if (reuseUnchanged && !deviceTooSlow && !lastBodies.has(url) && mayHaveBigCopies()) {
      deviceTooSlow = await Promise.race([
        openBigCopy(url).then(() => false),
        retryDelay(BIG_COPY_WAIT_MS, controller.signal).then(() => !controller.signal.aborted),
      ]);
    }
    const plain = extraQuery ? `${url}${url.includes("?") ? "&" : "?"}${extraQuery}` : url;
    for (;;) {
      const held = reuseUnchanged ? lastBodies.get(url) : undefined;
      const ask = held?.version
        ? `${plain}${plain.includes("?") ? "&" : "?"}ifVersion=${encodeURIComponent(held.version)}`
        : plain;
      const r = await fetch(ask, {
        signal: controller.signal,
        // P6.1 — W3C Trace Context. trace_id is sticky for the page session
        // so the worker can stitch every fetch from this tab onto one trace.
        headers: { traceparent: buildTraceparent() },
      });
      if (!r.ok) {
        if (willRetry(r.status)) {
          attempt++;
          await retryDelay(retryWaitMs(attempt, r.headers?.get("Retry-After")), controller.signal);
          if (controller.signal.aborted) {
            throw new DOMException("Aborted", "AbortError");
          }
          continue;
        }
        // Treat any non-2xx as a HARD failure so the caller KEEPS its
        // last-known-good cached data instead of overwriting a populated
        // list with the parsed error body. A transient 500/503 (DB
        // connection contention under load) must never blank a page that
        // was already showing data.
        //
        // Thrown as an HttpError (not a bare Error) so the STATUS survives
        // as a number. Only the status separates "the server answered and
        // said this record is not there" (404) from "we never got an
        // answer" — and a page that cannot tell them apart prints
        // "not found" over a dead request (BUG-2026-08-13-016). The message
        // is byte-identical to the old one so humanizeError and every
        // existing caller behave exactly as before.
        throw new HttpError(r.status, url);
      }
      const j = await readJsonBody<T>(r, url, reuseUnchanged, held?.version ? held : undefined);
      // Catch-all stub guard (2026-04-26): the backend's /api/* fallback in
      // worker.ts returns `{success:true, data:[], _stub:true, path}` for
      // any unrouted endpoint. Without surfacing this, a typo'd or
      // unmounted route silently renders "no data" forever — exactly
      // the failure mode that masked the linkedPOs bug for months.
      // Warn loudly in dev so the next typo is caught immediately.
      if (
        j &&
        typeof j === "object" &&
        (j as { _stub?: unknown })._stub === true
      ) {
        console.warn(
          `[cached-fetch] STUB RESPONSE for ${url} — backend route is not mounted (returned the catch-all _stub envelope from worker.ts). Frontend will see empty data. Check the route is registered in src/api/worker.ts.`,
        );
      }
      return j;
    }
  };

  const promise: Promise<T> = run().finally(() => {
    // Drop the entry once settled — refs no longer matter after resolution.
    // Late releaseInflight() calls become no-ops. Only drop OUR entry: an
    // aborted request can settle after a newer one for this URL registered.
    if (inflight.get(url)?.promise === promise) inflight.delete(url);
  }) as Promise<T>;
  inflight.set(url, Object.assign(entry, { promise }));
  return promise;
}

function releaseInflight(url: string, own: Promise<unknown>): void {
  const entry = inflight.get(url);
  // A newer request may hold the URL by now; only our own ref is ours to drop.
  if (!entry || entry.promise !== own) return;
  entry.refs--;
  if (entry.refs <= 0) {
    entry.controller.abort();
    inflight.delete(url);
  }
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: unknown }).name;
  return name === "AbortError";
}

// ---------------------------------------------------------------------------
// A failed read is not an empty one — and only ONE failure means the record
// is actually absent.
//
// `api-client.ts` aborts every `/api/*` request at `API_TIMEOUT_MS` (30 s).
// The abort used to be swallowed here with no error set, so a consumer was
// left holding `data = null, loading = false, error = null` — a state
// indistinguishable from "the server answered, and there is nothing here".
// Eight detail pages printed "Order not found." / "Invoice not found." over
// requests that had simply been killed, and four sat on an eternal "Loading…"
// (BUG-2026-08-13-016, audit finding D3).
//
// The distinction is available by construction:
//   • HTTP 404 — the server ANSWERED. The record is genuinely absent.
//   • abort / network / 5xx / degraded body — we have NO answer. The record
//     may well exist. Never assert otherwise.
//
// `kind: "notFound"` is the ONLY value that licenses the words "not found".
// ---------------------------------------------------------------------------

/** A non-2xx response, carrying its status as a number rather than as prose. */
export class HttpError extends Error {
  readonly status: number;
  readonly url: string;
  constructor(status: number, url: string) {
    super(httpWords(status));
    this.name = "HttpError";
    this.status = status;
    this.url = url;
  }
}

export type FetchFailureKind =
  /** HTTP 404 — the server answered and said this record is not there. */
  | "notFound"
  /** The 30 s cap in api-client.ts stopped the request. Outcome unknown. */
  | "timeout"
  /** Never got a usable answer (offline, DNS, reset, unparsable body). */
  | "network"
  /** The server answered, but could not fulfil the request (5xx / other 4xx). */
  | "server"
  /** HTTP 200 carrying the unmounted-route `_stub` envelope or `success:false`. */
  | "degraded";

export type CachedFetchFailure = {
  kind: FetchFailureKind;
  /** HTTP status when there was a response; 0 when there was none. */
  status: number;
  /** Operator-safe sentence, already through `humanizeError`. */
  message: string;
};

/**
 * Turn anything thrown by `joinInflight` into a classified failure.
 *
 * NOTE on aborts: an AbortError only reaches a caller that did NOT cancel
 * itself. `releaseInflight` aborts a shared request only when its refcount
 * hits 0 — i.e. every subscriber has already unmounted and set its own
 * `cancelled` flag, and those return before this is ever called. So an abort
 * observed here is the 30 s timeout, not a cancellation.
 */
export function classifyFetchFailure(err: unknown): CachedFetchFailure {
  if (isAbortError(err)) {
    return {
      kind: "timeout",
      status: 0,
      message:
        "The server didn't respond within 30 seconds, so the request was stopped. Please try again.",
    };
  }
  const status = err instanceof HttpError ? err.status : 0;
  if (status === 404) {
    return { kind: "notFound", status, message: humanizeError(err) };
  }
  return {
    kind: status > 0 ? "server" : "network",
    status,
    message: humanizeError(err),
  };
}

/**
 * `true` when the read failed in a way that leaves the record's existence
 * UNKNOWN. Guard every "…not found" branch with this: the only failure that
 * proves absence is `kind: "notFound"`.
 */
export function isUnknownOutcome(
  failure: CachedFetchFailure | null | undefined,
): boolean {
  return failure != null && failure.kind !== "notFound";
}

// A 200-OK response can still be semantically degraded: the worker's
// catch-all returns `{success:true,data:[],_stub:true}` for an unmounted
// route, and handled backend errors return `{success:false,error}`.
// Writing either into state/cache replaces a populated list with
// emptiness — the same blank-page failure mode as a raw 500. Callers use
// this to keep last-known-good data instead of overwriting it.
//
// NOTE: a genuine empty dataset is `{success:true,data:[]}` (no _stub,
// success !== false) — that is NOT degraded and correctly renders empty.
function isDegradedResponse(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const o = raw as { _stub?: unknown; success?: unknown };
  return o._stub === true || o.success === false;
}

type UseCachedJsonResult<T> = {
  data: T | null;
  loading: boolean;
  error: string | null;
  /**
   * Set when the LAST attempt failed. `failure.kind` is what separates a
   * record the server said is absent (`"notFound"`) from a record we simply
   * could not reach — see `isUnknownOutcome`. `error` is `failure.message`
   * (kept as a plain string for existing callers).
   *
   * `null` while loading, on success, and after a silent cancellation
   * (unmount / URL change) — cancelling is not a failure.
   */
  failure: CachedFetchFailure | null;
  refresh: () => void;
  /**
   * `refresh()` for a timer that asks again anyway. Not retried when the server
   * is busy (the next tick is the retry), and a miss leaves the figures on
   * screen as they are, with no `error` or `failure`. Does nothing while a
   * request of this hook is still running.
   */
  poll: () => void;
  /** When the last read failed (ms since epoch), 0 when it was answered. Also set by a missed `poll()`. */
  failedAt: () => number;
  /**
   * True while this hook's own request has not settled. A poll checks it
   * before `refresh()`, because a refresh cancels the running request.
   */
  isFetching: () => boolean;
  /**
   * With `retryStale`: true while the server's last answer was its older copy
   * and the hook is waiting to ask again. Always false otherwise.
   */
  updating: boolean;
};

export type UseCachedJsonOptions = {
  /**
   * Re-fetch when the window regains focus (operator switches back to this
   * tab). Use for catalog endpoints where stale data manifests as missing
   * dropdown entries. Off by default — most pages don't need it.
   */
  revalidateOnFocus?: boolean;
  /**
   * When a refetch returns a body byte-identical to the last one, hand back the
   * SAME object (no new state, no re-render, no localStorage re-write). For
   * large polled payloads. Opt-in because a caller that copies `data` into
   * local editable state on change would no longer be reset by a refresh that
   * returns unchanged data.
   */
  reuseUnchanged?: boolean;
  /**
   * A snapshot endpoint (e.g. /api/accounting/dashboard) may answer with the
   * copy it had before the data changed, marked `stale` beside data, while it
   * rebuilds behind. With this on, the hook asks again on the schedule in
   * stale-refresh.ts and reports `updating` meanwhile. Off by default.
   */
  retryStale?: boolean;
  /**
   * Called at every question; what it returns ("fresh=1") goes out with that
   * question only. The answer is still kept under `url`. Pass a stable function.
   */
  askWith?: () => string;
};

// First reads of a page that is showing a saved copy meanwhile. Polls and
// refreshes are not counted, or the "Updating…" hint would blink all day.
let revalidating = 0;
const revalidatingListeners = new Set<() => void>();
function countRevalidating(by: 1 | -1): void {
  revalidating += by;
  for (const cb of revalidatingListeners) cb();
}
export function subscribeRevalidating(listener: () => void): () => void {
  revalidatingListeners.add(listener);
  return () => void revalidatingListeners.delete(listener);
}
export function isRevalidating(): boolean {
  return revalidating > 0;
}

/**
 * React hook for stale-while-revalidate JSON fetching.
 *
 * - Returns cached data immediately if any is stored for `url`.
 * - Kicks off a background fetch and updates state when the response lands.
 * - Skips the background fetch if the cached entry is younger than `ttlSec`.
 * - Pass `null` as the URL to intentionally skip the fetch (useful for
 *   routes where the id isn't known yet).
 * - Auto-refetches when another tab calls invalidateCache(prefix) for this
 *   URL via the BroadcastChannel bus. Same-tab invalidations are also
 *   delivered (so Maintenance Save → SO dropdowns refresh without a
 *   navigation).
 * - With `revalidateOnFocus: true`, also refetches whenever the window
 *   regains focus.
 *
 * `loading` is true only when there is NO cached data — so SWR hits feel
 * instant to the user without a spinner flash over stale-but-usable data.
 * Call `refresh()` to force a background refetch (e.g. pull-to-refresh).
 */
export function useCachedJson<T = unknown>(
  url: string | null,
  ttlSec: number = 300,
  options: UseCachedJsonOptions = {},
): UseCachedJsonResult<T> {
  const [data, setData] = useState<T | null>(() => {
    if (!url) return null;
    return readCache<T>(url)?.data ?? null;
  });
  const [loading, setLoading] = useState<boolean>(() => {
    if (!url) return false;
    return readCache<T>(url) === null;
  });
  const [error, setError] = useState<string | null>(null);
  const [failure, setFailure] = useState<CachedFetchFailure | null>(null);
  const [tick, setTick] = useState(0);
  const [, setConfirmed] = useState(0);
  const lastUrl = useRef<string | null>(null);
  const fetchingRef = useRef(false);
  const reuseUnchanged = options.reuseUnchanged === true;
  const retryStale = options.retryStale === true;
  const askWith = options.askWith;
  const [updating, setUpdating] = useState(false);
  const staleRun = useRef<StaleRun>(NO_STALE_RUN);
  const staleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // When the figures on screen last came from the server (0 = not yet for this
  // URL), and whether the next read is a quiet one (see useOnShownAgain below).
  const answeredAt = useRef(0);
  const quietNext = useRef(false);
  // Told that the figures changed while the kept tab was hidden: read when it is shown.
  const missed = useRef(false);
  // Who caused the next read. A person wins over a timer in the same moment.
  const askedBy = useRef<{ person: boolean; timer: boolean }>({ person: false, timer: false });
  const timerRunning = useRef(false);
  const lastMissAt = useRef(0);
  const ask = useCallback((byTimer: boolean) => {
    askedBy.current[byTimer ? "timer" : "person"] = true;
    setTick((t) => t + 1);
  }, []);

  useEffect(() => {
    const by = askedBy.current;
    askedBy.current = { person: false, timer: false };
    // A timer that cuts off a read somebody waits for takes over its retries too.
    const timed = by.timer && !by.person && lastUrl.current === url
      && (!fetchingRef.current || timerRunning.current);
    timerRunning.current = timed;
    const quiet = lastUrl.current === url && (quietNext.current || (timed && answeredAt.current > 0));
    quietNext.current = false;
    const firstMiss = quiet && lastMissAt.current === 0;
    missed.current = false;
    if (!url) {
      // Reseed state when caller passes null URL (e.g. id not yet known).
      // eslint-disable-next-line react-hooks/set-state-in-effect -- url=null reset path; pre-existing pattern, separate cleanup task
      setData(null);
      setLoading(false);
      setError(null);
      setFailure(null);
      lastUrl.current = null;
      fetchingRef.current = false;
      return;
    }

    // When the URL changes, reseed state from whatever cache we have for
    // the new URL so the component doesn't briefly paint the previous
    // URL's data.
    let opened: CacheEntry<T> | null = null;
    let fromDevice = false;
    if (lastUrl.current !== url) {
      lastUrl.current = url;
      const cached = readCache<T>(url);
      opened = cached;
      fromDevice = cached === null;
      setData(cached?.data ?? null);
      setLoading(cached === null);
      setError(null);
      setFailure(null);
      staleRun.current = NO_STALE_RUN;
      answeredAt.current = 0;
      lastMissAt.current = 0;
      // A gate or a parent asked for this very URL a moment ago and then drew this
      // component. The phone opened every sales order with the same question twice,
      // one after the other. A save drops the copy, so nothing older gets through.
      const age = justAnswered.url === url && justAnswered.at === cached?.fetchedAt ? Date.now() - justAnswered.at : -1;
      if (cached && age >= 0 && age < JUST_ANSWERED_MS && !retryStale && !askWith) {
        answeredAt.current = cached.fetchedAt;
        fetchingRef.current = false;
        return;
      }
    }

    // retryStale: after each answer, ask again while the server says it
    // served its older copy (stale-refresh.ts decides when to stop).
    const settleStale = (body: unknown) => {
      if (!retryStale) return;
      const next = planStaleRetry(staleRun.current, body);
      staleRun.current = next.run;
      setUpdating(next.retryInMs !== null);
      if (next.retryInMs !== null) {
        // eslint-disable-next-line no-restricted-syntax -- one-shot retry scheduled from a fetch callback (no hook possible here); cleared in the effect's cleanup
        staleTimer.current = setTimeout(() => {
          staleTimer.current = null;
          // Not a poll: a failed one ends the run, nothing asks after it.
          ask(false);
        }, next.retryInMs);
      }
    };

    // Stale-while-revalidate: ALWAYS fire a network refetch on mount /
    // url-change. The TTL check used to skip the refetch when the cache
    // was <ttlSec old, but that left users staring at stale empty
    // responses for up to 5 minutes whenever a backend deploy fixed a
    // 'returns empty list' bug AFTER the page had cached the empty
    // response. Recurring complaint pattern (Wei Siang Apr 2026: 'Sales
    // Orders 显示 0 但 stats 314').
    //
    // The cache is still used for instant first paint (state was seeded
    // from readCache() above) — we just no longer trust it as the final
    // word. Network roundtrip is < 1s typically; the refetch replaces
    // the cached data the moment it returns, so users never linger on
    // stale data again. ttlSec is now informational; kept for API
    // compatibility but no longer gates the refetch.
    void ttlSec;

    let cancelled = false;
    let answered = false;
    const t0 = performance.now();
    const joinedUrl = url;
    fetchingRef.current = true;
    let counted = opened !== null;
    if (counted) countRevalidating(1);
    const uncount = () => {
      if (!counted) return;
      counted = false;
      countRevalidating(-1);
    };
    const mine = joinInflight<T>(joinedUrl, reuseUnchanged, askWith?.(), timed ? { firstMiss } : undefined);
    // No quick copy: a big list may have one on this device (big-copies.ts).
    // Shown only until the server has answered, or when it cannot.
    if (fromDevice && mayHaveBigCopies()) {
      void openBigCopy(joinedUrl).then((copy) => {
        if (cancelled || answered || !copy) return;
        setData(copy.data as T);
        setLoading(false);
        if (!fetchingRef.current) return;
        counted = true;
        countRevalidating(1);
      });
    }
    mine
      .then((raw) => {
        if (cancelled) return;
        answered = true;
        lastMissAt.current = isDegradedResponse(raw) ? Date.now() : 0;
        // A quiet read that did not work out changes nothing on screen; the
        // next time the tab is shown it is tried again.
        if (quiet && isDegradedResponse(raw)) {
          missed.current = true;
          settleStale(null);
          return;
        }
        // Client-side timing — anything over 500ms gets a warn so slow
        // endpoints surface in devtools without adding a dashboard.
        const dur = Math.round(performance.now() - t0);
        if (dur >= 500) {

          console.warn(`[slow-fetch] url=${joinedUrl} dur_ms=${dur}`);
        }
        // Blank-page guard (2026-06-04): a 200-OK but degraded response
        // (unmounted-route _stub envelope, or {success:false}) must not
        // overwrite a populated cache with emptiness. If we already hold a
        // non-degraded copy, keep showing it and surface an error instead
        // of blanking the page. Only fall through to write/show the
        // degraded body when we have nothing better to show (first load).
        if (isDegradedResponse(raw)) {
          const prior = readCache<T>(joinedUrl);
          if (prior && !isDegradedResponse(prior.data)) {
            const stale = "Showing your most recent saved data while we refresh.";
            setData(prior.data);
            setError(stale);
            // Degraded, not absent. Stated so a consumer that renders a
            // "not found" branch can never reach it off the back of a
            // route that simply isn't mounted.
            setFailure({ kind: "degraded", status: 200, message: stale });
            settleStale(null);
            return;
          }
        }
        // Nothing saved to fall back on: say the server's reason, so the page
        // does not read as an empty list. The refusal is not saved.
        if ((raw as { success?: unknown } | null)?.success === false) {
          const reason = bodyErrorText(raw) || "The server could not return this list.";
          setData(raw);
          setError(reason);
          setFailure({ kind: "degraded", status: 200, message: reason });
          settleStale(null);
          return;
        }
        // Canonicalise Hono's `{ success, data }` envelope into `data` only
        // when we're confident that's what the caller wants. We DO NOT strip
        // the envelope here — callers decide how to interpret the response —
        // but we do cache the whole body so future reads match the server.
        const isObject = raw !== null && typeof raw === "object";
        if (isObject && reusedBodies.has(raw)) {
          const held = memCache.get(joinedUrl);
          if (held) held.fetchedAt = Date.now();
          const last = lastBodies.get(joinedUrl);
          if (last) keepBig(joinedUrl, last);
        } else {
          writeCache<T>(joinedUrl, raw);
        }
        // The answer is what the page already opened on: keep that object, so
        // nothing below it is worked out again. Only the captions that say how
        // old the figures are need a redraw.
        if (opened?.text !== undefined && textOf(joinedUrl, raw) === opened.text) {
          setConfirmed((n) => n + 1);
        } else {
          setData(raw);
        }
        setError(null);
        setFailure(null);
        answeredAt.current = Date.now();
        settleStale(raw);
      })
      .catch((err) => {
        // A consumer that cancelled itself (unmount / URL change) stays
        // SILENT — that is not an error, and making it noisy would be a new
        // bug. Everything that gets past this line is a real failure the
        // consumer is still mounted to see, INCLUDING the 30 s abort from
        // api-client.ts, which used to `return` here with no error set and
        // left the page claiming the record did not exist
        // (BUG-2026-08-13-016).
        if (cancelled) return;
        const f = classifyFetchFailure(err);
        lastMissAt.current = Date.now();
        // Not for this person any more, or gone: do not open on the old copy next time.
        if (f.status === 403 || f.status === 404) dropCopy(joinedUrl);
        else if (quiet) {
          missed.current = true;
          settleStale(null);
          return;
        }
        setFailure(f);
        setError(f.message);
        settleStale(null);
      })
      .finally(() => {
        uncount();
        // A cancelled run leaves the flag alone: the run that replaced it owns it now.
        if (cancelled) return;
        setLoading(false);
        fetchingRef.current = false;
      });

    return () => {
      cancelled = true;
      uncount();
      releaseInflight(joinedUrl, mine);
      // A pending stale retry dies with this run (URL change, unmount, or a
      // refetch from elsewhere — whose answer decides again).
      if (staleTimer.current) {
        clearTimeout(staleTimer.current);
        staleTimer.current = null;
      }
    };
  }, [url, ttlSec, tick, reuseUnchanged, retryStale, askWith, ask]);

  const refresh = useCallback(() => ask(false), [ask]);
  const poll = useCallback(() => {
    if (!fetchingRef.current) ask(true);
  }, [ask]);
  const failedAt = useCallback(() => lastMissAt.current, []);
  const isFetching = useCallback(() => fetchingRef.current, []);

  // A dashboard tab kept behind the others is back on screen: figures older than
  // five minutes are read again. The old ones stay until the new ones are here
  // (no loading state), and stay if the read fails. A read that never answered
  // is asked again too, as a remount did, unless this person may not see it.
  const kept = useOnShownAgain(() => {
    if (!url) return;
    if (!missed.current) {
      if (fetchingRef.current || failure?.status === 403) return;
      if (Date.now() - answeredAt.current <= SHOWN_AGAIN_MAX_AGE_MS) return;
    }
    quietNext.current = answeredAt.current > 0;
    ask(false);
  });

  // Subscribe to cache invalidations for this URL — fires when another
  // tab (or this tab's Maintenance Save) calls invalidateCache /
  // invalidateCachePrefix that matches this URL. Bumping the tick re-runs
  // the fetch effect. In a kept tab that is hidden the read waits until the tab
  // is shown: the dashboard clears its whole feed every half hour, and each
  // opened tab reads its own cut of it, all built by the server at once.
  useEffect(() => {
    if (!url) return;
    return subscribeInvalidation(url, (byTimer) => {
      if (kept?.isHidden()) missed.current = true;
      else ask(byTimer);
    });
  }, [url, kept, ask]);

  // Optional: revalidate when window regains focus. We gate on cache age
  // (>2s) so quick alt-tab roundtrips don't fire redundant requests, but
  // anything more than a momentary blur triggers a refetch.
  const revalidateOnFocus = options.revalidateOnFocus === true;
  useEffect(() => {
    if (!url || !revalidateOnFocus) return;
    if (typeof window === "undefined") return;
    const onFocus = () => {
      const cached = readCache<T>(url);
      const age = cached ? Date.now() - cached.fetchedAt : Infinity;
      if (age > 2000) ask(false);
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [url, revalidateOnFocus, ask]);

  return { data, loading, error, failure, refresh, poll, failedAt, isFetching, updating };
}

/**
 * One-shot stale-while-revalidate fetch for use outside React components
 * (e.g. inside event handlers). Returns cached data immediately if any
 * exists, and always triggers a background refetch that writes to cache.
 * Callers that need the latest value can `await` the returned promise.
 */
export async function cachedFetchJson<T = unknown>(
  url: string,
  ttlSec: number = 300,
): Promise<T | null> {
  // Always-fetch policy (matches useCachedJson SWR pattern, d8f71d2):
  // the cache is read only as a network-failure fallback. Without this,
  // a 5-min TTL kept Inventory pages on stale data after backend resets
  // (Wei Siang Apr 26 2026: cleared all completion dates in D1, frontend
  // still showed populated WIP for up to 5 min).
  void ttlSec;
  const cached = readCache<T>(url);
  try {
    const raw = await joinInflight<T>(url);
    // Same blank-page guard as useCachedJson: don't let a degraded 200
    // (unmounted-route _stub / {success:false}) replace good cached data.
    if (isDegradedResponse(raw) && cached && !isDegradedResponse(cached.data)) {
      return cached.data;
    }
    writeCache<T>(url, raw);
    return raw;
  } catch (err) {
    if (isAbortError(err)) return cached?.data ?? null;
    return cached?.data ?? null;
  }
}

// ---------------------------------------------------------------------------
// cachedFetchJsonResult — the same fetch, but the caller is TOLD when it failed.
//
// `cachedFetchJson` returns `null` on any failure (timeout, 30 s global abort,
// HTTP 500, a degraded `_stub` body). A caller that then writes `json?.data ||
// []` into state cannot tell "the server has nothing for this range" apart from
// "the request died", and every report page in this repo printed the former over
// the latter — see BUG-2026-08-13-005: Reports › Production captioned an EMPTY
// Department Efficiency table "No data available" while `/api/production-orders`
// was being killed at 30,012 ms.
//
// A report that cannot load must SAY it could not load. Use this anywhere a
// falsy/empty response is rendered as a factual statement about the business.
// ---------------------------------------------------------------------------
export type CachedFetchResult<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      error: string;
      /**
       * Why it failed. `"notFound"` is the ONLY value that means the record
       * is genuinely absent — see `isUnknownOutcome`. `error` stays the
       * report-flavoured sentence this function has always returned.
       */
      kind: FetchFailureKind;
      status: number;
      data: T | null;
    };

export async function cachedFetchJsonResult<T = unknown>(
  url: string,
): Promise<CachedFetchResult<T>> {
  const cached = readCache<T>(url);
  try {
    const raw = await joinInflight<T>(url);
    if (isDegradedResponse(raw)) {
      // A 200 that carries the unmounted-route `_stub` envelope or
      // `{success:false}` is a FAILURE, not an empty dataset. Saying so is the
      // whole point of this function — never let it render as "no data".
      const o = raw as { error?: unknown };
      return {
        ok: false,
        kind: "degraded",
        status: 200,
        // Route the backend string through the same display translator every
        // toast uses, so a constraint name or a column name can never reach an
        // operator (humanize-error.ts, owner directive 2026-06-08).
        error: humanizeError(
          typeof o.error === "string" && o.error.length > 0 ? o.error : null,
        ),
        data: cached && !isDegradedResponse(cached.data) ? cached.data : null,
      };
    }
    writeCache<T>(url, raw);
    return { ok: true, data: raw };
  } catch (err) {
    const f = classifyFetchFailure(err);
    return {
      ok: false,
      kind: f.kind,
      status: f.status,
      // The 30 s global abort in api-client.ts surfaces as an AbortError whose
      // message ("Aborted" / "signal is aborted without reason") reads clean
      // enough that humanizeError would hand it straight to the operator. Name
      // it for what it is instead — this is the exact failure that used to be
      // rendered as "No data available". Report-flavoured on purpose: this
      // function's callers are report tabs over a date range.
      error:
        f.kind === "timeout"
          ? "This report took too long to load. Narrow the date range and try again."
          : humanizeError(err, "Couldn't load this report. Please try again."),
      data: cached?.data ?? null,
    };
  }
}
