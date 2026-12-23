// public-holidays-model.ts — the list behind the read-only Public Holidays card (Phase 5). Same rule as desktop's PublicHolidaysCard
// (employees.tsx ~2243): kv_config['public_holidays'] is a JSON array of YYYY-MM-DD strings; anything else is dropped; sorted ascending.
// An unreadable / non-array value reads as "none". Editing stays on desktop.

export function parseHolidayDates(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((d): d is string => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
}

/** Group by year, newest year first, dates ascending inside a year. */
export function holidaysByYear(dates: string[]): { year: string; dates: string[] }[] {
  const m = new Map<string, string[]>();
  for (const d of dates) m.set(d.slice(0, 4), [...(m.get(d.slice(0, 4)) ?? []), d]);
  return [...m.entries()].sort((a, b) => b[0].localeCompare(a[0])).map(([year, ds]) => ({ year, dates: ds.sort() }));
}
