// ---------------------------------------------------------------------------
// po-progress.ts — when the Sales Order detail shows a production order's
// current department and % done (BUG-2026-12-01-644).
//
// Desktop (src/pages/sales/detail.tsx, the Production Orders table) shows the
// Current Dept for every PO that is not COMPLETED, and always shows progress.
// Mobile used to show both only when status === "IN_PROGRESS". A PO whose
// status stays PENDING while its job cards move (SO-2611-247: 6 of 8 depts
// done, at Upholstery, 70%) showed neither, so staff could not see where the
// order was. Mobile now follows desktop: any PO that is not finished shows its
// department, and % shows whenever there is progress.
//
// Kept free of React / "@/" imports so the test can load it.
// ---------------------------------------------------------------------------

const FINISHED = new Set(["COMPLETED", "CANCELLED"]);

/** The department to show for a PO ("" = none). `dept` is the raw currentDepartment. */
export function poCurrentDept(status: string, dept: string): string {
  const d = (dept || "").replace(/_/g, " ").trim();
  if (!d || FINISHED.has((status || "").toUpperCase())) return "";
  return d;
}

/** The % to show for a PO, or null. Shown for an unfinished PO once it has any progress. */
export function poProgressPct(status: string, progress: unknown): number | null {
  if (FINISHED.has((status || "").toUpperCase())) return null;
  if (progress === null || progress === undefined || progress === "") return null;
  const n = Number(progress);
  if (!Number.isFinite(n)) return null;
  const st = (status || "").toUpperCase();
  // A PENDING PO at 0% has nothing to report; an IN_PROGRESS one still shows 0%, as before.
  if (n <= 0 && st !== "IN_PROGRESS") return null;
  return Math.round(n);
}
