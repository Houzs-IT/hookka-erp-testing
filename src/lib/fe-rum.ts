// ---------------------------------------------------------------------------
// fe-rum.ts — Front-End Real User Monitoring.
//
// Companion to src/api/lib/observability.ts (which captures backend
// timings via the AE pipeline). This module captures FE-only signals
// that the backend never sees:
//
//   1. Unhandled JS errors        → "the page broke for this user"
//   2. Unhandled promise rejects  → "an async path silently exploded"
//   3. PerformanceObserver:
//      • longtask  (>= 50ms blocking main thread)  → "the UI froze"
//      • LCP       (Largest Contentful Paint)     → "page took forever to render"
//      • FCP       (First Contentful Paint)       → "first paint was slow"
//      • long-animation-frame, over 1 s only      → "which code froze it"
//        (lib/freeze-cause.ts; browsers without it send nothing extra)
//
// Events are batched in-memory and flushed to /api/fe-rum/event every
// FLUSH_INTERVAL_MS or on `visibilitychange` (page-hide). The worker
// route forwards to Cloudflare Analytics Engine where the /admin/health
// dashboard reads them.
//
// Privacy: we send route pathname (e.g. /sales/edit/0001) — no query
// strings, no IDs, no body text. Error messages + stack heads ARE
// included because that's the whole point.
//
// Gating: skips initialization when document.cookie has no auth marker
// (i.e. login page). FE RUM only emits for authenticated sessions so
// public traffic doesn't drown the signal.
// ---------------------------------------------------------------------------
import { freezeCause, maskPath, type FreezeCause, type LongFrame } from "./freeze-cause";

type RumEvent =
  // Why a freeze of over 1 s happened. No `who`: the code is at fault, not a person.
  | (FreezeCause & {
      kind: "freeze";
      route: string; // ids masked
      after: string; // the server answer that arrived just before, ids masked; "" when none
      ts: number;
    })
  | {
      kind: "error";
      route: string;
      msg: string;
      stack: string;
      ts: number;
    }
  | {
      kind: "perf";
      route: string;
      metric: "longtask" | "lcp" | "fcp" | "nav" | "ttfb" | (string & {});
      value: number;
      ts: number;
    }
  // Per-API-call timing. Only fired for calls that are SLOW (>3s) or
  // FAILED (non-2xx, aborted, timeout) so the AE stream doesn't drown in
  // fast-success noise. 2026-06-29: added after owner-reported "Dashboard
  // 一直 Loading" couldn't be diagnosed — the existing perf events fire only
  // on errors / paint, never on "API never returned".
  | {
      kind: "api";
      route: string;
      endpoint: string; // /api/path (no query)
      method: string;
      status: number; // 0 = aborted/timeout, otherwise HTTP status
      why?: WhyNoAnswer; // with status 0
      value: number; // ms somebody looked at the page and waited
      ts: number;
      who?: string; // see the stuck event
    }
  // Page-stuck heartbeat — fired at the 15s mark on a fresh route when the page
  // asked the server and NO /api/* call has returned 2xx, or when its own code
  // has not arrived. Captures the case where the shell rendered but data fetches
  // are all spinning ("Loading..." forever, no JS error).
  | {
      kind: "stuck";
      route: string;
      value: number; // ms elapsed since route change
      ts: number;
      /** Floor phones have no dashboard user: the worker's cached name fills
       *  the stuck row's actor column (display only, never auth). */
      who?: string;
    };

// The last few server answers, so that a freeze can say which one it came after.
const AFTER_ANSWER_MS = 2000;
let answers: { at: number; path: string }[] = [];

/** Why no answer came: the connection broke, our own time limit was reached, or the page stopped asking. */
export type WhyNoAnswer = "broken" | "late" | "left";

const queue: RumEvent[] = [];
const FLUSH_INTERVAL_MS = 10_000;
// Beacon POSTs must never outlive a flush cycle by much — telemetry is
// best-effort and a stuck beacon is worse than a lost batch.
const FLUSH_TIMEOUT_MS = 15_000;
const MAX_BATCH = 50;
let flushTimer: ReturnType<typeof setInterval> | null = null;

