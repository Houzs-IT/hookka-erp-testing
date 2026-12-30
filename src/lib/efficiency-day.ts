// Which day's finished work counts towards a worker's efficiency.
//
// Since 27 Dec 2026 a job card can be scanned without a punch. Such a day has
// finished work but no hours, so it lifted the month's percentage and could pay
// the efficiency allowance without the hours behind it. Owner, 29 Dec 2026:
// finished work on a day without production hours does not count. Months before
// December 2026 are paid already and keep their figure. Today counts at once:
// its hours are only written at clock-out.

import { todayYmdMY } from "./utils";

export const HOURS_NEEDED_FROM = "2026-12-01";

/** `hoursDays` = the days (YYYY-MM-DD) with production hours of this worker. */
export const countsForEfficiency = (day: string | null | undefined, hoursDays: ReadonlySet<string> | undefined): boolean => {
  const ymd = String(day ?? "").slice(0, 10);
  return ymd < HOURS_NEEDED_FROM || ymd >= todayYmdMY() || !!hoursDays?.has(ymd);
};
