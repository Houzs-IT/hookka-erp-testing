import { useCallback, useEffect, useMemo, useRef } from "react";
import { useTodayMY, useOnNewDay } from "@/lib/use-today";
import { cachedFetchJson, invalidateCachePrefix, useCachedJson } from "@/lib/cached-fetch";
import { SUMMARY_FEED_URL } from "@/lib/dashboard-feed-urls";
import { useSummaryRefresh } from "./use-problem-tiles";
import { KeepAlive } from "./KeepAlive";
import { useVisitedTabs } from "./keep-alive";
import { useInterval } from "@/lib/scheduler";
import { PeriodPicker } from "./dashboard-shared";
import { resolvePeriod, rollPeriod, opensOnToday, monthsForPicker, quarterOfPeriod, widgetPeriod, type Period, type OpsSub, type ServiceSub } from "./dashboard-shared-lib";
import { TAB_SUBS } from "./dashboard-url-state-lib";
import { useDashboardUrlState } from "./use-dashboard-url-state";
import { SalesOrdersView } from "./SalesOrdersView";
import { OperationsView } from "./OperationsView";
import { EmployeesDashboard } from "./EmployeesDashboard";
import { ProblemsStrip } from "./ProblemsStrip";
import { ServiceView } from "./ServiceView";
import { OcrView } from "./OcrView";
import { PageHeader } from "@/components/ui/page-header";
import { Tabs, type TabItem } from "@/components/ui/tabs";
import { Card, CardContent } from "@/components/ui/card";
import { usePermissions } from "@/lib/use-permission";

// ---------------------------------------------------------------------------
// Dashboard Prototype — a native React port of the design prototype, which
// used to be a single 8,356-line static HTML report loaded into a sandboxed
// iframe (deleted 2026-09-04). That approach was rejected: wrong theme
// (auto-dark, fought the app's own light theme), boxed internal scrolling,
// and — the real reason — it was a dead end for a REAL page: nothing in an
// injected srcdoc document can be a real, navigable, testable React screen.
//
// Tabs are named after the FUNCTION, never after the person who reads them:
// Overview, Sales, Operations, Employees (key `people`), Service — the same keys the
// /m dashboard uses (OCR is desktop-only: it reads GET /api/ocr-accuracy/models,
// not the shared feed) (m/screens/dashboard/dashboard-m-lib.ts). A reviewer has
// no tab of their own: each chart lives in the tab that owns it, approvals
// live in Service > Approvals, and Overview's "Needs action" strip links
// there. All read GET /api/dashboard/prototype, each tab only its own sections
// of it (lib/dashboard-feed-urls.ts); no tab has an endpoint of its own.
// The remaining domain tabs (Delivery, Inventory, Purchase, Production) live
// on laphii/feature/dashboard / other branches and land in follow-ups.
//
// PERIOD: the Monthly/YTD picker below the tab strip is global. Tabs with a
// date column filter by it; Inventory and Production are point-in-time
// snapshots and say so rather than pretending the picker applies.
//
// THEME (owner 2026-09-08): the first React port kept the static prototype's
// own look — Fraunces/Public Sans/IBM Plex Mono loaded from Google Fonts, a
// cream (#FBF7F1) background, and a hand-rolled palette that only
// approximated the app's real tokens. That made this page visibly a
// different product from the rest of the ERP. It now uses the SAME
// PageHeader / Card / Tabs / StatusBadge components and the same hex
// tokens (#1F1D1B ink, #6B5C32 taupe, #6B7280 muted, #E2DDD8 border — see
// src/index.css and src/pages/sales/index.tsx) as every other page, and no
// font is loaded — the app's default font-sans (system-ui) applies here too.
// ---------------------------------------------------------------------------

// Old keys (siti / lim / employee / department, people:departments) still resolve: see LEGACY in
// dashboard-url-state-lib.ts.
// Merged dashboard (owner 2026-10-17): no separate Overview tab — its cards
// moved into the tab that owns them (sales cards into Sales, production into
// Operations, people into Employees). Old ?tab=overview links land on Sales.
const TABS: TabItem<"sales" | "operations" | "people" | "service" | "ocr">[] = [
  { key: "sales", label: "Sales" },
  { key: "operations", label: "Operations" },
  { key: "people", label: "Employees" },
  { key: "service", label: "Service" },
  { key: "ocr", label: "OCR" },
];

