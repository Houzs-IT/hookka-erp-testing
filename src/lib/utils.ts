import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";
import {
  SUCCESS,
  WARNING,
  WARNING_HIGH,
  DANGER,
  INFO,
  NEUTRAL,
  ACCENT_PLUM,
  type SemanticStyle,
} from "./design-tokens";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

// Per-currency cache — constructing Intl.NumberFormat per money cell was a
// chunk of grid render cost. Almost every call is MYR, so this is effectively
// one cached formatter. (2026-06-04 perf pass.)
//
// TWO formatters per currency, not one (2026-08-15). Malaysian trade prices
// hardware by the piece at sub-cent rates — a supplier invoice for nail legs
// reads "600 PCS @ 0.05500 = 33.00". Rendered at a fixed 2 decimals that unit
// price becomes RM0.06, and 600 × RM0.06 is RM36.00: RM3 of invented cost on
// one line, with nothing on screen looking wrong.
//
// So: 2 decimals is the FLOOR, 4 is the ceiling, and digits 3 and 4 appear only
// when the value actually carries them. RM33 still renders "RM33.00" — the
// common case is untouched, which is why this is safe to apply everywhere.
const CURRENCY_FMTS = new Map<string, Intl.NumberFormat>();
const CURRENCY_FMTS_4DP = new Map<string, Intl.NumberFormat>();

function currencyFmt(
  cache: Map<string, Intl.NumberFormat>,
  currency: string,
  maximumFractionDigits: number,
): Intl.NumberFormat {
  let fmt = cache.get(currency);
  if (!fmt) {
    fmt = new Intl.NumberFormat("en-MY", {
      style: "currency",
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits,
    });
    cache.set(currency, fmt);
  }
  return fmt;
}

export function formatCurrency(sen: number, currency = "MYR"): string {
  // Convert first: NUMERIC columns reach the browser as strings ("1200.0000").
  // A missing figure is a dash, never "RMNaN".
  const n = sen == null ? Number.NaN : Number(sen);
  if (!Number.isFinite(n)) return "—";
  // Whole sen — the overwhelming majority — takes the 2dp formatter unchanged.
  // Number.isInteger on the sen value is the exact test: it is true precisely
  // when the amount needs no third or fourth digit.
  const needsExtra = !Number.isInteger(n);
  const fmt = needsExtra
    ? currencyFmt(CURRENCY_FMTS_4DP, currency, 4)
    : currencyFmt(CURRENCY_FMTS, currency, 2);
  return fmt.format(n / 100);
}

/**
 * An RM amount as plain text for an input field — no "RM" prefix, no grouping
 * separators (a `type="number"` input rejects those).
 *
 * Same rule as formatCurrency: 2 decimals always, the third and fourth only
 * when the value carries them. 25.5 → "25.50"; 0.055 → "0.055"; 0.0035 →
 * "0.0035". Trailing zeros beyond the second decimal are dropped so a plain
 * price never grows spurious digits.
 */
export function formatMoneyText(rm: number): string {
  if (!Number.isFinite(rm)) return "";
  const fixed = rm.toFixed(4);
  // Trim only the zeros in positions 3-4, never the mandatory first two.
  const trimmed = fixed.replace(/(\.\d{2}\d*?)0+$/, "$1");
  return trimmed;
}

// Hoisted once at module load. Constructing Intl.NumberFormat is the single
// most expensive formatting primitive (~tens of µs); the data grid calls
// formatNumber for every visible numeric cell on every render, so a fresh
// construct per call was a measurable chunk of the front-end jank
// (longTaskCount). Output is byte-identical. (2026-06-04 perf pass.) On first use: the
// server pays some 50 ms for the first formatter, at every start.
let numFmt: Intl.NumberFormat | undefined;
export function formatNumber(n: number): string {
  return (numFmt ??= new Intl.NumberFormat("en-MY")).format(n);
}

export function formatDate(date: Date | string): string {
  // Empty or unreadable reads "-", never "Invalid Date" or 01/01/1970.
  const d = date ? new Date(date) : null;
  if (!d || Number.isNaN(d.getTime())) return "-";
  return d.toLocaleDateString("en-MY", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });
}

/**
 * Today's date as YYYY-MM-DD in Malaysia time (UTC+8).
 *
 * `new Date().toISOString().slice(0,10)` is UTC, so before 08:00 MYT it returns
 * YESTERDAY — wrong for every "today" default the operator saves (production
 * completed date, price effective date, issuance date, …). Use this instead.
 */
