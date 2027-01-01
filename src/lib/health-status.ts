// ---------------------------------------------------------------------------
// health-status.ts — the System Health banner's verdict, in one place.
//
// The admin page (src/pages/admin/health.tsx) shows it as the green / amber /
// red banner; the red-alert email (src/api/lib/health-alert.ts, cross-system
// review P4) reads the SAME function, so "the page is red" and "management was
// emailed" can never disagree. P95 is typically 100-500 ms when healthy. Waiting
// is judged by what people felt (waits over 3 s against pages opened), not by a
// count of requests, which grows with traffic.
// ---------------------------------------------------------------------------
import { tooManyWaits, type DayWaits } from "./slow-times";
import type { RecentTrouble } from "./recent-trouble";

export type HealthTone = "green" | "amber" | "red";

export interface HealthInputs {
  p50: number;
  p95: number;
  /** Waits over 3 s on one day; null = not read, or a longer window than one day. */
  waits: DayWaits | null;
  cacheHitRatio: number;
  /** 5xx replies in the window. */
  fiveXX: number;
  /** Front-end errors in the window (top groups, as the page lists them). */
  feErrCount: number;
  /**
   * Outside keys the provider REFUSED (C2-11, src/lib/key-probe.ts). Any one
   * turns the banner red, so the existing alert email fires. Optional: a
   * caller that did not probe changes nothing.
   */
  keysRefused?: string[];
  /** Outside keys that got no answer (timeout / 5xx) — amber only. */
  keysNoAnswer?: string[];
  /** Requests in the window; left out = not known, and the speed limit then holds for any number. */
  requests?: number;
  /** The last two hours; left out or null = not measured, and the day's server errors then decide. */
  lately?: RecentTrouble | null;
}

/** Below this many requests in the window, a few slow ones move the 95% mark. */
const SPEED_REQUESTS_MIN = 500;

export function computeHealthStatus(k: HealthInputs): {
  tone: HealthTone;
  label: string;
  detail: string;
} {
  const issues: string[] = [];
  if (k.p95 >= 1500) issues.push(`1 request in 20 takes ${k.p95} ms or longer`);
  // No openings means the browsers reported nothing: that is not "nobody waited".
  const w = k.waits?.opens ? k.waits : null;
  if (w && tooManyWaits(w)) issues.push(`${w.waits} waits over 3 s in ${w.opens} page openings on ${w.day}`);
  const notMeasured = w ? [] : ["waits not measured"];
  if (k.fiveXX > 0) issues.push(`${k.fiveXX} server errors`);
  if (k.feErrCount > 10) issues.push(`${k.feErrCount} screen errors`);
  const mainFailing = k.lately?.mainFailing ?? [];
  if (mainFailing.length) issues.push(`Failing now: ${mainFailing.join(", ")}`);
  const refused = k.keysRefused ?? [];
  const noAnswer = k.keysNoAnswer ?? [];
  if (refused.length) issues.push(`Key refused: ${refused.join(", ")}`);
  if (noAnswer.length) issues.push(`No answer: ${noAnswer.join(", ")}`);
  if (issues.length === 0) {
    return {
      tone: "green",
      label: w ? "All systems normal" : "Waits were not measured; everything else is normal",
      detail: [
        `P50 ${k.p50}ms · P95 ${k.p95}ms · Cache ${Math.round(k.cacheHitRatio * 100)}% · No 5xx`,
        ...(w ? [`${w.waits} waits over 3 s in ${w.opens} page openings on ${w.day}`] : notMeasured),
      ].join(" · "),
    };
  }
  // Red is for people who cannot work now. Several small things together stay amber.
  const errorsNow = k.lately
    ? k.lately.serverErrors > 10 && k.lately.serverErrors > k.lately.requests * 0.005
    : k.fiveXX > 10;
  const critical =
    (k.p95 >= 2000 && (k.requests ?? SPEED_REQUESTS_MIN) >= SPEED_REQUESTS_MIN)
    || errorsNow || mainFailing.length > 0 || refused.length > 0;
  return {
    tone: critical ? "red" : "amber",
    label: critical ? "Critical — investigate now" : "Investigate",
    detail: [...issues, ...notMeasured].join(" · "),
  };
}

/**
 * The banner as the admin page draws it. With no live figures (placeholders from
 * the server, flagged `_mock`, or a read that failed) there is no verdict and no
 * number: neutral grey. The alert email and the IT Hub never come through here.
 */
export function pageBanner(
  kpis: { p50: number; p95: number; cacheHitRatio: number; requestCount?: number; _mock: boolean } | null | undefined,
  readFailed: boolean,
  rest: Omit<HealthInputs, "p50" | "p95" | "cacheHitRatio">,
  waitsPending: boolean,
): { tone: HealthTone | "grey" | "loading"; label: string; detail: string } {
  const loading = { tone: "loading", label: "Loading…", detail: "" } as const;
  if (kpis ? kpis._mock : readFailed)
    return { tone: "grey", label: "Not measured: there are no live figures right now", detail: "" };
  if (!kpis) return loading;
  const verdict = computeHealthStatus({ ...rest, p50: kpis.p50, p95: kpis.p95, cacheHitRatio: kpis.cacheHitRatio, requests: kpis.requestCount });
  // Still on its way is not "not measured".
  return waitsPending && verdict.tone === "green" ? loading : verdict;
}