// Best-effort fetch — fire-and-forget, no retry. RUM is not load-bearing
// — losing 1% of events to network blips is fine. Uses keepalive so
// the request survives page navigations.
async function flush(): Promise<void> {
  if (queue.length === 0) return;
  const batch = queue.splice(0, MAX_BATCH);
  try {
    // Hard timeout. This fetch is deliberately NOT routed through
    // api-client's 30s abort budget (that patch is what reports calls, and
    // the beacon must not be reported — see reportApiCall), so without this
    // it had no timeout at all and could sit open indefinitely on a flaky
    // factory network.
    await fetch(RUM_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ events: batch }),
      signal: AbortSignal.timeout(FLUSH_TIMEOUT_MS),
      // keepalive lets the browser finish the POST even after the
      // page unloads — without it, fire-on-visibilitychange would
      // drop the last batch on every nav.
      keepalive: true,
      credentials: "include",
    });
  } catch {
    // Swallow — RUM is best-effort. Putting the events back on the
    // queue could loop forever if the network is genuinely down, so
    // we just drop them.
  }
}

function pushEvent(ev: RumEvent): void {
  queue.push(ev);
  // Defensive cap — prevent unbounded growth if flushes start failing.
  if (queue.length > MAX_BATCH * 4) queue.splice(0, queue.length - MAX_BATCH * 4);
}

// -- Per-API-call telemetry --------------------------------------------------
// Threshold above which a successful call is still reported as "slow"
// (slow user experience, not an error). Below this, fast successes are
// dropped to keep the AE stream signal-rich.
const API_SLOW_MS = 3000;

// One file of a scanned batch read by the AI: held open 10 to 60 s on purpose
// while the list shows its progress (scan-queue-client.ts). Nobody waits on it.
const FILE_BEING_READ = /^\/api\/scan-queue\/batch\/[^/]+\/work$/;

// The beacon's own path. Reporting it would feed the queue with events about
// emptying the queue — see reportApiCall.
const RUM_ENDPOINT = "/api/fe-rum/event";

// api-client.ts aborts at 30s. Anything materially past that did not spend the
// time on the wire — it spent it in a frozen tab (phone screen lock). 60s gives
// generous slack for slow abort settling while still excluding sleep artifacts.
const MAX_PLAUSIBLE_CALL_MS = 60_000;

/** One measured time of a screen step; p50 / p95 per (route, metric) show on
 *  the health page (/api/admin/health/fe-perf). */
export function reportPerf(metric: string, value: number): void {
  if (!Number.isFinite(value) || value < 0 || value > 120_000) return;
  pushEvent({ kind: "perf", route: currentRoute(), metric: metric.slice(0, 32), value: Math.round(value), ts: Date.now() });
}

/**
 * Record one /api/* call's timing. Called by src/lib/api-client.ts after
 * each fetch resolves (or aborts/times out). Filters out fast successes
 * — only emits when slow OR failed so the /admin/health "Slow APIs"
 * panel surfaces actionable rows, not 10k/min noise.
 */
