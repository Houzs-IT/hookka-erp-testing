/** The date a click on the Non-production hours chart lands on, from the chart's click state; "" when it misses a day. */
export function clickedDate(state: unknown): string {
  const p = (state as { activePayload?: { payload?: { date?: unknown } }[] } | null | undefined)?.activePayload?.[0]?.payload?.date;
  return typeof p === "string" ? p : "";
}

/** The next picked day: clicking the picked day again clears it; a day outside the window is ignored. */
export function nextPickedDay(current: string | null, clicked: string, winDates: Set<string>): string | null {
  if (!clicked || !winDates.has(clicked)) return current;
  return current === clicked ? null : clicked;
}

/** The days the tables read: the picked day alone, or the whole window. */
export function tableDates(picked: string | null, winDates: Set<string>): Set<string> {
  return picked && winDates.has(picked) ? new Set([picked]) : winDates;
}
