// The Clock Out button takes the place of the Clock In button. A second tap right
// after clocking in ended the day of a worker who stayed (17, 20, 21 and 28 Dec 2026).

/** Clocking out this soon after clocking in is asked about first. */
export const EARLY_OUT_MINUTES = 60;

const minutes = (hhmm: string | null | undefined): number | null => {
  const m = /^([01]\d|2[0-3]):([0-5]\d)/.exec(hhmm ?? "");
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

/** Is a clock-out at `now` (both HH:MM, Malaysian time) so soon that it is probably a slip? */
export function clockOutIsEarly(clockIn: string | null | undefined, now: string): boolean {
  const from = minutes(clockIn);
  const to = minutes(now);
  if (from === null || to === null) return false;
  return to >= from && to - from < EARLY_OUT_MINUTES;
}