export function reportApiCall(opts: {
  endpoint: string; // /api/path (strip query)
  method: string; // GET / POST / etc
  status: number; // HTTP status or 0 for aborted/timeout
  duration: number; // ms
  why?: WhyNoAnswer;
}): void {
  const { endpoint, method, status, duration, why } = opts;

  // 1. NEVER report the telemetry beacon's own POST.
  //
  // api-client.ts patches window.fetch and calls reportApiCall() for every
  // /api/* request — including this module's own flush() to /api/fe-rum/event.
  // That is a feedback loop: the beacon posts, the patch reports the beacon as
  // slow/failed, that lands in the queue, the next flush posts it, and so on.
  // On 2026-08-01 /api/fe-rum/event was the single worst "endpoint" on the
  // health dashboard (92 hits, p95 299s) — almost entirely self-inflicted, and
  // it crowded out the real slow endpoints it exists to surface.
  if (endpoint === RUM_ENDPOINT) return;

  if (status > 0) answers = [...answers, { at: performance.now(), path: maskPath(endpoint) }].slice(-10);

  // 2. Drop durations that span a tab suspension.
  //
  // On worker phones the tab is frozen when the screen locks. performance.now()
  // keeps advancing in wall-clock, so a fetch that was in flight at lock time
  // settles on wake with a "duration" of hours — 7,692,593ms (2h08m) was the
  // observed max, despite api-client aborting at 30s. Those samples are not
  // latency, they are sleep, and they were dominating p95/max on the dashboard.
  //
  // Anything beyond the client abort budget (+ generous slack) cannot be a real
  // request, so it is dropped rather than clamped: a clamped value would still
  // read as "a 40s request happened", which is a different lie.
  if (duration > MAX_PLAUSIBLE_CALL_MS) return;

  // Any answer proves the page is not waiting, a fast one too, and a refusal as well: a
  // wrong password on the sign-in page is no "stuck for 15 seconds". Only no answer or a
  // broken server leaves it waiting. Marked before fast calls are dropped below (BUG-2026-12-25-958).
  if (status >= 200 && status < 500) markRouteAlive();

  // Nobody waits in front of a locked phone or another tab.
  const now = performance.now();
  const seen = lookedAtFor(now - duration, now);
  const slow = seen >= API_SLOW_MS && !FILE_BEING_READ.test(endpoint);
  // A request the page stopped, or that ended while nobody looked, is not a failure.
  const failed = status >= 400 || (status === 0 && why !== "left" && seen >= duration - 1);
  if (!slow && !failed) return;
  pushEvent({
    kind: "api",
    route: currentRoute(),
    endpoint: endpoint.slice(0, 200),
    method: (method || "GET").toUpperCase().slice(0, 8),
    status,
    ...(status === 0 && why ? { why } : {}),
    value: Math.round(seen),
    ts: Date.now(),
    who: workerWho(),
  });
}

// -- Page-stuck detector -----------------------------------------------------
// Tracks: did any /api/* call succeed on this route within STUCK_TIMEOUT_MS
// of arriving? If not, emit a "stuck" event so the dashboard can show
// "user X on /dashboard was stuck for 15s, slow endpoints: ...". Called
// after every SPA navigation (history.pushState / popstate / initial load).
//
// Two things are not "stuck" (BUG-2026-12-26-205220): a page that asks the server nothing
// (the sign-in pages), and a page nobody is looking at (screen locked, other
// tab in front), whose clock waits until it is back in front.
const STUCK_TIMEOUT_MS = 15_000;
let stuckTimer: ReturnType<typeof setTimeout> | null = null;
let stuckRoute = "";
let stuckStartMs = 0;
let waiting = false; // no answer yet on the page that is open
let asked = false; // that page has asked the server for something

/** Called by api-client.ts as each /api/* request leaves. */
export function reportApiStart(endpoint: string): void {
  if (endpoint !== RUM_ENDPOINT) asked = true;
}

const hidden = (): boolean => typeof document !== "undefined" && document.visibilityState === "hidden";

// When the page went out of sight (performance.now() clock); the last one is still open while it is hidden.
let outOfSight: { from: number; to: number }[] = [];
function noteSight(at: number): void {
  const last = outOfSight[outOfSight.length - 1];
  if (hidden()) {
    if (!last || last.to !== Infinity) outOfSight = [...outOfSight, { from: at, to: Infinity }].slice(-20);
  } else if (last?.to === Infinity) last.to = at;
}
/** How long the page was in front before it was first hidden, of a request that ran from `start` to `end`. */
function lookedAtFor(start: number, end: number): number {
  const away = outOfSight.find((h) => h.to > start && h.from < end);
  return away ? Math.max(0, away.from - start) : end - start;
}
/** The page's own code is still on its way: the router shows its placeholder. */
const codeMissing = (): boolean => typeof document !== "undefined" && document.querySelector("[data-page-loading]") !== null;

