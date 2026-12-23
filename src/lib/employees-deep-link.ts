// Deep link into /employees > Department Performance, used by the KPI
// "Department efficiency" card (kpi-catalog drillPath
// "/employees?tab=department-performance&month={period}"). Owner 2026-12-04:
// the KPI is the Department Performance figure, so its link opens that tab on
// that month. Pure: takes the query string, returns what the page should open.

export type DeptPerfDeepLink = { tab: "department-performance"; from?: string; to?: string; dept?: string };

export function readDeptPerfDeepLink(search: string): DeptPerfDeepLink | null {
  const q = new URLSearchParams(search);
  if (q.get("tab") !== "department-performance") return null;
  const out: DeptPerfDeepLink = { tab: "department-performance" };
  const month = q.get("month") ?? "";
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
    out.from = `${month}-01`;
    out.to = `${month}-${String(last).padStart(2, "0")}`;
  }
  const dept = (q.get("dept") ?? "").trim();
  if (/^[A-Z0-9_]{1,40}$/.test(dept)) out.dept = dept;
  return out;
}