export function todayYmdMY(): string {
  return new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** The day in Malaysia of a stored moment ("2026-12-27T23:40:00.000Z" is 28 Dec).
 *  Anything without a time zone (a plain date, a typed date and time) keeps its own day. */
export function dayMY(at: string | null | undefined): string {
  const s = String(at ?? "").trim();
  if (!/T.*(Z|[+-]\d\d:?\d\d)$/.test(s)) return s.slice(0, 10);
  const t = Date.parse(s);
  return Number.isNaN(t) ? "" : new Date(t + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** This month as YYYY-MM in Malaysia time: todayYmdMY()'s month. */
export function monthYmdMY(): string {
  return todayYmdMY().slice(0, 7);
}

/**
 * The Malaysia wall clock as a Date whose UTC fields read Malaysian time.
 * Read it ONLY through getUTC* / setUTC* / toISOString — the local getters
 * would add the machine's own offset on top. For "today + N days" style maths:
 * `const d = mytWallClock(); d.setUTCDate(d.getUTCDate() + 14); d.toISOString().slice(0, 10)`.
 */
export function mytWallClock(): Date {
  return new Date(Date.now() + 8 * 60 * 60 * 1000);
}

export function formatDateTime(date: Date | string): string {
  return new Date(date).toLocaleDateString("en-MY", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * Resolve an arbitrary status string to a `SemanticStyle`.
 *
 * Backed by the canonical palette in `design-tokens.ts` so every
 * status chip in the app is on-brand. New status values that the
 * map doesn't know yet fall back to NEUTRAL.
 *
 * Prefer `<StatusBadge kind="..." value={...} />` in new code — it
 * is kind-aware, so adding a new enum value fails to compile
 * instead of silently falling back. This function exists only for
 * legacy call-sites in Badge variant="status".
 */
export function getStatusColor(status: string): SemanticStyle {
  // positive / approved / completed family
  if (
    status === "COMPLETED" ||
    status === "PASS" ||
    status === "PASSED" ||
    status === "DELIVERED" ||
    status === "SIGNED" ||
    status === "PAID" ||
    status === "ACTIVE" ||
    status === "PRESENT" ||
    status === "POSTED" ||
    status === "RECEIVED" ||
    status === "FULL_MATCH" ||
    status === "APPROVED" ||
    status === "SOLD" ||
    status === "PRODUCTION_READY" ||
    status === "UPHOLSTERED"  // upheld value: progressed, on track
  ) {
    return SUCCESS;
  }

  // arrival pipeline — AT_CUSTOMS maps to WARNING (attention), ARRIVED to SUCCESS
  if (status === "AT_CUSTOMS") {
    return WARNING;
  }
  if (status === "NOT_ARRIVED") {
    return NEUTRAL;
  }
  if (status === "ARRIVED") {
    return SUCCESS;
  }

  // in-motion / in-progress family
  if (
    status === "IN_PROGRESS" ||
    status === "IN_PRODUCTION" ||
    status === "IN_TRANSIT" ||
    status === "CONFIRMED" ||
    status === "SHIPPED" ||
    status === "LOADED" ||
    status === "DISPATCHED" ||
    status === "PICKED" ||
    status === "PENDING_INVOICE" ||
    status === "SENT" ||
    status === "SUBMITTED" ||
    status === "AT_BRANCH" ||
    status === "MEDICAL_LEAVE" ||
    status === "ANNUAL_LEAVE" ||
    status === "CONCEPT" || status === "DESIGN" || status === "PROTOTYPE" ||
    status === "PLANNED" ||
    status === "MINOR" ||
    status === "PACKED"
  ) {
    return INFO;
  }

  // warning: attention, partial, on-hold
  if (
    status === "PENDING" ||
    status === "ON_HOLD" ||
    status === "PAUSED" ||
    status === "HALF_DAY" ||
    status === "CONDITIONAL_PASS" ||
    status === "PARTIAL" ||
    status === "PARTIAL_PAID" ||
    status === "PARTIAL_MATCH" ||
    status === "READY_TO_SHIP" ||
    status === "MAJOR" ||
    status === "TESTING" ||
    status === "RETURNED" ||
    status === "CUSTOMS"
  ) {
    return WARNING;
  }

  // warning-high: slightly worse, not yet critical
  if (
    status === "PARTIAL_RECEIVED" ||
    status === "OVERDUE" ||
    status === "BLOCKED"
  ) {
    return WARNING_HIGH;
  }

  // danger: failed, cancelled, damaged, unbalanced, overdue critical
  if (
    status === "ABSENT" ||
    status === "FAIL" ||
    status === "FAILED" ||
    status === "REVERSED" ||
    status === "MISMATCH" ||
    status === "DAMAGED" ||
    status === "CRITICAL"
  ) {
    return DANGER;
  }

  // equity/special accent — purple family, non-semantic
  if (status === "INVOICED") {
    return ACCENT_PLUM;
  }

  // neutral: draft, rest, inactive, cancelled (dead-letter)
  if (
    status === "DRAFT" ||
    status === "REST_DAY" ||
    status === "CANCELLED" ||
    status === "INACTIVE" ||
    status === "CLOSED" ||
    status === "WAITING" ||
    status === "OBSOLETE" ||
    status === "ORDERED" ||
    status === "PENDING_UPHOLSTERY"
  ) {
    return NEUTRAL;
  }

  // Unknown status — neutral fallback. If you see this in the UI,
  // add it to the appropriate bucket above (or use <StatusBadge>
  // with a `kind` that enforces enum coverage at compile time).
  return NEUTRAL;
}

/**
 * Format a date string to DD/MM/YYYY format.
 * Accepts ISO dates, Date objects, or various date string formats.
 */
export function formatDateDMY(dateStr: string | Date): string {
  if (!dateStr) return "";
  const d = typeof dateStr === "string" ? new Date(dateStr) : dateStr;
  if (isNaN(d.getTime())) return String(dateStr);
  const day = String(d.getDate()).padStart(2, "0");
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const year = d.getFullYear();
  return `${day}/${month}/${year}`;
}

/**
 * Format sen (cents) to "RM 1,234.56" display string.
 */
// Cached formatter (was `amount.toLocaleString(...)` per call, which builds an
// internal Intl object each time). Output byte-identical. (2026-06-04 perf.)
let rmFmt: Intl.NumberFormat | undefined;
export function formatRM(sen: number): string {
  const amount = sen / 100;
  return `RM ${(rmFmt ??= new Intl.NumberFormat("en-MY", { minimumFractionDigits: 2, maximumFractionDigits: 2 })).format(amount)}`;
}

/**
 * The single money-rounding primitive: round a fractional-sen amount to whole
 * sen. Half rounds up (Math.round). Use this everywhere a money value is
 * displayed/stored so the rounding direction is identical across the app.
 */
export function roundSen(amountSen: number): number {
  return Math.round(amountSen);
}

export function bedframePrice3Sen(price2Sen: number | null | undefined): number | null {
  return price2Sen != null && price2Sen > 0 ? roundSen((price2Sen * 11) / 10) : null;
}

/**
 * Round a sen amount UP to a whole ringgit (a multiple of 100 sen).
 *
 * Owner ruling 2026-08-07 ("我全套系统都要整除的"): every line UNIT PRICE the
 * system COMPUTES must land on a whole ringgit, and the direction is UP
 * ("进位"), not nearest — RM 995.14 → RM 996, RM 305.01 → RM 306. An amount
 * that is ALREADY whole comes back unchanged (30500 → 30500); rounding up must
 * never add a ringgit to an exact value.
 *
 * Scope, deliberately narrow:
 *  - UNIT prices only. Line subtotal then follows as `whole unit × qty`, so it
 *    is whole by construction — do NOT re-round subtotals or invoice totals.
 *  - **SST is excluded** (owner: "SST 就不需要"). Never call this on a tax
 *    figure; SST keeps its cents exactly as it computes them today.
 *  - COMPUTED values only. A price the operator typed is left as typed.
 *
 * Fractional-sen input is settled to whole sen first (`roundSen`) so float
 * noise like 30500.0000001 can't silently buy a whole extra ringgit.
 *
 * This is THE round-up primitive. Do not hand-roll `Math.ceil(x / 100) * 100`
 * at a call site — a second copy is how these bugs get born.
 */
export function roundUpToRinggitSen(amountSen: number): number {
  if (!Number.isFinite(amountSen)) return 0;
  const whole = Math.ceil(roundSen(amountSen) / 100) * 100;
  return whole === 0 ? 0 : whole; // normalise -0
}

/**
 * Round a list of fractional-sen `parts` to whole sen so that they sum EXACTLY
 * to `totalSen` — the largest-remainder (Hamilton) method.
 *
 * Why: when a single integer total (e.g. Total Payroll Cost) is broken into
 * parts (per-department labor cost), rounding each part independently can make
 * the rows sum to a sen more or less than the total. Naively shoving that
 * residual into one chosen bucket is arbitrary. Largest-remainder instead floors
 * every part, then hands the leftover sen — one each — to the parts whose
 * dropped fraction was largest (ties broken by the larger part). Every part ends
 * up within a sen of its natural rounded value, the allocation is fair, and the
 * result sums to `totalSen` to the sen. This is THE convention for splitting a
 * money total into displayed parts across the ERP.
 *
 * `totalSen` is rounded to whole sen first. Returns integers in input order.
 */
export function distributeRoundSen(parts: number[], totalSen: number): number[] {
  const n = parts.length;
  if (n === 0) return [];
  const floors = parts.map((p) => Math.floor(p));
  const baseSum = floors.reduce((a, b) => a + b, 0);
  let remainder = Math.round(totalSen) - baseSum; // whole sen still to allocate
  // Indices ordered by descending dropped fraction; ties → larger part first.
  const order = parts
    .map((p, i) => ({ i, frac: p - floors[i] }))
    .sort((a, b) => b.frac - a.frac || parts[b.i] - parts[a.i]);
  const out = floors.slice();
  // Positive residual → add a sen to the largest-fraction parts.
  for (let k = 0; k < n && remainder > 0; k++) {
    out[order[k].i] += 1;
    remainder -= 1;
  }
  // Negative residual (float noise made the floors overshoot) → shave a sen from
  // the smallest-fraction parts.
  for (let k = n - 1; k >= 0 && remainder < 0; k--) {
    out[order[k].i] -= 1;
    remainder += 1;
  }
  // Safety net: in correct use `parts` already sum to ~`totalSen`, so the loops
  // above consume the whole residual and this is a no-op. If a caller passes a
  // total far from Σparts, park the leftover on the largest part so the result
  // ALWAYS sums to totalSen exactly (never a silent mismatch).
  if (remainder !== 0) {
    let big = 0;
    for (let i = 1; i < n; i++) if (out[i] > out[big]) big = i;
    out[big] += remainder;
  }
  return out;
}

/**
 * Format a minute count as "8h 30m" / "8h" / "-". The canonical
 * hours+minutes display used across the Hookka ERP UI — Employees
 * Working Hours grid, Department Performance KPIs, Planning page
 * Efficiency Overview, etc. Returns "-" for zero / negative.
 */
export function formatHours(minutes: number): string {
  if (minutes <= 0) return "-";
  const wholeMinutes = Math.round(minutes);
  const h = Math.floor(wholeMinutes / 60);
  const m = wholeMinutes % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}


/**
 * Parse a timestamp the way THIS database writes them, not the way
 * `new Date()` guesses.
 *
 * BUG-2026-09-24-190: every timestamp on the old System Health page was rendered by
 * slicing the stored string (`r.ts.slice(5, 16)`), which shows the UTC
 * clock — so a 10:40 MYT login displayed as 02:40, eight hours early, on the
 * one screen whose whole job is "when did this happen".
 *
 * Two stored shapes have to parse, and only one of them is a format
 * `new Date()` is specified to accept:
 *   - `2026-09-24 02:05:48.109016+00`  — Postgres text: space separator,
 *     micro-second precision, a BARE two-digit offset
 *   - `2026-09-24T02:05:48.000Z`       — ISO, written by the JS side
 * and a third that carries no zone at all (`ts TEXT DEFAULT CURRENT_TIMESTAMP`
 * on a row written before the column took an offset), which is UTC.
 *
 * Returns null rather than an Invalid Date, so callers render the raw value
 * instead of the word "Invalid" — an audit row with an odd timestamp is still
 * evidence, and hiding it would be worse than showing it unformatted.
 */
export function parseDbTimestamp(value: string | Date | null | undefined): Date | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  let s = String(value).trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}[ T]/.test(s)) {
    s = s.replace(" ", "T");
    // `+00` is a legal Postgres offset and an illegal ISO one.
    s = s.replace(/([+-]\d{2})$/, "$1:00");
    // No zone at all → the column stores UTC (CURRENT_TIMESTAMP).
    if (!/(Z|[+-]\d{2}:\d{2})$/.test(s)) s += "Z";
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

const MY_TIME_ZONE = "Asia/Kuala_Lumpur";

/**
 * Render a stored timestamp in Malaysia time.
 *
 * The zone is PINNED rather than left to the viewer's machine: every reader of
 * these screens is on site, and an admin checking the audit trail from a laptop
 * still on another country's clock would otherwise compare two different
 * timelines without noticing. Same choice as `customer-notify.ts` and
 * `delivery-list-filters.ts`.
 */
export function formatTimestampMY(
  value: string | Date | null | undefined,
  opts: { withYear?: boolean; withSeconds?: boolean } = {},
): string {
  const d = parseDbTimestamp(value);
  if (!d) return typeof value === "string" && value.trim() ? value : "—";
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: MY_TIME_ZONE,
    day: "2-digit",
    month: "2-digit",
    ...(opts.withYear ? { year: "numeric" as const } : {}),
    hour: "2-digit",
    minute: "2-digit",
    ...(opts.withSeconds ? { second: "2-digit" as const } : {}),
    hour12: false,
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const date = opts.withYear
    ? `${get("day")}/${get("month")}/${get("year")}`
    : `${get("day")}/${get("month")}`;
  const time = opts.withSeconds
    ? `${get("hour")}:${get("minute")}:${get("second")}`
    : `${get("hour")}:${get("minute")}`;
  return `${date} ${time}`;
}