function stopStuckTimer(): void {
  if (stuckTimer) clearTimeout(stuckTimer);
  stuckTimer = null;
}
function markRouteAlive(): void {
  waiting = false;
  stopStuckTimer();
}
function armStuckTimer(): void {
  stuckRoute = currentRoute();
  waiting = true;
  asked = false;
  startStuckTimer();
}
function startStuckTimer(): void {
  // Cancel any pending timer first — route changed mid-flight.
  stopStuckTimer();
  if (!waiting || hidden()) return;
  stuckStartMs = performance.now();
  // eslint-disable-next-line no-restricted-syntax -- plain module, not a component; stuck-route timer is cleared on route change
  stuckTimer = setTimeout(() => {
    waiting = false;
    // Only emit if still on the same route. If user navigated away while
    // the timer was running, the original route was abandoned, not stuck.
    if (currentRoute() !== stuckRoute || !(asked || codeMissing())) {
      stuckTimer = null;
      return;
    }
    pushEvent({
      kind: "stuck",
      route: stuckRoute,
      value: Math.round(performance.now() - stuckStartMs),
      ts: Date.now(),
      who: workerWho(),
    });
    stuckTimer = null;
  }, STUCK_TIMEOUT_MS);
}

// Floor phones carry no dashboard session, so their stuck rows landed with a
// blank user and the board could not say WHOSE phone suffers. The worker's own
// cached name (WorkerLayout's hookka.worker.me, set at worker login) fills the
// actor column — telemetry display only, never auth.
function workerWho(): string | undefined {
  try {
    const raw = localStorage.getItem("hookka.worker.me");
    if (!raw) return undefined;
    const name = (JSON.parse(raw) as { name?: string }).name;
    return name ? `worker:${name}`.slice(0, 60) : undefined;
  } catch {
    return undefined;
  }
}

function currentRoute(): string {
  try {
    return window.location.pathname || "/";
  } catch {
    return "/";
  }
}

// Which page was open when. A long task is reported after it ends, and by then
// the user may already be on the next page (BUG-2026-12-25-958).
export type RouteVisit = { at: number; route: string };
const ROUTE_LOG_MAX = 20;
let routeLog: RouteVisit[] = [];

/** The page open at `t` (ms, performance.now() clock); null when not known. */
export function routeAt(log: readonly RouteVisit[], t: number): string | null {
  for (let i = log.length - 1; i >= 0; i--) if (log[i].at <= t) return log[i].route;
  return null;
}

/** Call after every URL change. False when only the query changed. */
function noteRoute(at: number): boolean {
  const route = currentRoute();
  if (routeLog.length > 0 && routeLog[routeLog.length - 1].route === route) return false;
  routeLog = [...routeLog, { at, route }].slice(-ROUTE_LOG_MAX);
  return true;
}

// PerformanceObserver wires that emit a "perf" event per observation.
// Each metric is registered as a separate observer so a failure in one
// (e.g. browser doesn't support that entry type) doesn't kill the
// others.
function observeMetric(
  type: string,
  buildEvent: (entry: PerformanceEntry) => RumEvent | null,
): void {
  try {
    // buffered: true so any entries collected BEFORE we attached (e.g.
    // first-paint that happened during React hydration) still flow.
    const po = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const ev = buildEvent(entry);
        if (ev) pushEvent(ev);
      }
    });
    po.observe({ type, buffered: true });
  } catch {
    // browser support gap — quietly skip
  }
}

