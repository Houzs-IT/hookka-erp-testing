// ---------------------------------------------------------------------------
// The merged Finance Dashboard | Overview (Home Finance v1): a period stepper
// with a Month / Quarter switch, underline tabs, and the Dashboard or Overview
// body under them. One component serves both hosts — the /m/finance/dashboard
// (and /overview) screen and the Finance view on Home — so the two can never
// drift. Each tab appears only for a role that may open that page on the desktop
// (financeTabsFor: the Dashboard needs /finance-dashboard AND /accounting, the
// Overview needs /accounting?tab=overview), the selected period and each tab's
// scroll position survive a tab switch, and Year is not offered (the desktop
// dashboard has monthly and quarterly periods only).
// ---------------------------------------------------------------------------
import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useBack } from "../../lib/use-back";
import { CalendarDays, ChevronLeft, ChevronRight, LayoutGrid } from "lucide-react";
import { useTabHidden } from "../../../dashboards/keep-alive";
import { usePermissions } from "@/lib/use-permission";
import { financeTabsFor } from "../../finance-menu";
import { monthName } from "./m-finance-lib";
import { FinScreen, FinSeg, FinState } from "./fin-kit";
import { F } from "./fin-format";
import { DashBody } from "./DashScreen";
import { useDashPeriods, type DashMode } from "./dash-data";
import { setFinStepper } from "./fin-stepper-store";
import { OverviewBody } from "./OverviewScreen";
import { Lock } from "lucide-react";

type Tab = "dash" | "ov";
type Saved = { tab?: Tab; mode?: DashMode; pick?: string | null; scroll?: Record<Tab, number> };
function readSaved(key: string): Saved {
  try { return JSON.parse(sessionStorage.getItem(key) ?? "{}") as Saved; } catch { return {}; }
}

