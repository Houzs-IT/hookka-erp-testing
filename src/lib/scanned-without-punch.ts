// Words of the Attendance reminder "scanned a job card, did not clock in"
// (owner 2026-12-27), the same on desktop and phone. Server: api/lib/scanned-without-punch.ts.
export type ScannedNoPunch = {
  employeeId: string;
  empNo: string;
  name: string;
  department: string;
  cards: number;
  /** HH:MM, Malaysia time. */
  firstScan: string;
  lastScan: string;
};

export const noPunchUrl = (date: string): string => `/api/attendance/scanned-without-punch?date=${date}`;

/** The people of a reply; anything else (loading, failed, refused) is nobody. */
export const noPunchPeople = (reply: unknown): ScannedNoPunch[] => {
  const data = (reply as { data?: unknown } | null | undefined)?.data;
  return Array.isArray(data) ? (data as ScannedNoPunch[]) : [];
};

export const noPunchHeadline = (n: number): string =>
  `${n} ${n === 1 ? "person" : "people"} scanned job cards on this day but did not clock in`;

export const noPunchDetail = (p: ScannedNoPunch): string =>
  [
    p.empNo,
    p.department,
    `${p.cards} ${p.cards === 1 ? "card" : "cards"}`,
    p.firstScan === p.lastScan ? `scanned ${p.firstScan}` : `scanned ${p.firstScan} to ${p.lastScan}`,
  ]
    .filter(Boolean)
    .join(" · ");
