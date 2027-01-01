// ---------------------------------------------------------------------------
// Global fetch interceptor — runs once at app boot (imported from main.tsx).
//
// Sprint 7: dashboard auth migrated from `Authorization: Bearer <token>`
// (read from localStorage) to a HttpOnly `hookka_session` cookie set by
// the server on login + a non-HttpOnly `hookka_csrf` cookie that this
// interceptor echoes as `X-CSRF-Token` on mutating requests. The browser
// auto-attaches the session cookie when we set `credentials: 'include'`,
// so there's nothing to inject for GET reads.
//
// Every page in this repo calls `fetch("/api/...")` directly. Rather than
// rewrite every call site, we monkey-patch `window.fetch` so that:
//
//   • Any same-origin request to `/api/*` runs with `credentials: 'include'`
//     so the auth + CSRF cookies travel.
//   • POST/PUT/PATCH/DELETE requests get `X-CSRF-Token: <hookka_csrf>`
//     pulled from `document.cookie` (unless the caller already set the
//     header explicitly).
//   • A 401 response clears the cached user blob and bounces the user to
//     `/login` (unless they are already on it).
//
// Public endpoints (`/api/auth/login`, `/api/auth/logout`, `/api/health`)
// also pass through the cookie / CSRF treatment — the backend ignores
// them where appropriate. Worker portal calls (`/api/worker-auth/*` and
// its sibling routes) keep using their own `x-worker-token` header; the
// CSRF header added here is harmless to them (the worker middleware
// doesn't read it).
// ---------------------------------------------------------------------------
import { clearAuth } from "./auth";
import { readCsrfCookie, CSRF_HEADER_NAME } from "./csrf";
import { reportApiCall, reportApiStart } from "./fe-rum";
import { isNoAnswer, noAnswerWords } from "./humanize-error";
import { invalidateCachePrefix } from "./cached-fetch";
import { noteRead } from "./load-failures";
import { saveEnded, saveStarted } from "./saves-in-flight";
import { uploadInvalidationPrefixes } from "./upload-cache-invalidation";
import { API_TIMEOUT_MS, apiTimeoutMs } from "./api-timeout";
import { askRead, askSave } from "./unanswered-read";
import { askThrough, isRefusal, readAfterOpening, saveWasRefused } from "../components/system-upgrade/state";

const originalFetch = window.fetch.bind(window);
askThrough(originalFetch);

/** Sent by the app on its own: nobody pressed anything. */
const BACKGROUND = /^\/api\/(fe-rum|presence)\b/;

const CSRF_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

// Hard cap on how long any /api/* request can hang before we abort + report
// it as a timeout. 30s is well past the human "this is broken" threshold
// (typical complaint kicks in at 5-8s) but short enough that a stuck call
// doesn't tie up the connection slot forever. Recovery: the page surfaces
// a fetch error, the user retries / refreshes. Without this cap the call
// hangs indefinitely and never shows up in observability.
// Files and photos get longer: api-timeout.ts.
// OCR calls legitimately run past 30s; they bring their own timeout or sweeper (BUG-2026-10-19-334).
// The Board Report's first build of a month reads a dozen uncached reports in one call (2026-11-10).
// The Cash Flow forecast and the Forecast Balance Sheet, when built afresh, read
// a dozen agings (measured 55–105 s on prod 2026-11-23); their copy is kept on
// the server, so only a first build waits that long (owner 「看没有forecast了？」).
// An in-app Approve of an AI change runs the ERP's own write (a PO, a sales
// order with its production orders) — cutting it off at 30 s would leave the
// person unsure whether it ran (review 2026-12-15). The same for Approve all /
// selected and for a stand-in's Approve (owner 2026-12-22: a large batch import
// showed "signal is aborted without reason").
export const NO_TIMEOUT_PATH = /^\/api\/(scan-queue\/batch\/[^/]+\/work|scan-po\/extract|scan-supplier\/extract|reports\/board(\/part)?|accounting\/cashflow-forecast|accounting\/bs-forecast|mcp-admin\/me\/(approvals\/bulk|approvals\/[^/]+\/(approve|continue|retry|repropose-remaining)|delegated\/[^/]+\/approve))$/;