// SPA navigation timing — fills the gap between initial-page-load
// PerformanceTiming and per-component metrics. React Router uses
// history.pushState() / popstate to swap routes without firing a real
// navigation event, so the browser's `navigation` PerformanceObserver
// only ever sees the FIRST page load. Every subsequent click between
// modules (Sales → Production → Invoices → …) was invisible.
//
// Fix: patch pushState + replaceState + listen for popstate, mark t0
// on every URL change, then measure t-to-idle via two
// requestAnimationFrame chained with a 0ms setTimeout. Two rAFs let
// React commit + paint; the setTimeout drains microtasks (state
// updates that fire after paint). Far from perfect but a useful
// "click to first stable frame" approximation, comparable across
// routes.
//
// Emitted as a regular `fe_perf` event with metric=spa_nav so it
// shows up in the existing /admin/health "Front-End perf" panel
// alongside longtask / LCP / FCP. Operator scans by P95 to find slow
// routes ("/payroll spa_nav P95 4800ms? something's wrong").
let navStartMs: number | null = null;
let navStartRoute = "/";
function markNavStart(): void {
  navStartMs = performance.now();
  navStartRoute = currentRoute();
}
function flushNav(): void {
  if (navStartMs == null) return;
  const route = currentRoute();
  // Only emit if the route actually changed — pushState with the same
  // URL (filter/search state) is not a real navigation and would
  // pollute the histogram.
  if (route === navStartRoute) {
    navStartMs = null;
    return;
  }
  const start = navStartMs;
  navStartMs = null;
  // Wait for paint + microtask drain.
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      // Module-init utility, not a React component — useTimeout doesn't apply.
      // eslint-disable-next-line no-restricted-syntax
      setTimeout(() => {
        const duration = Math.round(performance.now() - start);
        // Sanity bound — anything > 30s is a stuck tab / debugger
        // pause, not a real measurement.
        if (duration > 0 && duration < 30_000) {
          pushEvent({
            kind: "perf",
            route,
            metric: "nav", // reuse "nav" bucket so it groups in FE perf panel
            value: duration,
            ts: Date.now(),
          });
        }
      }, 0);
    });
  });
}
function installSpaNavTiming(): void {
  if (typeof window === "undefined") return;
  // Patch history methods. Wrap so we don't break the React Router /
  // history library that calls them; we only ADD instrumentation.
  const _push = history.pushState.bind(history);
  const _replace = history.replaceState.bind(history);
  history.pushState = function (...args: Parameters<typeof history.pushState>) {
    markNavStart();
    const r = _push(...args);
    // pushState updates location synchronously, so flushNav can read
    // the new route immediately on the next microtask.
    const moved = noteRoute(performance.now());
    queueMicrotask(() => {
      flushNav();
      // A filter written into the URL is the same page: do not start over.
      if (moved) armStuckTimer();
    });
    return r;
  };
  history.replaceState = function (
    ...args: Parameters<typeof history.replaceState>
  ) {
    markNavStart();
    const r = _replace(...args);
    const moved = noteRoute(performance.now());
    queueMicrotask(() => {
      flushNav();
      // A filter written into the URL is the same page: do not start over.
      if (moved) armStuckTimer();
    });
    return r;
  };
  // Browser back/forward → popstate, route already changed when this
  // fires so markNavStart sees the OLD route. We work around by
  // capturing t0 BEFORE the browser updates location: the navigate
  // listener (which fires before popstate) is `pagehide`/`unload` —
  // neither is reliable for SPA back. Practical compromise: on
  // popstate, mark start = now MINUS a small fudge factor for the
  // browser's URL-swap work. Slightly under-counts back/forward but
  // catches the slow rebound renders.
  window.addEventListener("popstate", () => {
    navStartMs = performance.now() - 1; // 1ms fudge
    navStartRoute = "__popstate__"; // force flushNav to emit (different route)
    const moved = noteRoute(performance.now());
    queueMicrotask(() => {
      flushNav();
      if (moved) armStuckTimer();
    });
  });
  // Arm the timer for the INITIAL page load too — the cold open is
  // where Dashboard-blank is most often reported.
  armStuckTimer();
}

// The first 4 lines of a stack are enough to find the place; all of it would balloon the AE blob.
const errorEvent = (msg: string, stack: string): RumEvent => ({
  kind: "error",
  route: currentRoute(),
  msg: msg.slice(0, 200),
  stack: stack.split("\n").slice(0, 4).join(" | ").slice(0, 400),
  ts: Date.now(),
});

