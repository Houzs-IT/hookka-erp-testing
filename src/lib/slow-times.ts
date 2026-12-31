// When is it slow: one day's measured waits, sorted into the parts of the working day, with the pages people waited
// on in each part. Read by GET /api/admin/health/slow-times and by the report to the IT Hub.
import { normalise, titleForPath } from "./route-titles";

/** What the browsers reported for one page, one person and one minute. Times are UTC, "YYYY-MM-DD HH:MM:SS". */
export type WaitRow = {
  at: string;
  /** nothing came for 15 seconds; false = an answer took longer than 3 seconds */
  blank: boolean;
  route: string;
  /** "" = a phone that did not say whose it is */
  who: string;
  endpoint: string;
  n: number;
  worstMs: number;
  /** no answer reached the browser: the internet there was away, or it gave up waiting */
  lost?: boolean;
  /** of those: the connection broke off, so the system was not asked or not heard */
  broken?: boolean;
};
export type OpenRow = { at: string; route: string; n: number };

/** `requests` = what the page was waiting for, the most often slow first. */
export type SlowPage = { name: string; waits: number; blank: number; /** of the waits, those in which an answer never came */ lost: number; /** of those, the connection broke off */ broken: number; people: number; worstMs: number; opens: number; requests: { path: string; n: number }[] };
/** `fromMin` = minutes after midnight, Malaysia time. */
export type SlowPart = { key: string; label: string; fromMin: number; hours: string; opens: number; waits: number; lost: number; broken: number; pages: SlowPage[] };
export type SlowTimes = { day: string; parts: SlowPart[] };

/** One day's waits of over 3 seconds, next to the pages opened that day. */
export type DayWaits = { day: string; waits: number; opens: number };

// More than one page in twenty kept somebody waiting; a handful of waits on a quiet day is not a pattern.
export const SLOW_WAITS_SHARE = 0.05;
export const SLOW_WAITS_MIN = 20;

/** The one test for the System Health banner and the IT Hub check "When is it slow". */
export const tooManyWaits = (w: { waits: number; opens: number }): boolean => w.waits >= SLOW_WAITS_MIN && w.waits > w.opens * SLOW_WAITS_SHARE;

export function dayWaits(t: SlowTimes | null): DayWaits | null {
  if (!t) return null;
  const total = (of: "waits" | "opens") => t.parts.reduce((n, p) => n + p[of], 0);
  return { day: t.day, waits: total("waits"), opens: total("opens") };
}

const MYT_MS = 8 * 3_600_000;
const DAY_MIN = 1440;
const NOON_BREAK = 13 * 60;

const hhmm = (min: number): string => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

type Part = { key: string; label: string; from: number; to: number };

/** A day holds the end of last night and the beginning of the next one. */
export const hoursOf = (p: Pick<Part, "from" | "to">): string => (p.from < p.to ? `${hhmm(p.from)} – ${hhmm(p.to)}` : `Before ${hhmm(p.to)} and after ${hhmm(p.from)}`);

/** The day cut around the shift. The last part runs over midnight. */
export function partsOfDay(shiftStartMin: number, shiftEndMin: number): Part[] {
  const cuts = [shiftStartMin - 30, shiftStartMin + 60, NOON_BREAK, shiftEndMin - 30, shiftEndMin + 60];
  const inOrder = cuts.every((c, i) => c >= 0 && c < DAY_MIN && (i === 0 || c > cuts[i - 1]!));
  const [a, b, c, d, e] = (inOrder ? cuts : [450, 540, NOON_BREAK, 1050, 1140]) as [number, number, number, number, number];
  return [
    { key: "start", label: "Start of work", from: a, to: b },
    { key: "morning", label: "Morning", from: b, to: c },
    { key: "afternoon", label: "Afternoon", from: c, to: d },
    { key: "end", label: "End of work", from: d, to: e },
    { key: "night", label: "Evening and night", from: e, to: a },
  ];
}

const minuteUtc = (at: string): number => Math.floor(Date.parse(`${at.trim().replace(" ", "T").replace(/Z$/, "")}Z`) / 60_000);
const minuteOfDay = (at: string): number => (minuteUtc(at) + MYT_MS / 60_000) % DAY_MIN;

/** The page as its menu calls it; the phone's own screens say so. */
export function pageName(route: string): string {
  const path = normalise(route.split("?")[0] ?? "");
  const phone = /^\/m(?=\/|$)/.test(path);
  const name = titleForPath(phone ? path.slice(2) || "/" : path);
  return phone ? `${name} (phone)` : name;
}

/** Nobody waits for these: the numbers in the menu, and the AI reading a scanned order while its list shows how far it is. */
const BEHIND_THE_PAGE = /^\/api\/(shell\/badges|scan-queue\/batch\/[^/]+\/work)$/;

