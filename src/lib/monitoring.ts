// ---------------------------------------------------------------------------
// monitoring — frontend error reporting facade.
//
// Goals:
//   1. Capture unhandled errors + promise rejections in production so we
//      see them when a user reports "the page is broken" without needing
//      a screen-share to peer at the DevTools console.
//   2. Stay dependency-free in OSS / self-host installs that don't want a
//      Sentry/GlitchTip account. The `init()` call is a no-op when
//      `VITE_SENTRY_DSN` is unset or empty — browsers then never
//      download the SDK.
//   3. When a DSN IS present, dynamically import `@sentry/react` so the
//      ~80KB Sentry SDK loads off the critical path. If it fails to load,
//      errors keep going to the console-only stub.
//
// Sprint 5, Goal 8 — see PROGRAM-EXECUTION.md.
// ---------------------------------------------------------------------------

import { loadUnasked } from "./reload-hold";

type SentryLike = {
  init: (opts: Record<string, unknown>) => void;
  captureException: (err: unknown, ctx?: Record<string, unknown>) => void;
  captureMessage: (msg: string, ctx?: Record<string, unknown>) => void;
  setUser: (user: { id?: string; email?: string; username?: string } | null) => void;
};

// Tiny console-only fallback used when no DSN is set or @sentry/react
// fails to load. Keeps the `import { captureException } from
// "@/lib/monitoring"` surface available in every build.
const consoleStub: SentryLike = {
  init: () => {},
  captureException: (err) => {
    // eslint-disable-next-line no-console
    console.error("[monitoring/stub] captureException:", err);
  },
  captureMessage: (msg) => {
    // eslint-disable-next-line no-console
    console.warn("[monitoring/stub] captureMessage:", msg);
  },
  setUser: () => {},
};

let activeClient: SentryLike = consoleStub;

/**
 * Initialise error reporting. Safe to call at module load time — the
 * function itself is synchronous and dispatches a fire-and-forget dynamic
 * import when a DSN is present.
 *
 * Call once from `src/main.tsx`, before `createRoot(...).render(...)`.
 */
export function initMonitoring(): void {
  // import.meta.env.VITE_SENTRY_DSN is statically replaced by Vite at
  // build time. Empty string / undefined → no-op path.
  const dsn =
    typeof import.meta !== "undefined"
      ? (import.meta.env?.VITE_SENTRY_DSN as string | undefined)
      : undefined;
  if (!dsn) return;

  void (async () => {
    try {
      // The package name must be a literal: Vite only bundles an import it can
      // read, and a browser cannot load a bare name (BUG-2026-12-25-921).
      const mod = await loadUnasked(() => import("@sentry/react"));
      const Sentry = mod as unknown as SentryLike & {
        BrowserTracing?: new () => unknown;
      };
      Sentry.init({
        dsn,
        // Trace 10 % of transactions in prod by default; bump via env var
        // for short-term investigations.
        tracesSampleRate: Number(import.meta.env?.VITE_SENTRY_TRACES_SAMPLE_RATE ?? "0.1"),
        environment: import.meta.env?.MODE,
        // Avoid replaying any sensitive form input by default. The shop's
        // PI / customer addresses are PII; we'd rather miss a repro than
        // ship a body to a third party without an explicit opt-in.
        replaysSessionSampleRate: 0,
        replaysOnErrorSampleRate: 0,
      });
      activeClient = Sentry;
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn("[monitoring] Sentry init failed; continuing on stub:", err);
    }
  })();

  // Always wire global handlers — even when the SDK isn't loaded yet,
  // captureException still no-ops via the stub. Once the SDK is ready
  // (a few hundred ms later), subsequent errors flow to Sentry.
  if (typeof window !== "undefined") {
    window.addEventListener("error", (ev) => {
      activeClient.captureException(ev.error ?? ev.message);
    });
    window.addEventListener("unhandledrejection", (ev) => {
      activeClient.captureException(ev.reason);
    });
  }
}

export function captureException(
  err: unknown,
  ctx?: Record<string, unknown>,
): void {
  activeClient.captureException(err, ctx);
}

export function captureMessage(
  msg: string,
  ctx?: Record<string, unknown>,
): void {
  activeClient.captureMessage(msg, ctx);
}

export function setMonitoringUser(
  user: { id?: string; email?: string; username?: string } | null,
): void {
  activeClient.setUser(user);
}