/** Chrome's own "Translate" is on: it replaces React's text, a known way to break a screen (insertBefore / removeChild). */
const translated = (): boolean => typeof document !== "undefined" && /\btranslated-(ltr|rtl)\b/.test(document.documentElement?.className ?? "");

/**
 * A page that broke without the browser saying so: React catches the crash behind "Something went wrong",
 * and a missing build file may end in a reload. Neither reaches the listeners below. Sent at once, since a
 * reload may follow.
 */
export function reportPageBroken(what: string, err?: unknown, place = ""): void {
  const e = err instanceof Error ? err : null;
  pushEvent(errorEvent(`${translated() ? "[page translated] " : ""}${e ? `${what}: ${e.message}` : what}`, e?.stack ?? place));
  void flush();
}

/**
 * Initialise FE RUM. Idempotent — safe to call multiple times; second
 * call no-ops.
 *
 * Call once from `src/main.tsx`, after initMonitoring(). Order matters
 * because monitoring.ts also installs window error handlers; we want
 * both to fire (Sentry path captures the full payload, RUM path
 * captures the aggregate counter).
 */
let inited = false;
export function initFeRum(): void {
  if (inited) return;
  if (typeof window === "undefined") return;
  inited = true;
  noteRoute(0); // the first page, open since the start of the clock

  // Unhandled errors.
  window.addEventListener("error", (ev) => {
    const err = ev.error;
    const msg =
      (err instanceof Error ? err.message : null) ?? ev.message ?? "Error";
    const stack = err instanceof Error && err.stack ? err.stack : "";
    pushEvent(errorEvent(String(msg), stack));
  });

  // Unhandled promise rejections — async errors that no .catch() saw.
  window.addEventListener("unhandledrejection", (ev) => {
    const reason = ev.reason;
    const msg =
      reason instanceof Error
        ? reason.message
        : typeof reason === "string"
          ? reason
          : "UnhandledRejection";
    const stack =
      reason instanceof Error && reason.stack ? reason.stack : "";
    pushEvent(errorEvent(String(msg), stack));
  });

  // A print window stops the page for as long as the person looks at it. That is not a
  // freeze: it made the sticker pages the "slowest" of the day (24 s).
  let printFrom = -1;
  let printTo = -1;
  window.addEventListener("beforeprint", () => { printFrom = performance.now(); printTo = Infinity; });
  window.addEventListener("afterprint", () => { printTo = performance.now(); });

  // A message box (alert, confirm, prompt) also stops the page until it is answered, and the
  // browser counts that wait as a long task. Only the wait is taken off, not the work around it.
  let boxes: Array<[from: number, to: number]> = [];
  for (const name of ["alert", "confirm", "prompt"] as const) {
    const ask = window[name] as ((...args: string[]) => unknown) | undefined;
    if (typeof ask !== "function") continue;
    (window as unknown as Record<string, unknown>)[name] = (...args: string[]) => {
      const from = performance.now();
      try {
        return ask.apply(window, args);
      } finally {
        boxes = [...boxes, [from, performance.now()] as [number, number]].slice(-20);
      }
    };
  }
  const boxWait = (start: number, end: number) =>
    boxes.reduce((sum, [from, to]) => sum + Math.max(0, Math.min(to, end) - Math.max(from, start)), 0);

  // longtask: any task that blocked the main thread for >= 50ms. This
  // is the FE equivalent of "the API was slow" — the user sees a frozen
  // page. We capture duration so the dashboard can show "this route
  // froze N times for an average of X ms".
  observeMetric("longtask", (entry) => {
    const end = entry.startTime + entry.duration;
    if (printFrom >= 0 && entry.startTime <= printTo && end >= printFrom) return null;
    const waited = boxWait(entry.startTime, end);
    if (waited > 0 && entry.duration - waited < 50) return null;
    return {
      kind: "perf",
      route: routeAt(routeLog, entry.startTime) ?? currentRoute(),
      metric: "longtask",
      value: Math.round(entry.duration - waited),
      ts: Date.now(),
    };
  });

  // The same freeze as the browser's animation frame sees it, with the script that ran.
  // Chromium only; asked first, so other browsers do nothing at all.
  if (typeof PerformanceObserver !== "undefined" && PerformanceObserver.supportedEntryTypes?.includes("long-animation-frame")) {
    observeMetric("long-animation-frame", (entry) => {
      const frame = entry as unknown as LongFrame;
      const end = frame.startTime + frame.duration;
      if (printFrom >= 0 && frame.startTime <= printTo && end >= printFrom) return null;
      const cause = freezeCause(frame, window.location.origin, boxWait(frame.startTime, end));
      if (!cause) return null;
      let after = "";
      for (const a of answers) if (a.at <= frame.startTime + 50 && a.at >= frame.startTime - AFTER_ANSWER_MS) after = a.path;
      return {
        kind: "freeze",
        route: maskPath(routeAt(routeLog, frame.startTime) ?? currentRoute()),
        ...cause,
        after,
        ts: Date.now(),
      };
    });
  }

  // LCP — Largest Contentful Paint. The classic Core Web Vital. The
  // observer fires multiple times as larger elements paint; we report
  // EVERY observation and let the dashboard compute P95 across them.
  observeMetric("largest-contentful-paint", (entry) => ({
    kind: "perf",
    route: currentRoute(),
    metric: "lcp",
    value: Math.round(entry.startTime),
    ts: Date.now(),
  }));

  // FCP — First Contentful Paint. Single observation per page.
  observeMetric("paint", (entry) => {
    if (entry.name !== "first-contentful-paint") return null;
    return {
      kind: "perf",
      route: currentRoute(),
      metric: "fcp",
      value: Math.round(entry.startTime),
      ts: Date.now(),
    };
  });

  // Navigation timing — overall load duration + TTFB. One observation
  // per page load; we split into two events (nav + ttfb) so the
  // dashboard can chart them independently.
  observeMetric("navigation", (entry) => {
    const nav = entry as PerformanceNavigationTiming;
    pushEvent({
      kind: "perf",
      route: currentRoute(),
      metric: "ttfb",
      value: Math.round(nav.responseStart),
      ts: Date.now(),
    });
    return {
      kind: "perf",
      route: currentRoute(),
      metric: "nav",
      value: Math.round(nav.loadEventEnd || nav.domContentLoadedEventEnd),
      ts: Date.now(),
    };
  });

  // SPA route-change timing. Patches history.pushState/replaceState +
  // listens to popstate to measure "click to stable frame" duration.
  // Emits as a regular fe_perf event so it surfaces in the existing
  // "Front-End perf" panel under metric=nav (alongside the initial
  // full-page-load nav timing).
  installSpaNavTiming();

  // Periodic flush. Don't use setInterval inside a worker context —
  // RUM is browser-only. Module-init utility, not a React component
  // — useInterval doesn't apply (and would require a host component).
  // eslint-disable-next-line no-restricted-syntax
  flushTimer = setInterval(() => {
    void flush();
  }, FLUSH_INTERVAL_MS);

  // Flush on page-hide so we don't lose events that arrived in the
  // last bucket before navigation/close.
  outOfSight = [];
  noteSight(0); // opened behind another tab
  window.addEventListener("visibilitychange", () => {
    noteSight(performance.now());
    if (hidden()) void flush();
    startStuckTimer(); // stops it while hidden, starts it over on return
  });
  window.addEventListener("pagehide", () => {
    void flush();
  });
}

/**
 * Tear down — only for tests / hot-reload. Production code never calls.
 */
export function _stopFeRumForTests(): void {
  if (flushTimer) clearInterval(flushTimer);
  flushTimer = null;
  inited = false;
  queue.length = 0;
  routeLog = [];
  answers = [];
  markRouteAlive();
}