type Acc = { opens: number; worstMs: number; asked: Map<string, number>; known: Map<string, { all: Set<number>; blank: Set<number>; lost: Set<number>; broken: Set<number> }>; unknown: Map<number, Map<string, number>>; unknownLost: Map<number, number>; unknownBroken: Map<number, number>; unknownBlank: number };
const emptyAcc = (): Acc => ({ opens: 0, worstMs: 0, asked: new Map(), known: new Map(), unknown: new Map(), unknownLost: new Map(), unknownBroken: new Map(), unknownBlank: 0 });

/** Minutes that follow each other are one wait. */
function runs(minutes: Set<number>): number {
  let n = 0;
  for (const m of minutes) if (!minutes.has(m - 1)) n++;
  return n;
}
/** Those of them with such a minute in it. */
function runsWith(minutes: Set<number>, such: Set<number>): number {
  let n = 0;
  for (const m of minutes) {
    if (minutes.has(m - 1)) continue;
    let at = m;
    while (minutes.has(at) && !such.has(at)) at++;
    if (minutes.has(at)) n++;
  }
  return n;
}
const sum = (list: Iterable<number>): number => [...list].reduce((a, b) => a + b, 0);

function toPage(name: string, a: Acc): SlowPage {
  // Phones that did not say whose they are cannot be told apart: the most answers one request was slow with in that
  // minute is how many of them were waiting.
  const unknown = sum([...a.unknown.values()].map((byRequest) => Math.max(...byRequest.values())));
  const known = [...a.known.values()];
  return {
    name,
    waits: unknown + sum(known.map((k) => runs(k.all))),
    blank: a.unknownBlank + sum(known.map((k) => runs(k.blank))),
    lost: sum(a.unknownLost.values()) + sum(known.map((k) => runsWith(k.all, k.lost))),
    broken: sum(a.unknownBroken.values()) + sum(known.map((k) => runsWith(k.all, k.broken))),
    people: a.known.size,
    worstMs: Math.round(a.worstMs),
    opens: a.opens,
    requests: [...a.asked].sort((x, y) => y[1] - x[1]).slice(0, 3).map(([path, n]) => ({ path, n })),
  };
}

export function slowTimes(day: string, waits: WaitRow[], opens: OpenRow[], shift: { startMin: number; endMin: number }): SlowTimes {
  const parts = partsOfDay(shift.startMin, shift.endMin);
  const pages = parts.map(() => new Map<string, Acc>());
  const acc = (at: string, route: string): Acc | null => {
    const min = minuteOfDay(at);
    if (!Number.isFinite(min)) return null;
    const found = parts.findIndex((p) => min >= p.from && min < p.to);
    const byName = pages[found < 0 ? parts.length - 1 : found]!;
    const name = pageName(route);
    if (!byName.has(name)) byName.set(name, emptyAcc());
    return byName.get(name)!;
  };
  for (const o of opens) {
    const a = acc(o.at, o.route);
    if (a) a.opens += o.n;
  }
  for (const w of waits) {
    if (!w.blank && BEHIND_THE_PAGE.test(w.endpoint)) continue;
    const a = acc(w.at, w.route);
    if (!a) continue;
    const minute = minuteUtc(w.at);
    a.worstMs = Math.max(a.worstMs, w.worstMs);
    if (w.endpoint) a.asked.set(w.endpoint, (a.asked.get(w.endpoint) ?? 0) + w.n);
    if (w.who) {
      const k = a.known.get(w.who) ?? { all: new Set<number>(), blank: new Set<number>(), lost: new Set<number>(), broken: new Set<number>() };
      k.all.add(minute);
      if (w.blank) k.blank.add(minute);
      if (w.lost) k.lost.add(minute);
      if (w.broken) k.broken.add(minute);
      a.known.set(w.who, k);
    } else {
      const byRequest = a.unknown.get(minute) ?? new Map<string, number>();
      byRequest.set(w.endpoint, (byRequest.get(w.endpoint) ?? 0) + w.n);
      a.unknown.set(minute, byRequest);
      if (w.blank) a.unknownBlank += w.n;
      if (w.lost) a.unknownLost.set(minute, Math.max(a.unknownLost.get(minute) ?? 0, w.n));
      if (w.broken) a.unknownBroken.set(minute, Math.max(a.unknownBroken.get(minute) ?? 0, w.n));
    }
  }
  return {
    day,
    parts: parts.map((p, i) => {
      const all = [...pages[i]!].map(([name, a]) => toPage(name, a));
      return {
        key: p.key,
        label: p.label,
        fromMin: p.from,
        hours: hoursOf(p),
        opens: sum(all.map((x) => x.opens)),
        waits: sum(all.map((x) => x.waits)),
        lost: sum(all.map((x) => x.lost)),
        broken: sum(all.map((x) => x.broken)),
        pages: all.filter((x) => x.waits > 0).sort((x, y) => y.waits - x.waits || y.worstMs - x.worstMs),
      };
    }),
  };
}

/** The UTC limits of a Malaysian day, as the measurements spell a time. */
export function dayLimitsUtc(day: string): { from: string; to: string } {
  const start = Date.parse(`${day}T00:00:00Z`) - MYT_MS;
  const spell = (ms: number): string => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
  return { from: spell(start), to: spell(start + DAY_MIN * 60_000) };
}