function pathOf(url: string): string {
  try {
    if (url.startsWith("/")) return url.split(/[?#]/)[0];
    return new URL(url, window.location.origin).pathname;
  } catch {
    return url.split(/[?#]/)[0].slice(0, 200);
  }
}

function isApiRequest(url: string): boolean {
  // Support relative ("/api/...") and absolute URLs that target the same
  // origin's API.
  if (url.startsWith("/api/")) return true;
  try {
    const u = new URL(url, window.location.origin);
    return (
      u.origin === window.location.origin && u.pathname.startsWith("/api/")
    );
  } catch {
    return false;
  }
}

function methodOf(input: RequestInfo | URL, init?: RequestInit): string {
  const m =
    init?.method ??
    (input instanceof Request ? input.method : undefined) ??
    "GET";
  return m.toUpperCase();
}

window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;

  let nextInit = init;
  // Composed timeout controller — fires AbortController.abort() at the limit so
  // a stuck call resolves as a TypeError instead of hanging forever. If the
  // caller passed their own signal, chain it (caller-abort still wins).
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  let aborted = false;
  let abortBody: (() => void) | null = null;
  if (isApiRequest(url)) {
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    // CSRF on mutating methods. Don't clobber an explicitly-supplied header.
    const method = methodOf(input, init);
    if (CSRF_METHODS.has(method) && !headers.has(CSRF_HEADER_NAME)) {
      const csrf = readCsrfCookie();
      if (csrf) headers.set(CSRF_HEADER_NAME, csrf);
    }
    const controller = new AbortController();
    if (!NO_TIMEOUT_PATH.test(pathOf(url))) {
      // eslint-disable-next-line no-restricted-syntax -- plain module, not a component; fetch timeout is cleared when the request ends
      timeoutId = setTimeout(() => {
        aborted = true;
        // The reason is what a page prints; still an AbortError for those who check the name.
        controller.abort(new DOMException(noAnswerWords(method, true), "AbortError"));
      }, apiTimeoutMs(pathOf(url), init?.body, method));
      if (CSRF_METHODS.has(method)) abortBody = () => controller.abort(new DOMException(noAnswerWords(method, true), "AbortError"));
    }
    // Chain a caller-supplied signal if there is one. This way both
    // caller-cancel and our timeout can fire abort.
    const callerSignal = init?.signal ?? (input instanceof Request ? input.signal : null);
    if (callerSignal) {
      if (callerSignal.aborted) controller.abort();
      else callerSignal.addEventListener("abort", () => controller.abort(), { once: true });
    }
    nextInit = {
      ...(init ?? {}),
      headers,
      signal: controller.signal,
      // Always send cookies along with /api/* requests. Same-origin defaults
      // are usually `same-origin` already, but being explicit keeps things
      // working if the API ever lives on a sibling subdomain behind a CDN.
      credentials: init?.credentials ?? "include",
    };
  }

  // Time the call. Reported to fe-rum (which decides whether to emit —
  // fast successes are dropped; slow / failed / aborted ones bubble up
  // to /admin/health). t0 captured per-request so an in-flight stack of
  // /m's 18 preload calls each gets its own measurement.
  const t0 = isApiRequest(url) ? performance.now() : 0;
  if (t0) reportApiStart(pathOf(url));
  const askedOn = window.location.pathname;
  const readEnded = (status: number) => {
    if (isApiRequest(url) && methodOf(input, init) === "GET" && window.location.pathname === askedOn) noteRead(pathOf(url), t0, status, init?.signal);
  };
  const isSave = isApiRequest(url) && CSRF_METHODS.has(methodOf(input, init));
  if (isSave) saveStarted();
  let response: Response;
  let waited = false;
  try {
    const ask = () => originalFetch(input as RequestInfo, nextInit);
    response =
      isApiRequest(url) && methodOf(input, init) === "GET"
        ? await askRead(ask, (status, duration) => reportApiCall({ endpoint: pathOf(url), method: "GET", status, duration }))
        : isSave && !(input instanceof Request) && !(init?.body instanceof ReadableStream)
          ? await askSave(ask)
          : await ask();
    // Under maintenance (docs/MAINTENANCE-SWITCH.md): the cover says it, so this is no error of the page.
    if (isApiRequest(url) && isRefusal(response)) {
      if (isSave) {
        saveWasRefused(BACKGROUND.test(pathOf(url)));
      } else {
        if (timeoutId) clearTimeout(timeoutId);
        response = await readAfterOpening(ask, nextInit?.signal ?? null);
      }
      waited = true;
    }
  } catch (err) {
    if (timeoutId) clearTimeout(timeoutId);
    // A page that stopped its own request (left, or asked again) has not lost anything.
    if (aborted || (err as { name?: unknown } | null)?.name !== "AbortError") readEnded(0);
    if (isApiRequest(url)) {
      reportApiCall({
        endpoint: pathOf(url),
        method: methodOf(input, init),
        // 0 = aborted / network-level fail. The dashboard groups these as
        // "didn't return a response" — distinct from 4xx/5xx server errors.
        status: 0,
        why: aborted ? "late" : (err as { name?: unknown } | null)?.name === "AbortError" ? "left" : "broken",
        duration: performance.now() - t0,
      });
    }
    // Same kind of error for callers' .catch(), but in a sentence: many pages show its message as it is.
    if (isApiRequest(url) && aborted) throw new DOMException(noAnswerWords(methodOf(input, init), true), "AbortError");
    if (isApiRequest(url) && err instanceof TypeError && isNoAnswer(err.message)) throw new TypeError(noAnswerWords(methodOf(input, init), false), { cause: err });
    throw err;
  } finally {
    if (isSave) saveEnded(BACKGROUND.test(pathOf(url)));
  }
  if (timeoutId) clearTimeout(timeoutId);
  readEnded(aborted ? 0 : response.status);
  if (isApiRequest(url) && !waited) {
    reportApiCall({
      endpoint: pathOf(url),
      method: methodOf(input, init),
      status: aborted ? 0 : response.status,
      why: "late",
      duration: performance.now() - t0,
    });
  }

  // 401 on /api/* → auth expired / invalid. Wipe state and redirect, but
  // don't loop if the user is already on /login.
  //
  // Worker portal exception: pages under /worker/* and calls to
  // /api/worker* run on the separate worker-token auth flow. Bouncing
  // them to the admin /login leaks them out of the mobile portal entirely
  // (Wei Siang 2026-05-10: "为什么登录了之后让我登录电脑版本"). WorkerLayout
  // + workerFetch handle their own 401 → /worker/login redirect.
  const onWorkerPortal = window.location.pathname.startsWith("/worker");
  const isWorkerApi = /^\/api\/worker(-auth)?(\/|$)/.test(
    url.startsWith("/") ? url : new URL(url, window.location.origin).pathname,
  );
  if (
    response.status === 401 &&
    isApiRequest(url) &&
    window.location.pathname !== "/login" &&
    !onWorkerPortal &&
    !isWorkerApi
  ) {
    clearAuth();
    const intended = window.location.pathname + window.location.search;
    window.location.href = `/login?next=${encodeURIComponent(intended)}`;
  }

  // ---- uploads clear the read cache (O5) ----------------------------------
  // A successful upload / file-store write drops the cached reads it changed,
  // so the new file shows at once instead of after the cache ages out. A
  // failed one changes nothing on the server and leaves the cache alone.
  if (isApiRequest(url) && response.ok) {
    for (const prefix of uploadInvalidationPrefixes(methodOf(input, init), pathOf(url), init?.body)) {
      try {
        invalidateCachePrefix(prefix);
      } catch {
        // The cache is an optimisation; never fail the caller's request over it.
      }
    }
  }

  // ---- capped lists ------------------------------------------------------
  // A list endpoint that stops at its newest N rows says so with
  // X-List-Truncated (src/api/lib/list-cap.ts). Raised here so every capped
  // list warns the operator without touching its page.
  if (isApiRequest(url) && response.ok) {
    const cap = Number(response.headers.get("X-List-Truncated") ?? "");
    if (cap > 0) {
      window.dispatchEvent(
        new CustomEvent("hookka:list-truncated", { detail: { path: pathOf(url), cap } }),
      );
    }
  }

  // ---- movementErrors --------------------------------------------------
  // Some writes commit the DOCUMENT and then fail a downstream MOVEMENT: a
  // job card saves but the raw-material consume and its cost-ledger row never
  // happen; a PO saves but the sister company never gets its mirror order.
  // Those cascades must not roll the document back — the cutting physically
  // happened — but they used to be console.error only, so the operator saw a
  // clean success and nobody ever found out. Routes now report them as
  // `movementErrors` on an otherwise-200 body.
  //
  // Handled HERE rather than per call site so every future route that adopts
  // the field is surfaced automatically. The response is cloned — reading the
  // body here must not consume it for the caller. Only writes carry the field;
  // parsing every GET twice would double the cost of the big lists.
  //
  // The same read ends the time limit on the answer's body: a line that dies
  // after the headers would otherwise leave the save button spinning for ever.
  if (isApiRequest(url) && methodOf(input, init) !== "GET") {
    void (async () => {
      let bodyTimer: ReturnType<typeof setTimeout> | null = null;
      try {
        const ct = response.headers.get("content-type") ?? "";
        if (!ct.includes("application/json")) return;
        // eslint-disable-next-line no-restricted-syntax -- plain module, not a component; cleared when the body has been read
        if (abortBody) bodyTimer = setTimeout(abortBody, API_TIMEOUT_MS);
        const body = (await response.clone().json()) as {
          movementErrors?: unknown;
        };
        if (!response.ok) return;
        const errs = Array.isArray(body?.movementErrors)
          ? body.movementErrors.filter((e): e is string => typeof e === "string")
          : [];
        for (const e of errs) window.dispatchEvent(
          new CustomEvent("hookka:movement-error", { detail: e }),
        );
      } catch {
        // A body that isn't readable/parsable is not a movement error.
      } finally {
        if (bodyTimer) clearTimeout(bodyTimer);
      }
    })();
  }

  return response;
};