export function FinanceTabs({ initial = "dash", home = false }: { initial?: Tab; home?: boolean }) {
  const navigate = useNavigate();
  const { isNavAllowed } = usePermissions();
  const can = financeTabsFor(isNavAllowed);
  // Home keeps this view behind the others once opened: its scroll place and its stepper are then not on screen.
  const hidden = useTabHidden();
  // The selection survives leaving for a report and coming back (Back from Material Trend, Cash Flow, …): kept for the tab session.
  const KEY = `m-fin-tabs:${home ? "home" : "screen"}`;
  const [sv] = useState(() => readSaved(KEY));
  const want: Tab = initial === "ov" ? "ov" : sv.tab ?? initial;
  const first: Tab = want === "ov" && can.ov ? "ov" : can.dash ? "dash" : "ov";
  const [tab, setTab] = useState<Tab>(first);
  const [mode, setMode] = useState<DashMode>(sv.mode === "q" ? "q" : "m");
  // The period itself, not its place in the list: the list moves on with the calendar. null = the newest.
  const [pick, setPicked] = useState<string | null>(typeof sv.pick === "string" ? sv.pick : null);
  const d = useDashPeriods(mode, pick, can.dash);
  const setPick = (i: number) => setPicked(i === d.periods.length - 1 ? null : d.periods[i]?.key ?? null);
  const scrolls = useRef<Record<Tab, number>>({ dash: sv.scroll?.dash ?? 0, ov: sv.scroll?.ov ?? 0 });
  const write = useCallback(() => {
    try { sessionStorage.setItem(KEY, JSON.stringify({ tab, mode, pick, scroll: scrolls.current })); } catch { /* storage unavailable: the selection is simply not kept */ }
  }, [KEY, tab, mode, pick]);
  useEffect(() => {
    write();
    if (hidden) return;
    // The scroll position is tracked as it happens: by the time this unmounts, the next screen has already reset the page.
    const onScroll = () => { scrolls.current[tab] = window.scrollY; write(); };
    window.addEventListener("scroll", onScroll, { passive: true });
    // A tap that leaves for a report snapshots the position first (belt and braces: some webviews coalesce scroll events).
    document.addEventListener("pointerdown", onScroll, { capture: true, passive: true });
    return () => { window.removeEventListener("scroll", onScroll); document.removeEventListener("pointerdown", onScroll, { capture: true }); };
  }, [write, tab, hidden]);

  const to = (t: Tab) => {
    if (t === tab) return;
    scrolls.current[tab] = window.scrollY;
    setTab(t);
  };
  useEffect(() => {
    if (hidden) return;
    // Restore after the cards have laid out (cached data paints at once, a first load a moment later): retry until reached.
    const want = scrolls.current[tab];
    if (!want) { window.scrollTo(0, 0); return; }
    let n = 0;
    let id = 0;
    const step = () => {
      window.scrollTo(0, want);
      if (Math.abs(window.scrollY - want) > 2 && n++ < 40) id = requestAnimationFrame(step);
    };
    step();
    return () => cancelAnimationFrame(id);
  }, [tab, hidden]);

  const curLabel = d.sel >= 0 ? monthName(d.periods[d.sel]) : "—";
  const showStep = tab === "dash" && can.dash;
  const goPrev = d.sel > 0 ? () => setPick(d.sel - 1) : undefined;
  const goNext = d.sel >= 0 && d.sel < d.periods.length - 1 ? () => setPick(d.sel + 1) : undefined;
  useEffect(() => {
    if (!home) return;
    setFinStepper(showStep && !hidden ? { label: curLabel, onPrev: goPrev, onNext: goNext } : null);
  });
  useEffect(() => () => { if (home) setFinStepper(null); }, [home]);

  if (!can.dash && !can.ov) return <FinState icon={Lock} bg={F.track} c={F.muted} t="No access" s="You don't have permission for this page." />;
  const tabs = [...(can.dash ? [{ k: "dash" as Tab, l: "Dashboard" }] : []), ...(can.ov ? [{ k: "ov" as Tab, l: "Overview" }] : [])];

  const arrow = (dir: "prev" | "next", fn: (() => void) | undefined) => (
    <button type="button" className="m-hit" aria-label={dir === "prev" ? "Previous period" : "Next period"} disabled={!fn} onClick={fn}
      style={{ width: 32, height: 38, border: "none", background: "none", padding: 0, display: "flex", alignItems: "center", justifyContent: "center", cursor: fn ? "pointer" : "default", color: fn ? F.ink : F.chev }}>
      {dir === "prev" ? <ChevronLeft size={18} strokeWidth={2} aria-hidden="true" /> : <ChevronRight size={18} strokeWidth={2} aria-hidden="true" />}
    </button>
  );
  return (
    <>
      {/* One glass panel, as the prototype draws it: period stepper, Month / Quarter switch, underline tabs. On Home it
          continues the Finance pill above it (square top corners). */}
      <section data-m-fin="fin-controls" style={{ margin: home ? "-12px -6px 0" : 0, padding: "12px 12px 0", borderRadius: home ? "0 0 22px 22px" : 22, background: F.glass, WebkitBackdropFilter: "blur(22px) saturate(170%)", backdropFilter: "blur(22px) saturate(170%)", boxShadow: F.glassSh }}>
        {showStep ? (
          <>
            {home ? null : <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 2 }}>
              {arrow("prev", goPrev)}
              <span aria-live="polite" style={{ height: 38, display: "inline-flex", alignItems: "center", gap: 7, padding: "0 16px", borderRadius: 999, background: F.card, boxShadow: `inset 0 0 0 1px ${F.line}`, color: F.ink, fontSize: 14, fontWeight: 700, whiteSpace: "nowrap" }}>
                <CalendarDays size={15} strokeWidth={2} aria-hidden="true" />{curLabel}
              </span>
              {arrow("next", goNext)}
            </div>}
            <div style={{ marginTop: home ? 0 : 10 }}>
              <FinSeg opts={[{ k: "m", l: "Month" }, { k: "q", l: "Quarter" }]} cur={mode} set={(k) => { setMode(k); setPicked(null); }} aria="Period" h={46} />
            </div>
          </>
        ) : null}
        <div role="tablist" aria-label="Finance view" style={{ display: "flex", alignItems: "center", gap: 18, marginTop: 6 }}>
          {tabs.map((t) => (
            <button key={t.k} type="button" role="tab" aria-selected={tab === t.k} onClick={() => to(t.k)}
              style={{ height: 44, padding: "0 2px", border: "none", background: "none", fontFamily: "inherit", fontSize: 14.5, fontWeight: tab === t.k ? 700 : 600, color: tab === t.k ? F.ink : F.muted, borderBottom: `2px solid ${tab === t.k ? F.gold : "transparent"}`, cursor: "pointer" }}>{t.l}</button>
          ))}
          <span style={{ flex: 1 }} />
          {home ? (
            <button type="button" onClick={() => navigate("/m/finance")} style={{ height: 44, display: "flex", alignItems: "center", gap: 6, border: "none", background: "none", fontFamily: "inherit", fontSize: 13.5, fontWeight: 700, color: F.gold, cursor: "pointer" }}>
              <LayoutGrid size={15} strokeWidth={2} />All reports
            </button>
          ) : null}
        </div>
      </section>
      {tab === "dash" && can.dash ? <DashBody d={d} setPick={setPick} /> : <OverviewBody />}
    </>
  );
}

/** /m/finance/dashboard and /m/finance/overview: the tabs under a screen header. */
export function FinanceTabsScreen({ initial }: { initial: Tab }) {
  const back = useBack("/m/finance");
  return (
    <FinScreen title="Finance Dashboard" onBack={back}>
      <FinanceTabs initial={initial} />
    </FinScreen>
  );
}
