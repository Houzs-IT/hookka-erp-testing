import { memo, useCallback, useMemo } from "react";
import DashboardBPage, { type CommandCenterSection } from "../dashboard-b";
import { widgetPeriod, type Period } from "./dashboard-shared-lib";

// Memoised: the host views (Sales / Operations) mount SEVERAL instances of the
// full Command Center page, and every keystroke / pill click / feed update in
// the host used to re-render ALL of them (measured as the biggest share of the
// route's long tasks). With a stable `embed` object and memo() on both layers,
// an instance re-renders only when the period / sections / day actually change
// — its own data fetches still update it from the inside. Pure memoisation:
// same cards, same numbers, same handlers.
const DashboardB = memo(DashboardBPage);

/**
 * Merged dashboard (owner 2026-10-17): "the old Overview UI is the one I'm
 * happiest with". These are the Command Center (/dashboard) cards themselves,
 * not copies: same code, same look, same numbers, driven by this page's
 * period picker.
 */
export const CommandCenterSections = memo(function CommandCenterSections({
  period, sections, onPeriodChange,
}: { period: Period; sections: readonly CommandCenterSection[]; onPeriodChange?: (p: Period) => void }) {
  // A picked day reaches the cards that can show one (Department Revenue);
  // a click on its chart picks a day of the same month, or clears it.
  const onPickDay = useCallback(
    (day: string | undefined) => onPeriodChange?.({ mode: "monthly", month: period.month, day }),
    [onPeriodChange, period.month],
  );
  const embed = useMemo(
    () => ({
      period: widgetPeriod(period),
      sections,
      day: period.day,
      onPickDay: onPeriodChange ? onPickDay : undefined,
    }),
    // widgetPeriod(period) is derived from the period object; keying on the
    // object keeps the memo exact without re-deriving its parts here.
    [period, sections, onPeriodChange, onPickDay],
  );
  return <DashboardB embed={embed} />;
});
