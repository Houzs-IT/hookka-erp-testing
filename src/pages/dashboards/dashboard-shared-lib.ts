// Shared constants/helpers for the dashboard-prototype tabs — split out of
// dashboard-shared.tsx because a file mixing component exports with
// constant/function exports breaks Vite Fast Refresh (react-refresh/only-
// export-components).
import { formatCurrency } from "../../lib/utils";
import { employedDuring, employedOn } from "../../lib/employment";
import { CAT, NEUTRAL, STATUS } from "../../lib/chart-standard";

export const TAUPE = CAT[0];   // chart series — house standard (was #6B5C32)
export const TEAL = CAT[2];   // house standard (was #3E6570)
export const MUTED = "#6B7280";
export const BORDER = "#E2DDD8";
export const GREEN = STATUS.good; // good / hit only
export const AMBER = "#9C6F1E";
export const RED = STATUS.bad;     // bad / missed only

// Mirrors the route's own predicate (dashboard-prototype.ts) and the house
// Command Center's `status NOT IN ('DRAFT','CANCELLED','ON_HOLD')`. A DRAFT is
// not a sale yet; a cancelled or held order is not one any more. Kept in one
// place so the KPI count and the KPI money cannot drift apart.
const NON_REVENUE_STATUSES = new Set(["DRAFT", "CANCELLED", "ON_HOLD"]);
export function isConfirmedOrder(status: string | null | undefined): boolean {
  return !NON_REVENUE_STATUSES.has((status ?? "").toUpperCase());
}

export function fmtN(n: number): string {
  return n.toLocaleString("en-MY");
}

// Compact money for chart axes: "RM 15k", "RM 1.2m". A full "RM 15,000" is
// wide enough that Recharts wraps the tick onto two lines and drops the space
// between them ("RM" / "15,000"), which reads as broken.
// Merged dashboard (owner 2026-10-17): every chart follows the Command Center
// (/dashboard) standard — money axis in plain "25k" / "1.2m" (the card title
// already says RM), 11px warm-grey ticks, a faint x baseline, legend top-right.
export function fmtRMAxis(n: number): string {
  const v = Math.abs(n);
  if (v >= 1_000_000) return `${(n / 1_000_000).toFixed(v >= 10_000_000 ? 0 : 1)}m`;
  if (v >= 1_000) return `${Math.round(n / 1_000)}k`;
  return `${n}`;
}
export const CC_TICK = { fontSize: 11, fill: "#9CA3AF" } as const;
export const CC_AXIS_LINE = { stroke: "#F0ECE6" } as const;
export const CC_LEGEND = { verticalAlign: "top", align: "right", iconType: "circle", iconSize: 7, wrapperStyle: { fontSize: 12, paddingBottom: 8 } } as const;

