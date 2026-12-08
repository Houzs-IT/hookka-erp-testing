// "Overall xx% (incl. helpers X h)" — the small line under a department or
// factory efficiency figure (owner 2026-11-11). The main figure is production
// efficiency (helpers left out); this line names the figure with them in, and
// only appears when helpers clocked time in the slice.
export function HelperOverallLine({ overallPct, helperMinutes, className = "" }: {
  overallPct: number | null;
  helperMinutes: number;
  className?: string;
}) {
  // Owner 2026-12-09 「全场都show overall」: every main figure IS Overall now,
  // so this line would repeat it. Kept as a no-op so call sites stay simple.
  void overallPct; void helperMinutes; void className;
  return null;
}

