// `(1234.5).toLocaleString("en-MY", …)` builds a new formatter on every call:
// 36 µs in Chrome on a computer, more on a phone. The Finance dashboard spent a
// third of its longest freeze there, Planning most of it, and some 320 places
// write numbers or dates this way. So the browser's own functions are given a
// memory: one formatter per language and options, the same text at 1/30 of the time.
//
// Imported by src/main.tsx before the screens. Anything unusual goes to the browser's
// own function untouched. A formatter keeps the time zone the page was opened in.

type Options = Record<string, unknown>;

/** Far more than the app uses; a page that makes up options cannot fill the memory. */
const MOST = 300;

const DAY = ["weekday", "year", "month", "day"];
const CLOCK = ["dayPeriod", "hour", "minute", "second", "fractionalSecondDigits"];

/** One formatter per language and options, or null when the arguments are out of the ordinary. */
function keeper<F>(make: (locales: string | undefined, options: Options) => F | null) {
  const kept = new Map<string, F>();
  return (locales: unknown, options: unknown): F | null => {
    const none = locales === undefined || (Array.isArray(locales) && locales.length === 0);
    if (!none && typeof locales !== "string") return null;
    if (options !== undefined && (options === null || typeof options !== "object")) return null;
    const key = `${none ? "" : locales}|${options ? JSON.stringify(options) : ""}`;
    const known = kept.get(key);
    if (known) return known;
    const made = make(none ? undefined : (locales as string), { ...(options as Options | undefined) });
    if (made && kept.size < MOST) kept.set(key, made);
    return made;
  };
}

const has = (options: Options, names: string[]) => names.some((name) => options[name] !== undefined);

function dates(asked: string[], fill: Options) {
  return keeper((locales, options) => {
    if (has(options, ["dateStyle", "timeStyle"])) {
      // The full form takes a style as it is; the other two refuse some of them.
      return asked.length === DAY.length + CLOCK.length ? new Intl.DateTimeFormat(locales, options) : null;
    }
    return new Intl.DateTimeFormat(locales, has(options, asked) ? options : { ...options, ...fill });
  });
}

const YMD = { year: "numeric", month: "numeric", day: "numeric" };
const HMS = { hour: "numeric", minute: "numeric", second: "numeric" };

type Writes = { toLocaleString: (...args: never[]) => string };

export function keepFormats(numbers: Writes = Number.prototype, days: Date = Date.prototype): void {
  const number = keeper((locales, options) => new Intl.NumberFormat(locales, options));
  const plainNumber = numbers.toLocaleString as (locales?: unknown, options?: unknown) => string;
  numbers.toLocaleString = function (this: number, locales?: unknown, options?: unknown) {
    const format = number(locales, options);
    return format ? format.format(Number(this)) : plainNumber.call(this, locales, options);
  };

  const ways = [
    ["toLocaleString", dates([...DAY, ...CLOCK], { ...YMD, ...HMS })],
    ["toLocaleDateString", dates(DAY, YMD)],
    ["toLocaleTimeString", dates(CLOCK, HMS)],
  ] as const;
  for (const [name, kept] of ways) {
    const plain = days[name] as (locales?: unknown, options?: unknown) => string;
    days[name] = function (this: Date, locales?: unknown, options?: unknown) {
      const at = this.getTime();
      const format = Number.isNaN(at) ? null : kept(locales, options);
      return format ? format.format(at) : plain.call(this, locales, options);
    };
  }
}
