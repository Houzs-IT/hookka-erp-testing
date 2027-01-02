import { Suspense, useCallback, useEffect, useState } from "react";
import { MissedTargetAlert } from "@/pages/dashboards/MissedTargetAlert";
import { Navigate, Routes, ScrollRestoration, useLocation } from "react-router-dom";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { lazyPage as lazy, quietly } from "@/lib/missing-file";
import { prefetchRoutesWhenIdle } from "@/lib/prefetch-routes";
import { Sidebar } from "@/components/layout/sidebar";
import { Topbar } from "@/components/layout/topbar";
import { Breadcrumbs } from "@/components/layout/breadcrumbs";
import { LoadNotice } from "@/components/layout/load-notice";
import { UpdatingHint } from "@/components/layout/updating-hint";
import { ToastProvider, useToast } from "@/components/ui/toast";
import { fetchVariantsConfig, subscribeKvConfigSaveError, VARIANTS_CONFIG_KEY } from "@/lib/kv-config";
import { useAutoUpdateOnNavigate } from "@/lib/use-version-check";
import { NewVersionBar } from "@/components/new-version-bar";
import { DASHBOARD_ROUTE_ELEMENTS } from "@/dashboard-routes";
import { FloatingChatButton } from "@/components/assistant/FloatingChatButton";
import { MobileBottomNav } from "@/components/layout/mobile-bottom-nav";
import { isPhoneUa, prefersDesktop, setPreferDesktop, shouldRedirectToMobile } from "@/lib/prefer-desktop";
import { phoneTargetForDesktopPath } from "@/pages/m/lib/notification-links";
import { asksFullPage, FULL_PAGE_MARK } from "@/pages/m/lib/phone-screens";
import { historyIdx, recordEntry } from "@/lib/nav-trail";
import { HighlightFromUrl } from "@/components/HighlightFromUrl";

const FULL_AT_KEY = "hookka-full-page-at";
function keptFullAt(): string | null {
  try {
    const [load] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
    return load?.type === "reload" ? sessionStorage.getItem(FULL_AT_KEY) : null;
  } catch {
    return null;
  }
}
function keepFullAt(path: string | null): void {
  try {
    if (path === null) sessionStorage.removeItem(FULL_AT_KEY);
    else sessionStorage.setItem(FULL_AT_KEY, path);
  } catch {
    /* storage blocked: a reload then opens the phone screen */
  }
}

/** Shared settings are saved half a second after the change, often from a page already left: a save that failed is told here. */
function SettingsNotSavedWatcher() {
  const { toast } = useToast();
  useEffect(() => subscribeKvConfigSaveError(VARIANTS_CONFIG_KEY, (e) => toast.error(e.message)), [toast]);
  return null;
}

// Polls for a new bundle every 2 min, on focus and on each page. A newer one loads by itself when
// that disturbs nobody, and until then a small bar says so. HK-0146: no blocking "Reload?" dialog.
function NewVersionWatcher() {
  return useAutoUpdateOnNavigate() ? <NewVersionBar /> : null;
}

// The phone frame is loaded only when a phone shows a full page, so it stays out of the computer's first download.
const PhoneFrame = lazy(() => import("@/pages/m/MobileLayout"));

/** A full page on a phone: the computer's own routes inside the phone frame. */
function PhoneFullPage() {
  const { pathname, key } = useLocation();
  // So the phone's Back may return here (see pages/m/lib/back-target.ts). On every entry, not only a new address.
  useEffect(() => {
    recordEntry(historyIdx(window.history.state), `${pathname}${FULL_PAGE_MARK}`);
  }, [pathname, key]);
  return (
    <Suspense fallback={<div style={{ minHeight: "100dvh", background: "var(--m-paper, #F6F3EE)" }} />}>
      <PhoneFrame page={<><SettingsNotSavedWatcher /><Routes>{DASHBOARD_ROUTE_ELEMENTS}</Routes></>} />
      <ScrollRestoration />
    </Suspense>
  );
}

const SIDEBAR_COLLAPSED_KEY = "hookka:sidebar:collapsed";

