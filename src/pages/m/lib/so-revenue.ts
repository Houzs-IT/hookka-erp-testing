// ---------------------------------------------------------------------------
// so-revenue.ts — the RM figure on the mobile Sales list summary card
// (BUG-2026-12-01-646).
//
// "All" chip: Confirmed Sales — the server's headline revenue rule
// (CS_STATUSES in src/api/routes/sales-orders/_helpers.ts, `csRevenueSen` from
// GET /api/sales-orders/stats), which mobile Home and the desktop dashboards
// already show. Draft, On Hold / Paused and Cancelled orders are not sales yet
// (or any more). Mobile used to count Draft and On Hold here.
//
// A single status chip: the value of exactly the orders that chip lists, as a
// desktop list tab does ("the RM figure over exactly the rows the tab lists").
//
// Kept free of React / "@/" imports so the test can load it.
// ---------------------------------------------------------------------------

/** Mirror of the server's CS_STATUSES (tests/mobile-so-revenue.test.mjs keeps them equal). */
export const CONFIRMED_SALES_STATUSES: ReadonlySet<string> = new Set([
  "CONFIRMED",
  "IN_PRODUCTION",
  "READY_TO_SHIP",
  "SHIPPED",
  "DELIVERED",
  "INVOICED",
  "CLOSED",
]);

type Row = { status?: unknown; totalSen?: unknown } | Record<string, unknown>;

/** Sum of totalSen for the summary card. `chip` is "all" or one status. */
export function soSummaryRevenueSen(rows: readonly Row[], chip: string): number {
  let sen = 0;
  for (const r of rows) {
    const rec = r as Record<string, unknown>;
    const st = String(rec.status ?? "").toUpperCase();
    if (chip === "all" && !CONFIRMED_SALES_STATUSES.has(st)) continue;
    const v = Number(rec.totalSen ?? rec.total_sen ?? 0);
    if (Number.isFinite(v)) sen += v;
  }
  return sen;
}