const TAB_KEYS = TABS.map((t) => t.key);

export default function DashboardPrototypePage() {
  // Tab, sub-tab and period all live in the URL (use-dashboard-url-state.ts):
  // refresh keeps the place, Back/Forward walks tab changes. Sub-tabs are ONE
  // value keyed by the current tab; see TAB_SUBS in dashboard-url-state-lib.ts.
  type TabKey = (typeof TABS)[number]["key"];
  // A tab-restricted role (role-policy.ts DASHBOARD_TABS_BY_ROLE, e.g.
  // PRODUCTION) sees only its tabs and lands on the first. Any other tab,
  // reached by URL, shows "Under maintenance" instead of its content. The feed
  // itself is cut to those tabs on the server; this only shapes the page.
  const { dashboardTabs } = usePermissions();
  const visibleTabs = useMemo(
    () => (dashboardTabs ? TABS.filter((t) => dashboardTabs.includes(t.key)) : TABS),
    [dashboardTabs],
  );
  const today = useTodayMY();
  const { tab, sub, period, setTab, setSub, setPeriod } = useDashboardUrlState<TabKey>(
    TAB_KEYS,
    visibleTabs[0]?.key,
  );
  const blocked = !visibleTabs.some((t) => t.key === tab);
  /** The tab whose content renders: never a tab this role may not see. */
  const view: TabKey | null = blocked ? null : tab;
  // DASH-HOP-1: tabs the user has opened this visit stay mounted (hidden +
  // frozen, see ./keep-alive) so a revisit paints instantly instead of
  // remounting through skeletons.
  const visited = useVisitedTabs(view);
  const shows = (k: TabKey) =>
    view === k || (visited.has(k) && visibleTabs.some((t) => t.key === k));
  // Employees is one page in the merged dashboard (owner 2026-10-17: "no
  // flipping to another page"), so it shows no sub-tab strip.
  const subTabs = blocked || tab === "people" ? undefined : TAB_SUBS[tab];

  // The page itself reads only the small summary: `meta.months` — the months
  // that actually exist in the book, which bound the stepper — and the newest
  // day. "Today's problems" shares the same request.
  const { data, poll } = useCachedJson<{
    meta?: { months?: string[]; monthsWithSales?: string[] };
    summary?: { latestDay?: string };
  }>(SUMMARY_FEED_URL, 300, { retryStale: true });
  useSummaryRefresh(view);
  // Live figures (today's hours worked so far, efficiency, attendance) step
  // every 30 minutes on the server (owner 2026-10-19: "刷新半小时"); a page
  // left open refetches on the same beat instead of going stale.
  useInterval(() => {
    invalidateCachePrefix("/api/dashboard/", { byTimer: true });
    poll();
  }, 30 * 60 * 1000);
  // Left open over midnight: today's figures, and the new month when it is the 1st.
  useOnNewDay((was, now) => {
    invalidateCachePrefix("/api/dashboard/", { byTimer: true });
    poll();
    const next = rollPeriod(period, was, now);
    if (next !== period) setPeriod(next);
  });

  // Driven by the months that actually HAVE SALES, not `meta.months` — that is
  // a union with attendance, and this org has three months holding one
  // attendance row and no sales at all. Offering them made YTD look broken:
  // stepping to Apr 2026 and pressing YTD showed only April, because the
  // Jan-Apr window genuinely contains no other sales month, while the picker
  // implied Feb was there to be found.
  //
  // Stays sales-driven now that the Employees tab has landed too. Attendance
  // covers three extra months (2025-08, 2025-12, 2026-02) holding ONE row each;
  // owner 2026-09-15 confirmed those are test rows, not a real 2025 book, so
  // widening to the union would offer a year the factory never traded in. If a
  // genuine earlier book ever arrives, this becomes a per-tab list rather than
  // a wider shared one — a picker cannot serve two coverage sets silently.
  const months = useMemo(
    () => monthsForPicker(data?.meta?.monthsWithSales ?? data?.meta?.months ?? [], today),
    [data, today],
  );

  // The newest day that actually carries data — the datepicker presets anchor
  // to this rather than to today or to the end of the newest month, either of
  // which can select a window the book has no rows for.
  const latestDay = data?.summary?.latestDay ?? "";

  // DERIVED, not synced with an effect (a setState-in-effect here caused a
  // cascading re-render on every load). A bare URL opens on TODAY - see
  // resolvePeriod - except Overview and Sales, which open on the month.
  // Day view: Employees, and Operations since 2026-10-19 (Department Revenue
  // and Output & Cost show the picked day). Sales / Service keep the
  // owner's 2026-10-17 rule (their figures are the same whichever day you
  // pick): a picked day falls back to its month. Outside Employees a
  // non-quarter range falls back to its month too.
  const dayTab = tab === "people" || tab === "operations";
  const effectivePeriod = useMemo<Period>(() => {
    // Floor Live opens on today, live (owner 2026-11-10); Month / Quarter /
    // Year picked there show its summary instead.
    const p = resolvePeriod(period, months, today, opensOnToday(tab) || (tab === "operations" && sub === "floor"));
    if (tab === "people") return p;
    if (p.mode === "range" && !quarterOfPeriod(p)) return { mode: "monthly", month: p.month };
    return p.day && !dayTab ? { ...p, day: undefined } : p;
  }, [period, months, today, tab, sub, dayTab]);

  // Start the Command Center reads with the feed, not after it (owner
  // 2026-10-17 "哪里卡顿": on Sales the 2.6s overview only began once the 2.6s
  // feed had finished — ~6s). The tabs' own useCachedJson join these in-flight
  // requests, so nothing is fetched twice.
  const widgetKey = widgetPeriod(effectivePeriod);
  const hasCommandCenter = visibleTabs.some((t) => t.key === "sales" || t.key === "operations");
  useEffect(() => {
    if (!hasCommandCenter) return;
    void cachedFetchJson(`/api/dashboard/overview?period=${widgetKey}`);
    void cachedFetchJson(`/api/dashboard/overview/revenue-split?period=${widgetKey}`);
  }, [widgetKey, hasCommandCenter]);

  // A "Today's problems" tile opens its tab and scrolls to the list behind the
  // number (owner 2026-10-17: "我在上面点一下的时候，它就会跳下来"). The list
  // renders once that tab's data is in, so poll briefly for it. With kept-alive
  // tabs the anchor may already EXIST in a still-hidden view (display:none has
  // no box, so scrollIntoView would silently do nothing) — keep polling until
  // it is actually visible (offsetParent is null while hidden), then scroll.
  const openProblem = useCallback((t: string, s?: string, anchor?: string) => {
    setTab(t as TabKey, s);
    if (!anchor) return;
    let tries = 0;
    const go = () => {
      const el = document.getElementById(anchor);
      if (el && el.offsetParent !== null) el.scrollIntoView({ behavior: "smooth", block: "start" });
      else if (tries++ < 30) window.setTimeout(go, 100);
    };
    window.setTimeout(go, 50);
  }, [setTab]);
  const visibleTabKeys = useMemo(() => visibleTabs.map((t) => t.key), [visibleTabs]);

  // Publishes the sticky header's live height as --dash-sticky-top so a tab's
  // own sticky bar (Employees filter) docks right under it at any width.
  const rootRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const header = headerRef.current;
    if (!header) return;
    const ro = new ResizeObserver(() =>
      rootRef.current?.style.setProperty("--dash-sticky-top", `${header.offsetHeight}px`),
    );
    ro.observe(header);
    return () => ro.disconnect();
  }, []);

  return (
    // Every card takes the Command Center (/dashboard) look: rounded-xl, a
    // soft shadow, 20px padding, small bold titles (owner 2026-10-17: the old
    // Overview UI is the standard). Scoped here so every other page keeps the
    // default Card look. pb-20
    // lets the last card scroll clear of the floating chat button (56px at
    // bottom-6).
    <div ref={rootRef} className="space-y-5 max-md:space-y-3 pb-20 [--card-pad:1.25rem] max-md:[--card-pad:1rem] [&_[data-slot=card]]:rounded-xl [&_[data-slot=card]]:shadow-[0_1px_3px_rgba(0,0,0,0.08)] [&_[data-slot=card]_h3]:text-sm [&_[data-slot=card]_h3]:font-bold [&_[data-slot=card]_h3]:tracking-[-0.2px]">
      {/* Sticky: the title, the tab strip and the period control stay put while
          a long tab scrolls, so you can switch tab or month without scrolling
          back up. -mx/px cancels the page gutter so the backdrop reaches the
          full width; the bottom border separates it from the content beneath. */}
      <div ref={headerRef} className="sticky top-0 z-30 -mx-4 px-4 md:-mx-6 md:px-6 pt-1 pb-3 max-md:pb-2 bg-[#F7F5F3]/95 backdrop-blur border-b border-[#E2DDD8] space-y-3 max-md:space-y-2">
        {/* Phones: no big title and no tab strip (keeps the sticky block to two
            short rows) - the tab is a native <select> beside the period button
            below, which opens the OS picker. md+: the PageHeader, unchanged. */}
        <h1 className="sr-only md:hidden">Dashboard</h1>
        <PageHeader
          className="max-md:hidden"
          title="Dashboard"
          subtitle="Sales · Operations · Employees · Service"
          actions={<Tabs tabs={visibleTabs} value={tab} onChange={setTab} variant="pill" />}
        />

        {/* Sub-tab strip shares this sticky row with the period picker, so
            both stay put while a long tab scrolls. */}
        <div className="flex flex-wrap items-center justify-between gap-2 max-md:gap-y-2">
          <select
            aria-label="Dashboard section"
            value={tab}
            onChange={(e) => setTab(e.target.value as TabKey)}
            className="md:hidden order-1 h-11 min-w-0 flex-1 rounded-md border border-[#E2DDD8] bg-white px-3 text-base font-semibold text-[#1F1D1B] focus:outline-none focus:border-[#6B5C32]"
          >
            {blocked && <option value={tab} disabled>Choose a section</option>}
            {visibleTabs.map((t) => <option key={t.key} value={t.key}>{t.label}</option>)}
          </select>
          {subTabs ? (
            <div className="max-md:order-3 max-md:w-full min-w-0">
              <Tabs tabs={[...subTabs]} value={sub} onChange={setSub} variant="pill" scrollable />
            </div>
          ) : (
            <div />
          )}
          <div className="max-md:order-2">
            <PeriodPicker
              period={effectivePeriod}
              months={months}
              latestDay={latestDay}
              onChange={setPeriod}
              allowDay={dayTab}
            />
          </div>
        </div>
      </div>

      {/* Today's problems: on every tab, above its content (owner 2026-10-17).
          Hidden on a phone under Floor Live (owner 2026-11-10: the tiles left
          the floor cards too little room); desktop keeps it. */}
      <div className={tab === "operations" && sub === "floor" ? "max-md:hidden" : undefined}>
        <ProblemsStrip visibleTabs={visibleTabKeys} onOpen={openProblem} />
      </div>

      {blocked && (
        <Card>
          <CardContent className="py-12 text-center text-sm text-[#6B7280]">You do not have access to this section. Ask an administrator.</CardContent>
        </Card>
      )}
      {/* Visited views stay mounted, hidden with display:none and frozen
          (./keep-alive) — a revisited tab paints its last state instantly. */}
      {shows("sales") && (
        <KeepAlive active={view === "sales"}>
          <SalesOrdersView period={effectivePeriod} months={months} onPeriodChange={setPeriod} />
        </KeepAlive>
      )}
      {shows("operations") && (
        <KeepAlive active={view === "operations"}>
          <OperationsView period={effectivePeriod} sub={sub as OpsSub} onPeriodChange={setPeriod} />
        </KeepAlive>
      )}
      {shows("people") && (
        <KeepAlive active={view === "people"}>
          <EmployeesDashboard period={effectivePeriod} />
        </KeepAlive>
      )}
      {shows("service") && (
        <KeepAlive active={view === "service"}>
          <ServiceView period={effectivePeriod} sub={sub as ServiceSub} onPeriodChange={setPeriod} />
        </KeepAlive>
      )}
      {shows("ocr") && (
        <KeepAlive active={view === "ocr"}>
          <OcrView period={effectivePeriod} />
        </KeepAlive>
      )}
    </div>
  );
}
