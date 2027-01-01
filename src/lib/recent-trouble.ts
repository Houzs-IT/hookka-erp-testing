// ---------------------------------------------------------------------------
// recent-trouble.ts: the last two hours of requests, for the System Health
// verdict (health-status.ts). A day's count says nothing about now, and grows
// with the number of requests; these figures do neither.
// ---------------------------------------------------------------------------

export interface RecentRequest {
  path: string;
  method: string;
  status: number;
  /** ISO time. */
  at: string;
}

/** The last two hours; the main addresses over the last quarter of an hour. */
export interface RecentTrouble {
  requests: number;
  serverErrors: number;
  /** Main addresses that failed MAIN_FAILS times or more, in words. */
  mainFailing: string[];
}

/** From this many failures in MAIN_MINUTES people cannot do their work. */
export const MAIN_FAILS = 3;
export const MAIN_MINUTES = 15;

const WRITES = new Set(["POST", "PUT", "PATCH"]);
const MAIN: [RegExp, string][] = [
  [/^\/api\/(auth|worker-auth)\/login$/, "sign-in"],
  [/^\/api\/worker\/clock\b/, "clock-in"],
  [/^\/api\/(worker\/dept-scan|fg-units\/scan)\b|^\/api\/production-orders\/[^/]+\/scan-complete/, "scanning"],
  [/^\/api\/(sales-orders|purchase-orders|production-orders|delivery-orders|invoices|purchase-invoices|grn|payments)(\/|$)/, "saving documents"],
];

export function recentTrouble(rows: RecentRequest[], nowMs: number): RecentTrouble {
  const failed = rows.filter((r) => r.status >= 500);
  const from = nowMs - MAIN_MINUTES * 60_000;
  const perMain = new Map<string, number>();
  for (const r of failed) {
    if (!WRITES.has(r.method) || !(Date.parse(r.at) >= from)) continue;
    const what = MAIN.find(([path]) => path.test(r.path))?.[1];
    if (what) perMain.set(what, (perMain.get(what) ?? 0) + 1);
  }
  return {
    requests: rows.length,
    serverErrors: failed.length,
    mainFailing: [...perMain].filter(([, n]) => n >= MAIN_FAILS).map(([what]) => what),
  };
}
