// ---------------------------------------------------------------------------
// prefetch-routes.ts — warm the heavy page chunks while the browser is idle.
//
// Why: every dashboard page is `lazy(() => import(...))`, so the FIRST visit to
// each page downloads + parses its own chunk — that is the "第一次卡，之後才順"
// the owner reported (2026-07-16). The server side is already warmed every 5
// min by warm-lists.yml, so the lag is purely the browser fetching chunks it
// has never seen. Keeping a PC open only warms that one browser's cache; it
// does nothing for anyone else. Prefetching fixes it for every user.
//
// How: re-issue the SAME dynamic import() the lazy() route uses. The module
// graph is keyed by specifier, so this downloads the chunk once and the later
// lazy() resolves from cache — instant. Failures are swallowed: a prefetch is
// an optimisation, never a reason for the app to misbehave.
//
// Discipline: ONE chunk at a time, only while idle, and skipped entirely on a
// metered / slow link — the factory's wifi is weak (see the weak-wifi
// campaign), so we must never race the page the operator is actually waiting
// for.
// ---------------------------------------------------------------------------

/** The pages the office actually lives in, in rough order of use. */
const ROUTES: Array<() => Promise<unknown>> = [
  () => import("../pages/sales"),
  () => import("../pages/delivery"),
  () => import("../pages/production"),
  () => import("../pages/planning"),
  () => import("../pages/inventory"),
  () => import("../pages/invoices"),
  () => import("../pages/customers"),
  () => import("../pages/sales/detail"),
];

type NetworkInformation = {
  saveData?: boolean;
  effectiveType?: string;
};

/** True when the link is metered or too slow to spend on speculative work. */
function linkTooWeak(): boolean {
  const conn = (navigator as Navigator & { connection?: NetworkInformation }).connection;
  if (!conn) return false; // unknown → assume fine
  if (conn.saveData) return true;
  const t = conn.effectiveType ?? "";
  return t === "slow-2g" || t === "2g";
}

function whenIdle(cb: () => void): void {
  const w = window as Window & {
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
  };
  if (typeof w.requestIdleCallback === "function") w.requestIdleCallback(cb, { timeout: 4000 });
  // eslint-disable-next-line no-restricted-syntax -- plain module, not a component; fallback where requestIdleCallback is missing
  else window.setTimeout(cb, 500);
}

let started = false;

/**
 * Worker-shell preload — owner 2026-12-26, after the morning stuck-board
 * (37 stalls on /worker/scan, 15s+ each, all floor phones).
 *
 * Sticker QRs deep-link STRAIGHT into /worker/scan, so the home page's idle
 * prefetch above never ran for exactly the opens that hurt. And unlike the
 * office list, these chunks must load on a weak link — the moment the shell
 * is open is the best connection the phone will get, so there is no
 * linkTooWeak() gate here and no waiting for idle: one small chunk at a
 * time, scan first, starting immediately.
 */
export function prefetchWorkerShell(): void {
  if (typeof window === "undefined") return;
  const chunks: Array<() => Promise<unknown>> = [
    () => import("@/pages/worker/scan"),
    () => import("@/pages/worker/index"),
    () => import("@/pages/worker/pay"),
    () => import("@/pages/worker/history"),
    () => import("@/pages/worker/login"),
    () => import("@/pages/worker/tasks"),
    () => import("@/pages/worker/me"),
    () => import("@/pages/worker/qc"),
    () => import("@/pages/worker/issue"),
    () => import("@/pages/worker/team"),
  ];
  let i = 0;
  const step = (): void => {
    if (i >= chunks.length) return;
    void chunks[i++]()
      .catch(() => {
        /* a stale/removed chunk must never surface to the user */
      })
      .then(() => step());
  };
  step();
}

/** The worker home warms the Scan screen, so it is there before the first tap. */
export function prefetchWorkerScanWhenIdle(): void {
  if (typeof window === "undefined" || linkTooWeak()) return;
  whenIdle(() => {
    void import("@/pages/worker/scan").catch(() => {
      /* a stale/removed chunk must never surface to the user */
    });
  });
}

/**
 * Kick off idle prefetching of the main page chunks. Safe to call more than
 * once — only the first call does anything.
 */
export function prefetchRoutesWhenIdle(): void {
  if (started || typeof window === "undefined") return;
  started = true;
  if (linkTooWeak()) return;

  let i = 0;
  const step = () => {
    if (i >= ROUTES.length) return;
    const load = ROUTES[i++];
    // Re-check between chunks: the operator may have moved onto mobile data.
    if (linkTooWeak()) return;
    void load()
      .catch(() => {
        /* a stale/removed chunk must never surface to the user */
      })
      .then(() => whenIdle(step));
  };
  whenIdle(step);
}