export default function DashboardLayout() {
  const { pathname, search, state } = useLocation();
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const onPhone = shouldRedirectToMobile(ua, prefersDesktop());
  // A phone button may ask for the full page of an address that has its own phone screen; it stays the full page
  // while the person stays on that address (the page may rewrite its own query without the router state).
  const asked = asksFullPage(state);
  // Kept across a reload (a new version loads by itself), so that the person stays on the full page.
  const [fullAt, setFullAt] = useState<string | null>(keptFullAt);
  // Forgotten when the frame is left; a reload runs no cleanup, so it survives that.
  useEffect(() => {
    keepFullAt(fullAt);
    return () => keepFullAt(null);
  }, [fullAt]);
  if (asked && fullAt !== pathname) setFullAt(pathname);
  else if (!asked && fullAt !== null && fullAt !== pathname) setFullAt(null);

  // Sidebar collapse state lives here (not inside <Sidebar/>) so the main
  // content's left padding can stay synced with the sidebar's actual width.
  // Persisted across reloads — operators who prefer the icons-only view
  // shouldn't have to re-collapse on every page load.
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    try {
      return localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "1";
    } catch {
      return false;
    }
  });
  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(SIDEBAR_COLLAPSED_KEY, next ? "1" : "0");
      } catch {
        /* ignore quota / disabled storage */
      }
      return next;
    });
  }, []);

  // Phone shell: below md the sidebar rail is hidden and becomes a slide-over
  // drawer (opened from the bottom-nav "More" slot). On phones we render the
  // sidebar full (not the icons-only rail) so the drawer is readable.
  const isMobile = useMediaQuery("(max-width: 767px)");
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const closeMobileNav = useCallback(() => setMobileNavOpen(false), []);

  // Auto-collapse on narrow / portrait viewports — the always-on 240px
  // sidebar eats 31% of an iPad portrait window (768×1024). Collapse to the
  // 56px icons-only rail so content gets the room. Operator can still
  // expand manually via the toggle button. We only force-collapse on the
  // RISING edge (portrait → became-portrait) so user can still open it
  // mid-session if they want; we don't continuously force it closed.
  const isNarrowOrPortrait = useMediaQuery(
    "(orientation: portrait), (max-width: 768px)"
  );
  useEffect(() => {
    if (isNarrowOrPortrait) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- viewport-driven one-shot collapse on rising edge
      setSidebarCollapsed(true);
    }
  }, [isNarrowOrPortrait]);

  // Warm the main page chunks while the browser is idle, so the FIRST click on
  // each page is instant instead of downloading its chunk right then (owner
  // 2026-07-16: "開很多頁面還是卡，等過了第一次才順"). One chunk at a time, idle
  // only, skipped on a weak/metered link — see prefetch-routes.ts.
  useEffect(() => {
    // A phone opens one page at a time; it does not download the others ahead.
    if (!onPhone) prefetchRoutesWhenIdle();
  }, [onPhone]);

  // Defer heavy startup work so first paint / page navigation stays responsive.
  // NOTE: We intentionally avoid static-importing `@/pages/bom` here because
  // that forces the giant BOM page into the main shell bundle and makes every
  // dashboard route feel slow even when BOM is never opened.
  useEffect(() => {
    let cancelled = false;

    const start = () => {
      if (cancelled) return;

      // Prime the variants-config cache from D1 so downstream sync readers
      // (getProductionMinutes, getCategoryOptions in bom.tsx) have real data.
      void fetchVariantsConfig();

      // Only hydrate master templates when user is in BOM/Product routes.
      // Avoid loading the heavy BOM module for unrelated pages.
      const needsMasterHydration =
        pathname.startsWith("/bom") || pathname.startsWith("/products");
      if (!needsMasterHydration) return;

      // Lazy-load BOM hydration only when idle to reduce startup jank.
      void quietly(import("@/pages/bom")).then((mod) => {
        if (!cancelled) {
          void mod.hydrateMasterTemplates();
        }
      });
    };

    if (typeof window !== "undefined" && "requestIdleCallback" in window) {
      const idleId = window.requestIdleCallback(start, { timeout: 1500 });
      return () => {
        cancelled = true;
        window.cancelIdleCallback(idleId);
      };
    }

    // requestIdleCallback fallback path: schedule the same idle work via a
    // 150ms timeout. useTimeout doesn't fit here — this branch only runs
    // when the API is missing AND we own a sibling idle-callback cleanup,
    // so the scheduling needs to live inside this combined effect.
    // (Uses `globalThis.setTimeout` — the eslint rule only flags bare /
    //  window-scoped calls; this is a deliberate, scoped escape hatch.)
    const t = globalThis.setTimeout(start, 150);
    return () => {
      cancelled = true;
      globalThis.clearTimeout(t);
    };
  }, [pathname]);

  // Phones (incl. foldables) get the phone app; iPad + desktop keep this desktop shell (owner 2026-06-28: phones/folds
  // → /m, "iPad 用电脑版本"). So this matches phone-class UAs only — iPhone, iPod, and Android; iPad is deliberately
  // EXCLUDED. A small *desktop* window also stays on desktop. The worker portal (/worker) is a separate layout and never
  // reaches here. An address with its own phone screen goes there, keeping the record / dashboard tab (D6-H4); every
  // other address is shown in full inside the phone frame. The early return is AFTER all hooks above.
  // "Open the full desktop app" in /m More sets a session flag (src/lib/prefer-desktop.ts) and gets the desktop shell,
  // with a way back below.
  if (onPhone) {
    const to = asked || fullAt === pathname ? null : phoneTargetForDesktopPath(pathname, search);
    return to ? <Navigate to={to} replace /> : <PhoneFullPage />;
  }
  const phoneOnDesktop = isPhoneUa(ua);

  return (
    <ToastProvider>
      <NewVersionWatcher />
      <SettingsNotSavedWatcher />
      <MissedTargetAlert />
      <div className="h-full">
        {/* App chrome is hidden when printing so a report page prints clean
            (only the routed <main> content — e.g. the Hookka Report). */}
        <div className="print:hidden">
          <Sidebar
            collapsed={isMobile ? false : sidebarCollapsed}
            onToggleCollapsed={toggleSidebar}
            mobileOpen={mobileNavOpen}
            onMobileClose={closeMobileNav}
          />
        </div>
        {/* Full-width on phones (no rail); rail-padded at md+. Print drops the
            rail offset so content starts at the page edge. */}
        <div className={`pl-0 ${sidebarCollapsed ? "md:pl-14" : "md:pl-60"} transition-all duration-300 print:!pl-0`}>
          <div className="print:hidden">
            <Topbar />
            <Breadcrumbs />
            <UpdatingHint />
            <LoadNotice />
          </div>
          {/* Extra bottom padding on phones so content clears the bottom nav. */}
          <main className="p-4 [padding-bottom:calc(6rem+var(--update-card-h,0px))] md:p-6 md:[padding-bottom:calc(1.5rem+var(--update-card-h,0px))] print:!p-0">
            {phoneOnDesktop && (
              <a
                href="/m"
                onClick={() => setPreferDesktop(false)}
                className="mb-3 flex items-center justify-between rounded-md border border-[#D8D2CC] bg-[#F4EFE6] px-3 py-2 text-xs text-[#6B655C] print:hidden"
              >
                <span>You are on the desktop site.</span>
                <span className="font-semibold text-[#6B5C32]">Back to mobile app</span>
              </a>
            )}
            <Routes>{DASHBOARD_ROUTE_ELEMENTS}</Routes>
          </main>
        </div>
        {/* Phone-only bottom navigation; "More" opens the sidebar drawer. */}
        <div className="print:hidden">
          <MobileBottomNav onMore={() => setMobileNavOpen(true)} />
        </div>
        {/* Hookka AI launch button + slide-over panel. SUPER_ADMIN-only.
            Mounted here so the same instance overlays every authenticated
            dashboard route (state survives in-page navigation). */}
        <div className="print:hidden">
          <FloatingChatButton />
        </div>
      </div>
      <ScrollRestoration />
      <HighlightFromUrl />
    </ToastProvider>
  );
}