// ---------------------------------------------------------------------------
// DashboardWidgets.tsx formatters — owner rule 2026-09-23: no
// rounding, TRUNCATE to 2 decimals (0.299 -> 0.29, -0.001 -> 0.00).
// toPrecision(15) first so a float like 0.29*100 = 28.999999999999996 is read
// as the 29 it means before the cut; `|| 0` turns -0 (and NaN) into 0.
// ---------------------------------------------------------------------------
export function truncDp(n: number, dp = 2): number {
  return Math.trunc(Number((n * 10 ** dp).toPrecision(15))) / 10 ** dp || 0;
}
export function fmtDec2(n: number): string {
  return truncDp(n).toLocaleString("en-MY", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
export function fmtPct2(n: number | null | undefined): string {
  return n == null ? "—" : `${fmtDec2(n)}%`;
}
/** Integer sen, truncated (never rounded) — formatCurrency prints 2dp. */
export function fmtRM2(sen: number | null | undefined): string {
  return formatCurrency(Math.trunc(sen ?? 0) || 0);
}
/** Minutes as "Xh Ym", truncated to the whole minute. */
export function fmtHM(min: number | null | undefined): string {
  const m = Math.max(0, Math.trunc(min ?? 0));
  return `${Math.floor(m / 60).toLocaleString("en-MY")}h ${m % 60}m`;
}
// ---- Quarter (owner 2026-10-17: 季度与年) -----------------------------------
// A quarter is a range Period spanning the quarter's calendar days, labelled
// "Q4 2026". It needs no new mode: inPeriod already handles ranges, and the
// URL already carries from/to/lbl.
export function quarterKeyOf(month: string): string {
  return `${month.slice(0, 4)}-Q${Math.floor((Number(month.slice(5, 7)) - 1) / 3) + 1}`;
}
export function quarterPeriod(key: string, today: string): Period {
  const y = Number(key.slice(0, 4));
  const q = Number(key.slice(6));
  const m1 = (q - 1) * 3 + 1;
  const from = ymd(new Date(y, m1 - 1, 1));
  const to = ymd(new Date(y, m1 + 2, 0));
  const lastYm = to.slice(0, 7);
  const month = lastYm < today.slice(0, 7) ? lastYm : today.slice(0, 7) < from.slice(0, 7) ? from.slice(0, 7) : today.slice(0, 7);
  return { mode: "range", month, from, to, label: `Q${q} ${y}` };
}
/** The quarter key ("2026-Q4") when the period is exactly a calendar quarter, else null. */
export function quarterOfPeriod(p: Period): string | null {
  if (p.mode !== "range" || !p.from || !p.to || p.day) return null;
  const key = quarterKeyOf(p.from.slice(0, 7));
  const q = quarterPeriod(key, "9999-12-31");
  return q.from === p.from && q.to === p.to ? key : null;
}
export function stepQuarter(key: string, dir: -1 | 1, today: string): string | null {
  let y = Number(key.slice(0, 4));
  let q = Number(key.slice(6)) + dir;
  if (q === 0) { q = 4; y -= 1; }
  if (q === 5) { q = 1; y += 1; }
  const next = `${y}-Q${q}`;
  return next > quarterKeyOf(today.slice(0, 7)) ? null : next;
}

/**
 * /dashboard's `period` query value: the month, the quarter ("2026-Q4") or
 * the year ("2026"). YTD used to read ALL-TIME here, so the Command Center
 * cards showed every month ever under a year label (fixed 2026-10-17).
 */
export function widgetPeriod(p: Period): string {
  if (p.mode === "ytd") return p.month.slice(0, 4);
  return quarterOfPeriod(p) ?? p.month;
}
export function widgetPeriodLabel(p: Period): string {
  const w = widgetPeriod(p);
  if (w === "all") return "All-time";
  if (/^\d{4}$/.test(w)) return w;
  if (/Q/.test(w)) return `Q${w.slice(6)} ${w.slice(0, 4)}`;
  return monthLabel(p.month);
}

// ---------------------------------------------------------------------------
// Chart theme — warm industrial. Owner-specified 2026-09-15.
//
// CHART_INK is the bar/solid tone, CHART_GOLD the line/accent. Kept here rather
// than inline so every chart on the dashboard reads as one system, and so the
// legend swatch and the series it labels can never drift apart (pass CHART_INK
// as the Bar's own `fill` even when per-point <Cell> colours are used — the
// legend reads the series fill, not the cells).
// ---------------------------------------------------------------------------
// Revenue (bars) carries the DEEP tone and Orders (line) the lighter one, so
// the bars hold the weight and the line reads as an overlay on top of them.
//
// The line cannot go as light as the bars are dark: it crosses BOTH the deep
// bars and the white card background, and a sand tone (#D9C79A) disappeared
// completely against the white wherever it rose above the bars. Brass is the
// lightest tone that stays legible on both grounds.
// Owner 2026-11-19: every dashboard takes the house chart standard
// (src/lib/chart-standard.ts — the Board Report look), replacing the warm
// taupe / brass / teal set. Bars in house blue, the overlay line in house gold.
export const CHART_INK = CAT[0];     // bars / solid series
export const CHART_GOLD = CAT[1];    // overlay line / accent
export const CHART_AXIS = NEUTRAL;   // grid lines + tick labels
export const CARD_BORDER = "#E5E0D8"; // card / grid border (page chrome, not chart)
export const CARD_BG = "#FFFFFF";

// Donut + category series: the six house colours in fixed order, then neutral grey.
export const CHART_SERIES = [...CAT, NEUTRAL];

// ---------------------------------------------------------------------------
// Period — the dashboard's global Monthly/YTD selector. "YTD" is the toggle's
// label; the window it selects is the whole calendar year.
//
// Lives here (not in a view) because the control sits ABOVE the tabs and every
// tab that has a date column reads the same selection. `meta.months` from the
// feed is the list of months that actually exist in the book, so the stepper
// can only land on a month with data instead of walking into empty ranges.
//
// Tabs whose data is a point-in-time snapshot rather than a series (Inventory
// stock on hand, Production work-in-progress) are NOT filtered by this — they
// say so in their own subtitle instead of silently ignoring the picker.
// ---------------------------------------------------------------------------
// "range" carries an explicit from..to day window (the datepicker presets and
// any custom selection). `month` stays populated on a range so the stepper and
// the calendar have something to anchor on.
export type PeriodMode = "monthly" | "ytd" | "range";
export type Period = {
  mode: PeriodMode;
  month: string;
  from?: string;
  to?: string;
  label?: string;
  // A single HIGHLIGHTED day. Deliberately NOT part of inPeriod: the chart
  // keeps showing the whole month while the KPI row, pipeline and recent list
  // narrow to this day. Picking a date and clicking a bar set the same field,
  // so the two routes into "show me this day" behave identically.
  day?: string;
};

const MONTH_NAMES = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

export function monthLabel(m: string): string {
  const [y, mm] = m.split("-");
  return `${MONTH_NAMES[Number(mm) - 1] ?? mm} ${y}`;
}

/**
 * `today` is optional and only sharpens the YTD label ("2026 (Jan – Present)"
 * for the real current year vs "(Jan – Dec)" for a past one, since a past
 * year has no "present" to speak of) - every other case is unaffected, so
 * the ~40 read-only callers across the dashboard views that only ever show a
 * PAST period never need to pass it.
 */
export function periodLabel(p: Period, today?: string): string {
  if (p.day) return dayLabel(p.day);
  if (p.mode === "range") {
    if (p.label) return p.label;
    if (!p.from || !p.to) return "—";
    return p.from === p.to ? dayLabel(p.from) : `${dayLabel(p.from)} – ${dayLabel(p.to)}`;
  }
  if (!p.month) return "—";
  if (p.mode === "monthly") return monthLabel(p.month);
  const year = p.month.slice(0, 4);
  if (!today) return year;
  return `${year} (Jan – ${year === today.slice(0, 4) ? "Present" : "Dec"})`;
}

export function dayLabel(d: string): string {
  const [y, m, day] = d.split("-");
  return `${Number(day)} ${MONTH_NAMES[Number(m) - 1] ?? m} ${y}`;
}

/**
 * The days a time-audit warning happened on. A person is flagged on their
 * PERIOD ratio (sum production / sum working); these are the days whose own
 * ratio sits on the same side of the band. Never empty for a flagged person:
 * the period ratio is a working-weighted average of the daily ones. Compared
 * by multiplication, so a day with production but no working minutes counts
 * as over, not as a divide-by-zero.
 */
export function warnDays(days: { date: string; w: number; p: number }[], over: boolean, low: number, high: number): string[] {
  return days
    .filter((d) => (over ? d.p * 100 > d.w * high : d.p * 100 < d.w * low))
    .map((d) => d.date)
    .sort();
}

/** "3 Sep, 5 Sep, 9 Sep +2 more": the first `max` days, year dropped (the period label carries it). */
export function dayList(dates: string[], max = 3): string {
  const shown = dates.slice(0, max).map((d) => dayLabel(d).replace(/ \d{4}$/, ""));
  return shown.join(", ") + (dates.length > max ? ` +${dates.length - max} more` : "");
}

/**
 * The period a view actually reads, from the period in the URL.
 *
 * A BARE URL (nothing picked yet: monthly, no month, no day) opens on TODAY -
 * this month with `day` = today - because the daily check is the common visit
 * (owner 2026-09-22). Every dated figure then narrows to the day via inFocus,
 * while trend charts keep drawing the whole month around it. Clearing the
 * highlight writes the month into the URL, so it stays cleared. The
 * callers' list always holds the current month (monthsForPicker), so a new
 * month opens from its first day even before its first sales order.
 *
 * Overview and Sales are the exception (owner 2026-09-21): they are read by
 * the month, so the shells pass `openOnToday` = false for them (see
 * opensOnToday) and a bare URL resolves to the plain month. A day the user
 * picked themselves is still honoured on every tab.
 *
 * Otherwise an unset or unknown month resolves to the newest month that
 * exists. DERIVED, never synced with an effect.
 */
export function resolvePeriod(period: Period, months: string[], today: string, openOnToday = true): Period {
  const thisMonth = today.slice(0, 7);
  // No months = the feed has not loaded (or failed). The month must not be ""
  // then: the Command Center cards read "" as all-time and chart 12 weeks.
  const known = (m: string) => months.length === 0 || months.includes(m);
  if (period.mode === "monthly" && !period.month && !period.day && known(thisMonth)) {
    return openOnToday ? { mode: "monthly", month: thisMonth, day: today } : { mode: "monthly", month: thisMonth };
  }
  const month = period.month && known(period.month) ? period.month : (months[months.length - 1] ?? thisMonth);
  return { ...period, month };
}

/** Tabs whose bare URL opens on the MONTH, not on today. Same keys on desktop and /m. */
// Merged dashboard (owner 2026-10-17): every tab opens on the month to date —
// a tab opening on "today" read like a whole-month figure (RM 1,741.69 of
// production cost was one day).
const MONTHLY_TABS = new Set(["overview", "sales", "ocr", "operations", "people", "service", "finance"]);

export function opensOnToday(tab: string | undefined): boolean {
  return !MONTHLY_TABS.has(tab ?? "");
}

/**
 * The months the picker offers: the ones with sales, plus the current Malaysia
 * month, so a new month can be opened before its first order. An empty list
 * stays empty: resolvePeriod reads that as "the feed has not loaded".
 */
export function monthsForPicker(months: string[], today: string): string[] {
  const now = today.slice(0, 7);
  return months.length === 0 || months.includes(now) ? months : [...months, now].sort();
}

/**
 * The day turned while the dashboard was open. Somebody on today, this month, this
 * quarter or this year moves on with it; any other period stays as picked.
 */
export function rollPeriod(p: Period, was: string, now: string): Period {
  const [wasYm, nowYm] = [was.slice(0, 7), now.slice(0, 7)];
  if (p.day) return p.day === was ? { mode: "monthly", month: nowYm, day: now } : p;
  if (wasYm === nowYm) return p;
  if (p.mode === "range") return quarterOfPeriod(p) === quarterKeyOf(wasYm) ? quarterPeriod(quarterKeyOf(nowYm), now) : p;
  return p.month === wasYm ? { mode: p.mode, month: nowYm } : p;
}

// ---- Period picker logic (pure: tests/dashboard-period.test.mjs) ----------
// Shared by the desktop PeriodPicker and the /m PeriodChip so a phone and a
// desktop step, preset and highlight identically.

/** Distinct YYYY years the book has a month in, oldest first. */
export function yearsWithData(months: string[]): string[] {
  return [...new Set(months.map((m) => m.slice(0, 4)))].sort();
}

/**
 * One step of the < > arrows. They move by whatever the mode MEASURES: a year
 * in YTD (landing on the newest month that year has, so YTD covers all of it),
 * otherwise a month - and a range steps back out to a plain month rather than
 * sliding a window whose length nobody asked to keep. Targets are resolved
 * against the months the book actually has; a direction with no data is null.
 */
export function stepPeriod(period: Period, months: string[], dir: -1 | 1): Period | null {
  if (period.mode === "ytd") {
    const years = yearsWithData(months);
    const yi = years.indexOf(period.month.slice(0, 4));
    const target = years[yi + dir];
    if (yi < 0 || !target) return null;
    const last = months.filter((m) => m.startsWith(target)).pop();
    return last ? { mode: "ytd", month: last } : null;
  }
  const next = months[months.indexOf(period.month) + dir];
  return next ? { mode: "monthly", month: next } : null;
}

/**
 * One calendar day, uncapped going back (a past day with nothing sold is a
 * real answer - see periodPresets), never past `maxDay` going forward (an
 * unknowable future day is not). Not bounded to `months` - unlike the month
 * and year steppers, the Day view genuinely means every calendar day, so a
 * gap in the book should show empty rather than be skipped over.
 */
export function stepDay(day: string, delta: number, maxDay: string): string | null {
  const [y, m, d] = day.split("-").map(Number);
  const next = ymd(new Date(y, m - 1, d + delta));
  return next <= maxDay ? next : null;
}

/**
 * Today / Yesterday / Last 7 Days.
 *
 * Today and Yesterday mean the real calendar day - same as `resolvePeriod`'s
 * default-open day, so the picker never claims two different dates are
 * "today". A day with no sales yet shows empty, same as a fresh page load
 * already does; that is a real answer, not a reason to relabel yesterday.
 *
 * Last 7 Days stays anchored to the newest day the book ACTUALLY has, not the
 * end of the newest month (owner 2026-09-21: that made it select Sep 24-30
 * when data stopped on Sep 15, an all-zero window) - a relative multi-day
 * window has no calendar meaning of its own to preserve the way a single
 * named day does.
 */
export function periodPresets(latestDay: string | undefined, months: string[], today: string): { label: string; period: Period }[] {
  const one = (label: string, day: string) => ({ label, period: { mode: "monthly" as const, month: day.slice(0, 7), day } });
  const iso = latestDay || (months.length ? `${months[months.length - 1]}-01` : "");
  if (!iso && !today) return [];
  const last7: { label: string; period: Period }[] = [];
  if (iso) {
    const [y, m, d] = iso.split("-").map(Number);
    const back = (n: number) => ymd(new Date(y, m - 1, d - n));
    const from = back(6);
    last7.push({ label: "Last 7 Days", period: { mode: "range", month: from.slice(0, 7), from, to: back(0), label: "Last 7 Days" } });
  }
  if (!today) return last7;
  const [ty, tm, td] = today.split("-").map(Number);
  const todayBack = (n: number) => ymd(new Date(ty, tm - 1, td - n));
  return [one("Today", todayBack(0)), one("Yesterday", todayBack(1)), ...last7];
}

/** Is this preset the current selection? */
export function presetActive(preset: Period, period: Period): boolean {
  return preset.mode === "range"
    ? period.mode === "range" && period.from === preset.from && period.to === preset.to
    : period.day === preset.day;
}

/**
 * Monday-first calendar cells for YYYY-MM: leading nulls, then each YYYY-MM-DD.
 * Anything that is not a month is [] - the period's month is "" until the feed
 * has loaded, and `Array(NaN)` throws a RangeError that took the whole /m
 * dashboard down on first paint.
 */
export function calendarCells(viewMonth: string): (string | null)[] {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(viewMonth)) return [];
  const [y, m] = viewMonth.split("-").map(Number);
  // JS getDay() is Sunday=0, so shift by one and wrap.
  const lead = (new Date(y, m - 1, 1).getDay() + 6) % 7;
  const days = new Date(y, m, 0).getDate();
  return [
    ...Array<null>(lead).fill(null),
    ...Array.from({ length: days }, (_, i) => `${viewMonth}-${String(i + 1).padStart(2, "0")}`),
  ];
}

/** YYYY-MM moved by `delta` months (a non-month comes back unchanged). */
export function shiftMonth(month: string, delta: number): string {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return month;
  const [y, m] = month.split("-").map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

export function ymd(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// True when an ISO-ish date string falls inside the selected period. YTD means
// the whole calendar year the selected month belongs to.
export function inPeriod(p: Period, date: string | null | undefined): boolean {
  if (!date) return false;
  const d = String(date).slice(0, 10);
  if (p.mode === "range") {
    if (!p.from || !p.to) return false;
    return d >= p.from && d <= p.to;
  }
  if (!p.month) return false;
  if (p.mode === "monthly") return d.startsWith(p.month);
  // YTD here means the WHOLE year the selected month sits in (owner
  // 2026-09-15), NOT Jan-through-that-month. Pressing YTD while on April used
  // to cut the window at April and hide May onward, which read as the toggle
  // losing data rather than widening to the year.
  return d.slice(0, 4) === p.month.slice(0, 4);
}

// The comparable previous period: the month before in Monthly, the whole
// previous year in YTD, an equal-length window before a range.
export function previousPeriod(p: Period, months: string[]): Period | null {
  // A range compares against the window of equal length immediately before it,
  // so "last 7 days" is measured against the 7 days before that — not against
  // a calendar month of a different size.
  if (p.mode === "range") {
    if (!p.from || !p.to) return null;
    const from = new Date(p.from + "T00:00:00");
    const to = new Date(p.to + "T00:00:00");
    const days = Math.round((to.getTime() - from.getTime()) / 86400000) + 1;
    const prevTo = new Date(from.getTime() - 86400000);
    const prevFrom = new Date(prevTo.getTime() - (days - 1) * 86400000);
    return { mode: "range", month: p.month, from: ymd(prevFrom), to: ymd(prevTo) };
  }
  if (!p.month) return null;
  if (p.mode === "monthly") {
    const i = months.indexOf(p.month);
    return i > 0 ? { mode: "monthly", month: months[i - 1] } : null;
  }
  // Whole previous year against whole current year — a part-year comparison
  // would not match what the window now covers.
  const prevYear = String(Number(p.month.slice(0, 4)) - 1);
  const lastOfPrev = [...months].filter((m) => m.slice(0, 4) === prevYear).pop();
  return lastOfPrev ? { mode: "ytd", month: lastOfPrev } : null;
}

// The rows a "focused" panel should read: the single highlighted day when one
// is picked (chart click or datepicker), otherwise the whole period. Charts
// keep using inPeriod so they still draw the whole month around the highlight.
export function inFocus(p: Period, date: string | null | undefined): boolean {
  if (p.day) return String(date ?? "").slice(0, 10) === p.day;
  return inPeriod(p, date);
}

/**
 * Overall efficiency for the period: total earned production minutes divided
 * by total clocked working minutes (performance.byDay from the prototype
 * route). A weighted total, not an average of each person's %. Null when
 * nobody clocked any time, so the card shows a dash, not 0%. The Employees
 * and Operations overview cards both read this, so they cannot disagree.
 *
 * Days with no clocked production time are skipped entirely. Job cards finish
 * during the day but working hours are entered after it, so today (and any day
 * whose hours are not in yet) carries earned minutes with nothing to divide
 * them by. Counting them pushed the month's figure up (MEASURED 2026-09-25:
 * 95.0% with today's 105.8h of earned time vs 92.9% without).
 */
export function hasKeyedHours(day: { workingMinutes: number }): boolean {
  return day.workingMinutes > 0;
}

export function overallEfficiencyPct(
  byDay: readonly HelperAwareDay[],
  p: Period,
): number | null {
  return efficiencyPair(byDay.filter((d) => inFocus(p, d.date))).pct;
}

// ---------------------------------------------------------------------------
// Helpers / 杂工 (owner 2026-11-11). Production Hours keep helpers; production
// efficiency leaves them out; "Overall" is everyone. The feed carries the
// helper part of each day (helperWorkingMinutes / helperProductionMinutes) and
// flags helper rows (isHelper) — see src/api/lib/workforce-perf.ts.
// ---------------------------------------------------------------------------
export type HelperAwareDay = {
  date: string;
  workingMinutes: number;
  productionMinutes: number;
  helperWorkingMinutes?: number;
  helperProductionMinutes?: number;
};

/** Production efficiency of one day (helpers left out); null with no producer time. */
export function prodEffOfDay(d: Omit<HelperAwareDay, "date">): number | null {
  // Overall (owner 2026-12-09) — helpers in.
  const w = d.workingMinutes;
  return w > 0 ? (d.productionMinutes / w) * 100 : null;
}

/**
 * Production efficiency + Overall over some days. Days with no clocked time
 * are skipped (hours land after the day; see overallEfficiencyPct).
 */
export function efficiencyPair(days: readonly Omit<HelperAwareDay, "date">[]): {
  pct: number | null;
  overallPct: number | null;
  helperMinutes: number;
} {
  let w = 0, p = 0, hw = 0;
  for (const d of days) {
    if (!hasKeyedHours(d)) continue;
    w += d.workingMinutes;
    p += d.productionMinutes;
    hw += d.helperWorkingMinutes ?? 0;
  }
  return {
    // Overall (owner 2026-12-09) — helpers in.
    pct: w > 0 ? (p / w) * 100 : null,
    overallPct: w > 0 ? (p / w) * 100 : null,
    helperMinutes: hw,
  };
}

/** Per-worker rows of a day → the same pair, with each row's isHelper flag. */
export function workerRowsPair(rows: readonly { workingMinutes: number; productionMinutes: number; isHelper?: boolean }[]) {
  let w = 0, p = 0, hw = 0, hp = 0;
  for (const x of rows) {
    w += x.workingMinutes;
    p += x.productionMinutes;
    if (x.isHelper) { hw += x.workingMinutes; hp += x.productionMinutes; }
  }
  return efficiencyPair([{ workingMinutes: w, productionMinutes: p, helperWorkingMinutes: hw, helperProductionMinutes: hp }]);
}

/**
 * One worker's day-by-day hours for the Efficiency drill-down, read from
 * performance.byDay[].workers. EVERY calendar day of a monthly or range period
 * is returned, so a day off shows as an empty slot and the x axis reads as the
 * month. YTD would be 365 slots, so it keeps only the days the person worked.
 * `eff` is null when nothing was clocked that day: no ratio to draw.
 */
export function workerDays(
  byDay: readonly { date: string; workers?: readonly { workerId: string; workingMinutes: number; productionMinutes: number }[] }[],
  workerId: string,
  p: Period,
): { date: string; workingMinutes: number; productionMinutes: number; eff: number | null }[] {
  const hit = new Map<string, { w: number; p: number }>();
  for (const d of byDay) {
    if (!inPeriod(p, d.date)) continue;
    const x = d.workers?.find((r) => r.workerId === workerId);
    if (!x) continue;
    const k = d.date.slice(0, 10);
    const cur = hit.get(k) ?? { w: 0, p: 0 };
    hit.set(k, { w: cur.w + x.workingMinutes, p: cur.p + x.productionMinutes });
  }
  let dates = [...hit.keys()].sort();
  if (p.mode !== "ytd") {
    const [y, m] = p.month.split("-").map(Number);
    const from = p.mode === "range" ? p.from : `${p.month}-01`;
    const to = p.mode === "range" ? p.to : `${p.month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}`;
    dates = [];
    if (from && to) {
      for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86400000) {
        dates.push(new Date(t).toISOString().slice(0, 10));
      }
    }
  }
  return dates.map((date) => {
    const v = hit.get(date) ?? { w: 0, p: 0 };
    return { date, workingMinutes: v.w, productionMinutes: v.p, eff: v.w > 0 ? (v.p / v.w) * 100 : null };
  });
}

// Sub-tab strips live in the page's sticky row (next to the period picker), so
// the keys are shared between the shell and the views.
// Tabs and sub-tabs are named after the FUNCTION, never the person who reads
// them: a chart has one home, and whoever holds the role opens that home.
// Merged dashboard (owner 2026-10-16): sub-tabs that read the same data were
// folded together — Employees Overview into Efficiency, Output + Plan vs Actual
// into Output, Service Performance + Top issues into Report, Overdue +
// Approvals into To do. Old links resolve through LEGACY.
export const PEOPLE_SUBS = [
  { key: "efficiency", label: "Efficiency" }, // headcount, hours, efficiency, department ledger
  { key: "time", label: "Attendance" },
] as const;
export const OPS_SUBS = [
  { key: "overview", label: "Overview" },
  { key: "production", label: "Output & Cost" }, // completed, plan vs actual, cost, materials (owner 2026-10-17)
  { key: "floor", label: "Floor Live" }, // who is where right now, from dept QR scans (owner 2026-11-10)
] as const;
export type PeopleSub = (typeof PEOPLE_SUBS)[number]["key"];
export type OpsSub = (typeof OPS_SUBS)[number]["key"];
export const SERVICE_SUBS = [
  { key: "overview", label: "Report" }, // cases, closing time, root causes
  { key: "overdue", label: "To do" }, // overdue cases + pending approvals
] as const;
export type ServiceSub = (typeof SERVICE_SUBS)[number]["key"];
export const FIN_SUBS = [
  { key: "perhead", label: "Per head" },
  { key: "returns", label: "Returns & balance sheet" },
  { key: "outlook", label: "Outlook & P/E" },
] as const;
export type FinSub = (typeof FIN_SUBS)[number]["key"];

/** Over-reporting steps of the daily warning audit, highest first. */
export const OVER_TIERS = [1000, 500, 300, 150] as const;
export type AuditTier = (typeof OVER_TIERS)[number] | "low";

/**
 * Tier for one person-day efficiency %: the highest over-reporting step it is
 * ABOVE, "low" under the floor, null inside the band (floor..150 inclusive).
 */
export function auditTier(effPct: number, low = 90): AuditTier | null {
  const over = OVER_TIERS.find((t) => effPct > t);
  if (over) return over;
  return effPct < low ? "low" : null;
}

/**
 * Outsourced labour (owner 2026-10-17: "outsourced 不应该算是一个工作的人"):
 * employee no. OSC-… or a name starting "OUTSOURCE". Their hours and cost stay
 * in the totals; they are not counted as people (headcount, present / not in,
 * per-person averages, the ranking).
 */
export function isOutsourced(
  w: { empNo?: string | null; name?: string | null; isOutsource?: boolean | number | null } | null | undefined,
): boolean {
  if (!w) return false;
  // The worker's isOutsource flag decides (owner 2026-11-21: one rule); the
  // name pattern is only a fallback for an older feed without the flag.
  if (w.isOutsource !== undefined && w.isOutsource !== null) return w.isOutsource === true || w.isOutsource === 1;
  return /^OSC/i.test(w.empNo ?? "") || /^OUTSOURCE/i.test((w.name ?? "").trim());
}

// A feed worker counted on a DAY / in a PERIOD by the one employment rule
// (src/lib/employment.ts, owner 2026-11-21): a joiner counts from their join
// date, a leaver through their last day — not by today's status. An older feed
// without the dates falls back to its countsToHeadcount flag.
type HeadcountWorker = {
  empNo?: string | null;
  status?: string | null;
  joinDate?: string | null;
  resignedAt?: string | null;
  countsToHeadcount: boolean;
};
export function countsOn(w: HeadcountWorker, day: string): boolean {
  if (w.joinDate === undefined && w.resignedAt === undefined) return w.countsToHeadcount;
  return employedOn(w, day);
}
export function countsDuring(w: HeadcountWorker, from: string, to: string): boolean {
  if (w.joinDate === undefined && w.resignedAt === undefined) return w.countsToHeadcount;
  return employedDuring(w, from, to);
}

/** The working days a person was EXPECTED in: only days they were employed
 *  (joined, not yet past their last day). A day before joining or after the
 *  last working day is never "not in" (owner 2026-11-21: SAN WIN worked her
 *  one day and showed "10 days not in"). With no join date on record, days
 *  before the first clock-in are skipped as before. */
export function expectedWorkDays(w: HeadcountWorker, workDays: readonly string[], firstIn: string | null | undefined): string[] {
  const hasDates = !(w.joinDate === undefined && w.resignedAt === undefined);
  const join = String(w.joinDate ?? "").slice(0, 10);
  const from = join || firstIn || workDays[0] || "";
  return workDays.filter((d) => d >= from && (!hasDates || employedOn(w, d)));
}
